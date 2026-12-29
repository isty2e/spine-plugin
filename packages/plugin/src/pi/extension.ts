import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import {
  buildSessionProjection,
  convertToLlm,
  sessionEntryToContextMessages,
  type CompactionEntry,
  type CompactionResult,
  type ContextEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type ProjectedSessionEntry,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  type SessionCompactEvent,
  type SessionBoundaryDraft,
  type SessionEntry,
  type SessionStartEvent,
  type SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import type {
  CommitBindingRef,
  PluginManifest,
  PostCommitRecord,
  SpinePlugin,
} from "@spinejit/spine-host";
import type { NodeSpineRuntime } from "@spinejit/spine-sdk/node";
import {
  loadSpineConfigToml,
  runSpawnChild,
  SpineToolInputError,
  type FinishSamplingResult,
  type HostContextEnvelope,
  type PublishedContext,
  type SpawnChildContext,
  type SpawnChildTerminal,
  type SpawnRecoveryPolicy,
} from "@spinejit/spine-sdk/host";
import { Type } from "typebox";

import { watchParent } from "./parent-watch.js";
import type { SpawnArrival, SpawnTask, SpineProjection } from "@spinejit/spine-sdk";
import {
  buildChildContinuation,
  childSessionAttempts,
  childSessionPath,
  inspectChildSession,
  latestChildSession,
  waitForChildWriters,
  withChildWriter,
  readChildSessionIdentity,
  readChildState,
  writeChildPrefixSession,
  type ChildBirthRef,
  type ChildSessionScope,
} from "./child-session.js";
import { createPiSpineAdapter } from "./index.js";
import {
  buildCompactBarrier,
  decodeSpawnTasks,
  operationFromPiToolCall,
  PiSamplingLifecycle,
  PiSamplingLifecycleError,
  PiSpineToolLimitError,
  PI_SPINE_TOOL_NAMES,
} from "./lifecycle.js";
import {
  arrivalMessage,
  isPiHostSystemMessage,
  materializePiContextCells,
  retainedPosition,
  retainProjection,
  type MaterializedPiContextCell,
  type PiAgentMessage,
  type PiSourceBindings,
} from "./messages.js";
import {
  canonicalizeExtensionPath,
  extractCliExtensionPaths,
  filterChildExtensionPaths,
  resolvePiInvocation,
  withPromptArgs,
  type PiInvocation,
} from "./invocation.js";
import { linesComponent } from "./tui-width.js";
import {
  PI_COMPACT_ENTRY_TYPE,
  type PiCompactionOwnership,
} from "./protocol.js";
import { LivePiBranch, planPiBranch } from "./branch.js";
import {
  recoverPiSession,
  type PiReplaySource,
} from "./recovery.js";
import { createPiRuntime } from "./runtime.js";

import { SpineTreeDisplay } from "./tree-view.js";
import { SPINE_TREE_VIEW_REQUEST } from "./tree-view-contract.js";
import { registerSpineTreeNavigation } from "./navigation/index.js";
import { queryPiSpineMode, type PiSpineMode } from "./session-mode.js";
import {
  formatBirths,
  isSpineToolName,
  SpawnChildren,
  spineChildAssignmentText,
  spineToolRefusal,
  spineToolResult,
  unarrivedBirths,
  type SpawnBirth,
  type SpineToolName,
} from "@spinejit/spine-sdk/host";
import {
  renderSpawnAccepted,
  renderSpawnCall,
  spawnAcceptedDetails,
} from "./spawn-view.js";

const CHILD_FLAG = "spine-child";
const CHILD_COMPACTION_FLAG = "spine-child-compaction";
const PARENT_PID_FLAG = "spine-parent-pid";
/** Empirical upper bound for Pi's SIGTERM cleanup before the orphan is forced out. */
const ORPHAN_EXIT_GRACE_MS = 6000;
const EXTENSION_MODULE_PATH = fileURLToPath(import.meta.url);

export interface PiExtensionRuntimeFactory {
  create(thread: string): NodeSpineRuntime;
}

export interface PiChildInvocationContext {
  /** The child's birth node id, dotted. */
  readonly producer: string;
  readonly attempt: number;
  readonly mode: "initial" | "continue" | "retry";
  readonly sessionId: string;
  readonly sessionPath: string;
  readonly assignment: string;
  readonly task: SpawnTask;
}

export interface PiChildInvocation {
  readonly command: string;
  readonly args?: readonly string[];
  /** Additional extension modules passed in order; entries already in args are omitted and [] skips appending a default. */
  readonly extensionPaths?: readonly string[];
}

export type PiChildInvocationFactory = (
  context: PiChildInvocationContext,
) => PiChildInvocation | Promise<PiChildInvocation>;

export interface PiSamplingCommitPublication {
  readonly effectType: string;
  readonly binding?: CommitBindingRef;
}

type CompactionMessage = { readonly message: PiAgentMessage }
  & ({ readonly entryId: string } | { readonly coveredEntryIds: readonly string[] });

/**
 * One message the model would see now, and where it came from: a session
 * entry, or Spine in place of the entries it covers (none, when the call that
 * closed the node is still a message of its own). `message.details` says which
 * node Spine wrote it for, and whether it is the node, its memory or a birth.
 * `part` is the side of Pi's cut it falls on.
 */
export type FoldedMessage = CompactionMessage & {
  readonly part: "checkpoint" | "history" | "turnPrefix" | "kept";
};

/** What a compaction starts from. */
export interface CompactionView {
  /** Pi's own event: the cut, the reason and the signal. The lists in `preparation` are folded already. */
  readonly event: SessionBeforeCompactEvent;
  /** The whole folded context, in order. */
  readonly messages: readonly FoldedMessage[];
  /** `event.branchEntries` folded the same way, for a compactor that reads entries. Take a cut from `messages`, not from here. */
  readonly branchEntries: SessionEntry[];
}

/**
 * How to compact. Return Pi's own result to have Pi store it, `{ cancel: true }`
 * to keep the context as it is, or nothing to leave the compaction to Pi and
 * the extensions loaded after Spine, which see what was changed on `event`.
 * `"host"` is a compactor that does nothing.
 */
export type Compactor = (
  view: CompactionView,
  ctx: ExtensionContext,
) => SessionBeforeCompactResult | void | Promise<SessionBeforeCompactResult | void>;

export interface CreatePiExtensionOptions {
  /**
   * Controls who owns session compaction in SDK mode:
   * - `"spine"` (default): Spine owns compaction, summarizes context, and claims `pi:compaction-owner:v1`.
   * - `"host"`: Pi built-in compaction or another extension owns compaction; Spine supplies folded task-tree
   *   projection input and aligns its barrier to the persisted checkpoint on `session_compact`.
   * - a function: like `"host"`, but it decides how to compact Spine's folded view.
   */
  compaction?: PiCompactionOwnership | Compactor;
  /** Whether the host replays a fixed pre-checkpoint window on this route, including during compaction. */
  hostReplaysKept?: (checkpoint: CompactionEntry, ctx: ExtensionContext) => boolean | Promise<boolean>;
  runtimeFactory?: PiExtensionRuntimeFactory;
  childInvocation?: PiChildInvocationFactory;
  onSessionReady?: (info: {
    sessionId: string;
    thread: string;
    epoch: number;
    scopeCursor: readonly number[];
    runtime: NodeSpineRuntime;
    entries: readonly SessionEntry[];
  }) => Promise<void> | void;
  onSamplingCommitPublication?: (info: { sessionId: string; commit: FinishSamplingResult; entries: readonly SessionEntry[] }) => Promise<PiSamplingCommitPublication | void> | PiSamplingCommitPublication | void;
  onSamplingCommit?: (info: { sessionId: string; commit: FinishSamplingResult; entries: readonly SessionEntry[] }) => Promise<void> | void;
}

export const SPINE_CANONICAL_PLUGIN_MANIFEST: PluginManifest = {
  schema: "spine-host/v1",
  id: "@spinejit/pi-spinejit",
  version: "0.1.0",
  owns: ["spine.canonical"],
  toolNamespace: "spine",
  commandNamespace: "spine",
};

export interface CreatePiSpinePluginOptions extends CreatePiExtensionOptions {
  pi: ExtensionAPI;
}

interface PendingSpineCompaction {
  readonly summary: string;
  readonly firstKeptEntryId: string | undefined;
  readonly tokensBefore: number;
  readonly removeAbortListener: () => void;
}

interface ActivePiSession {
  lifecycle: PiSamplingLifecycle;
  runtime: NodeSpineRuntime;
  inRun: boolean;
  arrivals: Map<string, { arrival: SpawnArrival; wake: boolean }>;
  removeChildBoundary: (() => void) | undefined;
  children: SpawnChildren;
  latestContext: PublishedContext;
  branch: LivePiBranch;
  bindings: PiSourceBindings;
}

interface MutableSessionSlot {
  mode: PiSpineMode | "off" | undefined;
  current: ActivePiSession | null;
  initialization: Promise<ActivePiSession> | null;
  generation: number;
  fault: unknown;
  notified: boolean;
  pendingSpineCompaction: PendingSpineCompaction | null;
  treeDisplay: SpineTreeDisplay;
  samplingLeaf: string | null;
}

/** Creates a real Pi extension factory backed by the packaged Node/WASM SDK. */
export function createPiExtension(options: CreatePiExtensionOptions = {}): ExtensionFactory {
  return (pi) => activatePiExtension(pi, options);
}

export function createPiSpinePlugin(options: CreatePiSpinePluginOptions): SpinePlugin {
  return {
    manifest: SPINE_CANONICAL_PLUGIN_MANIFEST,
    activate(context) {
      activatePiExtension(options.pi, options, context?.effects?.publishCommitted);
    },
  };
}

export default createPiExtension();

function activatePiExtension(
  pi: ExtensionAPI,
  options: CreatePiExtensionOptions,
  publishCommitted?: (record: PostCommitRecord) => Promise<void>,
): void {
  const compactor = typeof options.compaction === "function" ? options.compaction : undefined;
  if (compactor === undefined && options.compaction !== undefined && options.compaction !== "spine" && options.compaction !== "host") {
    throw new Error(`Unsupported Pi Spine compaction mode: ${String(options.compaction)}`);
  }
  const getCompactionMode = (): PiCompactionOwnership => {
    // Whatever a compactor commits is Pi's checkpoint, as in host mode.
    if (compactor !== undefined) return "host";
    if (options.compaction !== undefined) return options.compaction as PiCompactionOwnership;
    const inherited = pi.getFlag(CHILD_COMPACTION_FLAG);
    if (pi.getFlag(CHILD_FLAG) === true && typeof inherited === "string" && inherited.length > 0) {
      if (inherited === "host") return "host";
      throw new Error(`Unsupported Pi Spine compaction mode: ${inherited}`);
    }
    return "spine";
  };
  // Ownership is decided at session_start, after every extension factory has
  // registered its synchronous mode responder. Load order cannot select mode.
  const compactionOwnerEvent = "pi:compaction-owner:v1";
  const configToml = loadSpineConfigToml();
  const runtimeFactory = options.runtimeFactory ?? {
    create: (thread: string) => createPiRuntime(thread, configToml),
  };

  pi.registerFlag(CHILD_FLAG, {
    description: "Run as a Spine Spawn child",
    type: "boolean",
    default: false,
  });
  pi.registerFlag(CHILD_COMPACTION_FLAG, {
    description: "Compaction ownership inherited by a Spine Spawn child running the canonical extension module",
    type: "string",
  });
  pi.registerFlag(PARENT_PID_FLAG, {
    description: "PID of the Spine Spawn parent; the child exits when that process is gone",
    type: "string",
  });
  const slot: MutableSessionSlot = {
    mode: undefined,
    current: null,
    initialization: null,
    generation: 0,
    fault: null,
    notified: false,
    pendingSpineCompaction: null,
    treeDisplay: new SpineTreeDisplay(),
    samplingLeaf: null,
  };
  const catalog = loadCanonicalSpineTools(configToml);
  registerSpineTools(pi, slot, catalog, "direct");
  function expose(exposure: "direct" | "hidden") {
    // Pi refreshes the whole registry on re-registration. With --tools it
    // can reactivate unrelated allowlisted tools that were turned off.
    const before = new Set(pi.getActiveTools());
    registerSpineTools(pi, slot, catalog, exposure);
    const active = pi.getActiveTools();
    const selected = active.filter(name => before.has(name) || isSpineToolName(name));
    if (selected.length !== active.length) pi.setActiveTools(selected);
  }
  const modes = new Map<string, PiSpineMode>();
  pi.on("session_start", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const mode = modes.get(sessionId) ?? queryPiSpineMode(pi, ctx);
    modes.set(sessionId, mode);
    const previousMode = slot.mode;
    slot.mode = undefined;
    if (mode === "st") {
      // Inactive alone is insufficient: codemode/deferred tools remain callable.
      expose("hidden");
      releaseSession(slot);
    } else {
      const compactionMode = getCompactionMode();
      if (compactionMode === "spine") {
        const claim: { owner?: string } = {};
        pi.events.emit(compactionOwnerEvent, claim);
        if (claim.owner !== undefined && claim.owner !== "@spinejit/pi-spinejit") {
          throw new Error(`Pi compaction plugin conflict: @spinejit/pi-spinejit cannot load with ${claim.owner}. Enable only one compaction plugin.`);
        }
      }
      if (previousMode === "st") expose("direct");
    }
    slot.mode = mode === "sdk" && previousMode === "off" ? "off" : mode;
  });
  pi.events.on(SPINE_TREE_VIEW_REQUEST, (request) => {
    if (slot.mode !== "sdk" || slot.current === null || slot.fault !== null) return;
    slot.treeDisplay.offer(request, slot.generation, slot.current.latestContext.projection);
  });
  registerLifecycleHandlers(
    pi,
    slot,
    runtimeFactory,
    getCompactionMode,
    options,
    expose,
    compactor,
    publishCommitted,
  );
  pi.events.on(compactionOwnerEvent, (query) => {
    if (slot.mode === "sdk" && getCompactionMode() === "spine") {
      (query as { owner?: string }).owner ??= "@spinejit/pi-spinejit";
    }
  });
}

function registerSpineTools(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  catalog: ReturnType<typeof loadCanonicalSpineTools>,
  exposure: "direct" | "hidden",
): void {
  for (const tool of catalog) {
    const name = tool.name;
    if (!isSpineToolName(name)) throw new Error(`unknown Spine tool ${name}`);
    if (name === "spine_spawn") {
      // The tool only acknowledges: the Spawn is staged at tool_call, and the
      // children start after this turn commits their births (turn_end).
      pi.registerTool({
        name: tool.name,
        exposure,
        label: tool.label,
        description: tool.description,
        parameters: tool.parameters,
        executionMode: "sequential",
        async execute(_toolCallId, params) {
          const input = params as unknown as Record<string, unknown>;
          const tasks = decodeSpawnTasks(input);
          return {
            content: [{ type: "text", text: admittedToolResult(slot, name, input) }],
            details: spawnAcceptedDetails(tasks),
          };
        },
        renderCall(args, theme) {
          const record = isRecord(args) ? args : {};
          const tasks = Array.isArray(record.tasks) ? record.tasks : [];
          return renderSpawnCall(tasks.length, theme);
        },
        renderResult(result, _options, theme) {
          return renderSpawnAccepted(result.details, theme);
        },
      });
      continue;
    }
    pi.registerTool({
      name: tool.name,
      exposure,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      renderShell: "self",
      async execute(_toolCallId, params) {
        return toolResult(admittedToolResult(slot, name, params as unknown as Record<string, unknown>));
      },
      renderCall() {
        return linesComponent([]);
      },
      renderResult(result, _options, theme, context) {
        if (context.isError) {
          const text = result.content[0];
          const message = text?.type === "text" ? text.text : `${tool.name} failed`;
          return linesComponent([theme.fg("error", message)]);
        }
        return linesComponent([]);
      },
    });
  }
}

function spawnRecoveryPolicy(
  ctx: ExtensionContext,
  pi: ExtensionAPI,
  hasBirthPrefix: boolean,
): SpawnRecoveryPolicy | undefined {
  if (
    !ctx.hasUI ||
    pi.getFlag(CHILD_FLAG) ||
    typeof ctx.ui.select !== "function"
  ) {
    return undefined;
  }
  return {
    async choose(failure, signal) {
      const choices = [
        ...(failure.continueable ? ["Continue"] : []),
        ...(hasBirthPrefix && failure.retryable ? ["Retry"] : []),
        "Abandon",
      ];
      const unavailable = failure.continueable || failure.continueReason === undefined
        ? ""
        : `; Continue unavailable: ${failure.continueReason}`;
      const choice = await ctx.ui.select(
        `Spine Spawn child ${failure.producer.join(".")} (${failure.task.summary}) ${failure.outcome}: ${failure.diagnostic.slice(0, 240)}${unavailable}`,
        choices,
        { signal },
      );
      if (choice === undefined) return undefined;
      if (choice === "Abandon") return { action: "abandon" };
      const guidance = await ctx.ui.input(
        `${choice} guidance (optional)`,
        "Leave empty to continue without guidance",
        { signal },
      );
      if (guidance === undefined) return undefined;
      return {
        action: choice.toLowerCase() as "continue" | "retry",
        ...(guidance.trim().length === 0 ? {} : { guidance: guidance.trim().slice(0, 4096) }),
      };
    },
  };
}

function loadCanonicalSpineTools(configToml: string): Array<{
  name: string;
  label: string;
  description: string;
  parameters: ReturnType<typeof Type.Unsafe>;
}> {
  const runtime = createPiRuntime("pi-tool-catalog", configToml);
  try {
    return runtime.toolCatalog().map((tool) => ({
      name: `spine_${tool.id}`,
      label: `Spine ${tool.id[0]?.toUpperCase() ?? ""}${tool.id.slice(1)}`,
      description: tool.description,
      parameters: Type.Unsafe(tool.parameters),
    }));
  } finally {
    runtime.dispose();
  }
}

const SWITCH_ENTRY = "spine.switch.v1";
const TREE_VISIBILITY_ENTRY = "spine.tree-visibility.v1";

function sessionTreeVisible(ctx: ExtensionContext): boolean {
  // Branches share the preference. Forks copy entries but get a new session ID.
  const sessionId = ctx.sessionManager.getSessionId();
  const entries = ctx.sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "custom" || entry.customType !== TREE_VISIBILITY_ENTRY) continue;
    const data = entry.data;
    if (isRecord(data) && data.sessionId === sessionId && typeof data.visible === "boolean") return data.visible;
  }
  return false;
}

function branchSwitch(branch: readonly SessionEntry[]) {
  let laterSystemMessage = false;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "message" && isPiHostSystemMessage(entry.message)) laterSystemMessage = true;
    if (entry.type !== "custom" || entry.customType !== SWITCH_ENTRY) continue;
    const data = entry.data;
    if (isRecord(data) && typeof data.enabled === "boolean" && Array.isArray(data.tools)) {
      return { enabled: data.enabled, tools: data.tools.filter(isSpineToolName), laterSystemMessage };
    }
  }
  return undefined;
}

function missingSwitchTools(saved: ReturnType<typeof branchSwitch>, active: readonly SpineToolName[]) {
  if (!saved?.enabled || saved.laterSystemMessage) return [];
  return saved.tools.filter(name => !active.includes(name));
}

function takePendingCompaction(slot: MutableSessionSlot): PendingSpineCompaction | null {
  const pending = slot.pendingSpineCompaction;
  slot.pendingSpineCompaction = null;
  pending?.removeAbortListener();
  return pending;
}

function releaseSession(slot: MutableSessionSlot): void {
  slot.generation += 1;
  takePendingCompaction(slot);
  slot.samplingLeaf = null;
  disposeCurrent(slot);
  slot.initialization = null;
  slot.treeDisplay.reset();
}

type ChildLauncher = PiChildInvocationFactory | PiInvocation;

function registerLifecycleHandlers(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  runtimeFactory: PiExtensionRuntimeFactory,
  getCompactionMode: () => PiCompactionOwnership,
  options: CreatePiExtensionOptions,
  expose: (exposure: "direct" | "hidden") => void,
  compactor?: Compactor,
  publishCommitted?: (record: PostCommitRecord) => Promise<void>,
): void {
  const { onSessionReady, onSamplingCommitPublication, onSamplingCommit } = options;
  let childInvocation: ChildLauncher;
  let childMode = false;
  let stopParentWatch: (() => void) | null = null;
  let compacting = false;

  registerSpineTreeNavigation(pi, ctx => {
    if (slot.mode !== "sdk" && slot.mode !== "off") throw new Error("This session does not control Spine.");
    // Appending an entry changes the branch tip that compaction is committing.
    if (compacting) throw new Error("Wait for compaction to finish before toggling the tree.");
    const visible = !slot.treeDisplay.visible;
    pi.appendEntry(TREE_VISIBILITY_ENTRY, { sessionId: ctx.sessionManager.getSessionId(), visible });
    slot.treeDisplay.visible = visible;
    return visible;
  });

  const switchable = options.compaction === "host" || compactor !== undefined;
  const activeSpineTools = () => pi.getActiveTools().filter(isSpineToolName);
  function setSpineTools(names: readonly SpineToolName[]): void {
    pi.setActiveTools([...pi.getActiveTools().filter(name => !isSpineToolName(name)), ...names]);
  }

  async function replayedEntries(branch: ReturnType<LivePiBranch["read"]>, ctx: ExtensionContext) {
    const { entries, checkpointIndex: at } = branch;
    const end = entries.length;
    const checkpoint = entries[at];
    if (checkpoint?.type !== "compaction" || !await options.hostReplaysKept?.(checkpoint, ctx)) return;
    const retained = new Set<string>();
    for (let i = 0; i < at; i++) retained.add(entries[i]!.id);
    // Only the final Pi view matters: a later edit can undo an earlier one.
    // A checkpoint's projection is a prefix of the current projection by entry.
    if (entries.some((entry, i) => i > at && i < end && entry.type === "context_edit" && retained.has(entry.targetId))) {
      const saved = buildSessionProjection(entries.slice(0, at + 1)).entries;
      const current = buildSessionProjection(entries.slice(0, end)).entries;
      if (saved.some((entry, i) => !isDeepStrictEqual(entry.messages, current[i]?.messages))) {
        throw new PiContextConflict("A retained message differs from its checkpoint. Native replay would send the old version. Branch before compaction or switch to a portable summary and reload.");
      }
    }
    return retained;
  }

  function disable(): void {
    slot.mode = "off";
    expose("hidden");
    releaseSession(slot);
  }

  function rebuild(ctx: ExtensionContext) {
    return beginSessionInitialization(slot, () =>
      initializeSession(pi, slot, ctx, runtimeFactory, getCompactionMode(), onSessionReady));
  }

  async function finishRestore(ctx: ExtensionContext, session: ActivePiSession) {
    await recoverChildren(pi, ctx, slot, session, getCompactionMode(), childInvocation);
    if (session === slot.current) renderSpineTree(ctx, slot, session);
  }

  async function restoreBranch(ctx: ExtensionContext, event: SessionStartEvent | SessionTreeEvent): Promise<void> {
    const hook = event.type;
    if (slot.mode !== "sdk" && slot.mode !== "off") return;
    await guardHook(pi, slot, ctx, { hook, stage: "initialize_session" }, async () => {
      if (switchable && !childMode) {
        const branch = ctx.sessionManager.getBranch();
        const saved = branchSwitch(branch);
        if (saved?.enabled === false) {
          if (slot.mode === "off") releaseSession(slot);
          else disable();
          return;
        }
        const hidden = slot.mode === "off";
        if (hidden) expose("direct");
        slot.mode = "sdk";
        // Tree navigation can return to a switch before Pi recorded its tool
        // selection. On startup Pi's loadout includes this run's CLI choices.
        if (hook === "session_tree" && saved && !saved.laterSystemMessage) {
          setSpineTools(saved.tools);
        } else if (hook === "session_tree" || hidden) {
          // A recorded Pi loadout is complete even when it includes no
          // Spine tools. Without a tool list, defer to Pi.
          const { tools, recorded } = piToolState(branch);
          if (recorded) {
            const selected = tools.map(tool => tool.name).filter(isSpineToolName);
            const active = activeSpineTools();
            const keep = active.filter(name => selected.includes(name));
            if (keep.length !== active.length) setSpineTools(keep);
          }
        }
        if (hook === "session_start" && ctx.hasUI) {
          const missing = missingSwitchTools(saved, activeSpineTools());
          if (missing.length) ctx.ui.notify(
            "Pi left these saved Spine tools inactive: " + missing.join(", ") + ". Run /spine on to request them again.", "info",
          );
        }
      }
      const session = await rebuild(ctx);
      if (!session || session !== slot.current) return;
      await finishRestore(ctx, session);
      // Continue starts a new child process. Its saved results cannot wake it
      // after its first reply, so finish reading them before Pi starts the run.
      if (childMode && !ctx.hasUI && event.type === "session_start" && event.reason === "startup") {
        while (slot.current === session && session.children.running) await session.children.next();
      }
    });
  }

  if (switchable) pi.registerCommand("spine", {
    description: "Show Spine status or turn it on or off for this branch",
    async handler(args, ctx) {
      if (childMode || (slot.mode !== "sdk" && slot.mode !== "off")) {
        ctx.ui.notify("This session does not control Spine.", "warning");
        return;
      }
      const action = args.trim();
      const status = () => {
        const tools = activeSpineTools();
        ctx.ui.notify(slot.mode === "off" ? "Spine is off."
          : slot.fault ? "Spine is faulted."
          : tools.length === 0 ? "Spine is on, but its tools are inactive."
          : tools.length === PI_SPINE_TOOL_NAMES.length ? "Spine is on."
          : "Spine is on. Active tools: " + tools.join(", "), "info");
      };
      if (!action || action === "status") return status();
      if (action !== "on" && action !== "off") {
        ctx.ui.notify("Usage: /spine [on|off|status]", "warning");
        return;
      }
      const busy = () => !ctx.isIdle() || ctx.hasPendingMessages?.()
        || slot.initialization !== null || slot.pendingSpineCompaction !== null;
      if (busy()) {
        ctx.ui.notify("Wait for Pi to finish before switching Spine.", "warning");
        return;
      }
      if (action === "off") {
        if (slot.mode === "off") return status();
        if (!slot.current) {
          ctx.ui.notify("Spine couldn't check for pending children. Reload before switching it off.", "warning");
          return;
        }
        const pending = unarrivedBirths(slot.current.latestContext.projection);
        if (pending.length) {
          ctx.ui.notify("Waiting for spawned children " + formatBirths(pending) + " before switching Spine off.", "warning");
          return;
        }
        pi.appendEntry(SWITCH_ENTRY, { enabled: false, tools: activeSpineTools() });
        disable();
        return status();
      }

      const resuming = slot.mode === "off";
      if (!resuming && slot.fault !== null) return status();
      const active = activeSpineTools();
      const branch = ctx.sessionManager.getBranch();
      const saved = branchSwitch(branch);
      const missing = missingSwitchTools(saved, active);
      if (!resuming && active.length && !missing.length) return status();
      const leaf = branch.at(-1)?.id;
      try {
        if (resuming) {
          const session = await rebuild(ctx);
          if (!session || session !== slot.current) return;
          if (busy() || ctx.sessionManager.getBranch().at(-1)?.id !== leaf) {
            throw new Error("The session changed. Try again when Pi is idle.");
          }
          expose("direct");
        }
        const selection = saved?.tools.length ? saved.tools : PI_SPINE_TOOL_NAMES;
        setSpineTools(!resuming && active.length ? [...active, ...missing] : selection);
        const tools = activeSpineTools();
        if (!tools.length) throw new Error("No Spine tools are available.");
        if (!resuming && tools.length === active.length) return status();
        pi.appendEntry(SWITCH_ENTRY, { enabled: true, tools });
      } catch (cause) {
        if (resuming) disable();
        else setSpineTools(active);
        const message = resuming ? "Spine remains off: " : "Could not reactivate Spine tools: ";
        ctx.ui.notify(message + (cause instanceof Error ? cause.message : String(cause)), "error");
        return;
      }
      slot.mode = "sdk";
      const session = slot.current;
      if (resuming && session) {
        await guardHook(pi, slot, ctx, { hook: "spine on", stage: "recover_children" }, () => finishRestore(ctx, session));
        if (slot.current !== session) return;
      }
      status();
    },
  });

  pi.on("session_start", async (event, ctx) => {
    if (slot.mode !== "sdk" && slot.mode !== "off") return;
    // Pi loads prompt files after extension factories run. Snapshot only
    // explicit CLI inputs, before per-turn hooks add their own instructions.
    childInvocation = options.childInvocation ?? resolvePiInvocation(process);
    compacting = false;
    if (ctx.mode === "tui") slot.treeDisplay.visible = sessionTreeVisible(ctx);
    childMode = pi.getFlag(CHILD_FLAG) === true;
    if (childMode) {
      // Only a parent that declared its PID can be outlived; a child started by
      // hand (or in-process in tests) has nothing to bind to.
      const parentPid = pi.getFlag(PARENT_PID_FLAG);
      if (typeof parentPid === "string" && parentPid.length > 0) {
        stopParentWatch ??= watchParent({
          expectedParent: Number(parentPid),
          ppid: () => process.ppid,
          onOrphaned: endOrphanedChild,
        });
      }
    }
    await restoreBranch(ctx, event);
  });
  pi.on("session_tree", (event, ctx) => restoreBranch(ctx, event));
  pi.on("session_shutdown", async (event, ctx) => {
    stopParentWatch?.();
    stopParentWatch = null;
    if (slot.mode === "sdk" || slot.mode === "off") {
      // Cancel before Pi invalidates the host context, even on a direct/RPC reload.
      if (slot.mode === "sdk" && !ctx.isIdle()) ctx.abort();
      slot.fault = abortError("Pi Spine session shut down");
      releaseSession(slot);
    }
    // Writers belong to the session, even if this extension instance is
    // inactive. Only reload keeps the session and its writer registry.
    if (event.reason !== "reload") await waitForChildWriters(childScope(ctx));
  });
  pi.on("message_end", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    await guardHook(pi, slot, ctx, { hook: "message_end", stage: "observe_message" }, async () => {
      const session = await requireSession(slot);
      // A user or custom steering/follow-up message can follow a context-only message that Pi
      // persisted without notifying extension handlers. Admit that durable tail
      // first so live source order agrees with replay. Pi persists this event later.
      if (event.message.role === "user" || event.message.role === "custom") {
        await observePersistedPiSources(session);
      }
      await session.lifecycle.observeMessage(event.message as PiAgentMessage);
    });
  });

  // Pi uses one ExtensionContext for both phases of each request. Let normal
  // context filters see the folded history before the provider takes it over.
  const replayPrefixes = new WeakMap<ExtensionContext, PiAgentMessage[]>();
  pi.on("context", async (event, ctx): Promise<{ messages?: ContextEvent["messages"] }> => {
    if (slot.mode !== "sdk") return {};
    try {
      const session = await requireSession(slot);
      await observePersistedPiSources(session);
      await session.lifecycle.previewContext();
      assertCurrentSession(slot, session);
      const branch = session.branch.read();
      const leaf = branch.entries.at(-1)?.id ?? null;
      const cells = materializeFromBranch(session.latestContext, session.bindings, branch, event);
      const replayed = options.hostReplaysKept && getCompactionMode() === "host"
        ? await replayedEntries(branch, ctx) : undefined;
      assertCurrentSession(slot, session);
      const messages = cells.map(item => item.message);
      // Pi calls the context hook exactly once per agent-loop model request, and every
      // such request ends in turn_end, so the hook opens the sampling. Provider
      // requests are not samplings: Pi's cache warmer replays the last one through
      // before_provider_request without a turn.
      // Pi entries are append-only. Pin the leaf before the assistant and tool
      // results arrive; only a new child needs the full path to that leaf.
      slot.samplingLeaf = leaf;
      await session.lifecycle.beginSampling();
      // A natural continuation can consume a result without a separate wake.
      for (const key of session.arrivals.keys()) {
        if (branch.entered.has(key)) session.arrivals.delete(key);
      }
      renderSpineTree(ctx, slot, session);
      if (replayed) {
        const prefix = cells.filter(({ entryId, message }) => message.role === "compactionSummary" ||
          (entryId === null ? retainedPosition(message) !== undefined : replayed.has(entryId)));
        replayPrefixes.set(ctx, prefix.map(item => item.message));
      }
      return {
        messages: structuredClone(messages) as unknown as ContextEvent["messages"],
      };
    } catch (cause) {
      // Shutdown already cancelled this operation, and its ctx is now stale.
      if (slot.current === null && isAbortError(slot.fault)) return { messages: [] };
      faultAndAbort(pi, slot, ctx, { hook: "context", stage: "preview_context" }, cause);
      return { messages: [] };
    }
  });
  if (options.hostReplaysKept) pi.on("context_with_system", (event, ctx) => {
    const prefix = replayPrefixes.get(ctx);
    if (!prefix) return;
    replayPrefixes.delete(ctx);
    // Preserve the checkpoint and system messages. Only the unchanged Pi
    // copies after the checkpoint can be replaced by the provider's snapshot.
    let seen = 0;
    const messages: ContextEvent["messages"] = [];
    for (const message of event.messages) {
      if (message.role !== "system" && seen < prefix.length) {
        if (!matchesPiCopy(prefix[seen], message)) break;
        if (seen++ > 0) continue;
      }
      messages.push(message);
    }
    if (seen === prefix.length && prefix[0]?.role === "compactionSummary") return { messages };
    faultAndAbort(pi, slot, ctx, { hook: "context_with_system", stage: "native_replay" },
      new PiContextConflict("A context filter changed the checkpoint or retained messages. Native replay cannot apply this change. Use a portable summary or branch before compaction."));
    return { messages: event.messages.filter(message => message.role === "system") };
  });

  pi.on("agent_start", () => {
    if (slot.current) slot.current.inRun = true;
  });
  pi.on("agent_settled", async (event, ctx) => {
    const session = slot.current;
    if (slot.mode !== "sdk" || session === null) return;
    if (event.aborted) session.children.stop();
    if (slot.fault !== null) return;
    await guardHook(pi, slot, ctx, { hook: event.type, stage: "deliver_children" }, async () => {
      // Only here has Pi finished processing other handlers' continuations
      // and queued input. Print mode and Spawn children would now exit.
      while (!ctx.hasUI && !event.aborted && session.children.running &&
             !missingArrivals(session).some(result => result.wake)) {
        await session.children.next();
        if (slot.current !== session || slot.fault !== null) return;
      }
      session.inRun = false;
      flushArrivals(pi, session, event.aborted ? "stopped" : "idle");
      session.children.settle(session.branch.undelivered(session.latestContext.projection), false);
    });
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    const session = await requireSession(slot);
    await observePersistedPiSources(session);
    const options = event.systemPromptOptions;
    if (options === undefined || (switchable && !activeSpineTools().length)) return;
    // An earlier handler that returned { systemPrompt } makes Pi send that text
    // as the whole prompt and ignore appendSystemPrompt, so extend it instead.
    if (options.forceSystemPrompt !== undefined) {
      return { systemPrompt: session.runtime.extendSystemPrompt(event.systemPrompt) };
    }
    options.appendSystemPrompt = session.runtime.extendSystemPrompt(options.appendSystemPrompt ?? "");
    return undefined;
  });
  pi.on("tool_call", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    try {
      const admission = controlToolAdmission(slot, ctx, event.toolName, event.input);
      if (admission !== undefined) return admission;
      await (await requireSession(slot)).lifecycle.registerToolCall(
        event.toolCallId,
        event.toolName,
        event.input,
      );
      return undefined;
    } catch (cause) {
      if (cause instanceof PiSpineToolLimitError) {
        return { block: true, reason: cause.message };
      }
      if (cause instanceof PiSamplingLifecycleError && cause.cause instanceof SpineToolInputError) {
        return { block: true, reason: cause.cause.message };
      }
      faultAndAbort(pi, slot, ctx, { hook: "tool_call", stage: "register_tool_call" }, cause);
      if ((PI_SPINE_TOOL_NAMES as readonly string[]).includes(event.toolName)) {
        return { block: true, reason: "Spine lifecycle fault", terminate: true };
      }
      return undefined;
    }
  });
  pi.on("tool_result", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    await guardHook(pi, slot, ctx, { hook: "tool_result", stage: "finish_tool_call" }, async () => {
      await (await requireSession(slot)).lifecycle.finishToolCall(event.toolCallId, !event.isError);
    });
  });
  pi.on("turn_end", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    const boundary = { hook: "turn_end", stage: "finish_sampling" };
    return guardHook(pi, slot, ctx, boundary, async () => {
      const session = await requireSession(slot);
      if (session !== slot.current) return;
      const commit = await session.lifecycle.finishTurn({
        message: event.message as PiAgentMessage,
        aborted: ctx.signal?.aborted === true,
      });
      if (session !== slot.current || commit === null || commit.type !== "committed") return;
      boundary.stage = "launch_children";
      launchChildren(pi, ctx, slot, session, commit.projection, getCompactionMode(), childInvocation);
      const commitInfo = {
        sessionId: ctx.sessionManager.getSessionId(),
        commit,
        entries: onSamplingCommitPublication || onSamplingCommit ? ctx.sessionManager.getBranch() : [],
      };
      boundary.stage = "sampling_commit_publication";
      const publication = await onSamplingCommitPublication?.(commitInfo);
      if (publication !== undefined) {
        if (publishCommitted === undefined) {
          throw new Error("Canonical committed publication requires an active Host owner boundary");
        }
        const rawRecord = commit.record;
        if (rawRecord.type !== "sampling_commit") {
          renderSpineTree(ctx, slot, await requireSession(slot));
          return;
        }
        const sampling = rawRecord.record;
        const operationId = [
          "spine.canonical",
          ctx.sessionManager.getSessionId(),
          sampling.commit_id.thread,
          sampling.epoch,
          sampling.commit_id.value,
        ].join(":");
        boundary.stage = "publish_committed";
        await publishCommitted({
          schema: "spine-tree-post-commit/v1",
          effectType: publication.effectType,
          receipt: {
            schema: "spine-tree-receipt/v1",
            receiptId: `receipt:${operationId}`,
            operationId,
            effectId: commit.transactionId,
            targetOwner: "spine.canonical",
            status: "committed",
            commitId: sampling.commit_id.value,
            ...(publication.binding === undefined ? {} : { binding: publication.binding }),
          },
          record: {
            schema: "spine.canonical.sampling-commit/v1",
            sessionId: ctx.sessionManager.getSessionId(),
            transactionId: commit.transactionId,
            record: sampling,
          },
          projection: commit.projection,
          ...(publication.binding === undefined ? {} : { binding: publication.binding }),
        });
      }
      boundary.stage = "sampling_commit_observer";
      await onSamplingCommit?.(commitInfo);
      boundary.stage = "render_tree";
      renderSpineTree(ctx, slot, await requireSession(slot));
      boundary.stage = "deliver_children";
      if (slot.current === session) return arrivalDrafts(session, event.entries);
    });
  });

  function failPendingCompaction(ctx: ExtensionContext, hook: string): void {
    if (!takePendingCompaction(slot)) return;
    faultAndAbort(pi, slot, ctx, { hook, stage: "post_compact_abort" },
      new Error("Pi did not acknowledge the completed Spine compaction"));
  }

  pi.on(
    "session_before_compact",
    async (
      event: SessionBeforeCompactEvent,
      ctx: ExtensionContext,
    ): Promise<{ cancel?: boolean; compaction?: CompactionResult } | undefined> => {
    compacting = true;
    if (slot.mode !== "sdk") return;
    let session: ActivePiSession;
    try {
      session = await requireSession(slot);
    } catch (cause) {
      faultAndAbort(pi, slot, ctx, { hook: "session_before_compact", stage: "require_session" }, cause);
      return { cancel: true };
    }
    // Compact requires every birth to have arrived; it runs again once they have.
    const pending = unarrivedBirths(session.latestContext.projection);
    if (pending.length > 0) {
      if (ctx.hasUI) ctx.ui.notify(`Spine compaction waits for spawned children ${formatBirths(pending)}`, "warning");
      return { cancel: true };
    }
    const compactionMode = getCompactionMode();
    const compact = compactor ?? (compactionMode === "host" ? leaveToHost : compactWithSpine);
    // A compactor may give later handlers another branch; the session is checked against Pi's.
    const { branchEntries } = event;
    const aborted = () => event.signal?.aborted === true;
    let result: SessionBeforeCompactResult | void;
    let retained: ReturnType<typeof retainedPiMessages>;
    try {
      if (options.hostReplaysKept && compactionMode === "host") {
        await replayedEntries(session.branch.read(), ctx);
        assertCurrentSession(slot, session);
      }
      const view = await compactionView(slot, session, event, ctx, compactionMode);
      if (aborted()) return { cancel: true };
      assertCurrentSession(slot, session);
      assertCompactionBranch(branchEntries, ctx);
      if (compactionMode === "host") foldPreparation(view);
      result = await compact(view, ctx);
      if (aborted() || result?.cancel === true) return { cancel: true };
      assertCurrentSession(slot, session);
      assertCompactionBranch(branchEntries, ctx);
      if (compactionMode === "host") return result ?? undefined;
      retained = retainedPiMessages(event);
    } catch (cause) {
      if (isPiCompactionHostAbort(event, cause)) return { cancel: true };
      notifyPiCompactionFailure(ctx, cause);
      return { cancel: true };
    }
    // Spine commits its own compaction before Pi stores it.
    const { compaction } = result as { compaction: CompactionResult };
    try {
      const replacementMessages: PiAgentMessage[] = [
        {
          role: "compactionSummary",
          summary: compaction.summary,
          tokensBefore: event.preparation.tokensBefore,
          timestamp: Date.now(),
        },
        ...retained.messages,
      ];
      const source = await session.lifecycle.sourceSnapshot();
      assertCurrentSession(slot, session);
      assertCompactionBranch(branchEntries, ctx);
      const barrier = buildCompactBarrier(source, replacementMessages.length);
      await session.lifecycle.compact(barrier, replacementMessages, [null, ...retained.entryIds]);
      if (slot.current !== session) return { cancel: true };
      const onAbort = () => failPendingCompaction(ctx, "session_before_compact");
      slot.pendingSpineCompaction = {
        summary: compaction.summary,
        firstKeptEntryId: retained.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        removeAbortListener: () => event.signal.removeEventListener("abort", onAbort),
      };
      renderSpineTree(ctx, slot, session);
      event.signal.addEventListener("abort", onAbort, { once: true });
      if (event.signal.aborted) {
        onAbort();
        return { cancel: true };
      }
      return { compaction };
    } catch (cause) {
      if (slot.current !== session) return { cancel: true };
      if (!takePendingCompaction(slot) && session.lifecycle.fault === null && isPiCompactionHostAbort(event, cause)) {
        return { cancel: true };
      }
      faultAndAbort(pi, slot, ctx, { hook: "session_before_compact", stage: "compact" }, cause);
      return { cancel: true };
    }
  });
  pi.on("session_compact_failed", async (event, ctx) => {
    compacting = false;
    failPendingCompaction(ctx, "session_compact_failed");
    const session = slot.current;
    if (session && !session.inRun && ctx.isIdle() && slot.fault === null) {
      await guardHook(pi, slot, ctx, { hook: event.type, stage: "deliver_children" }, async () => {
        flushArrivals(pi, session, "idle");
      });
    }
  });
  pi.on("session_compact", async (event: SessionCompactEvent, ctx: ExtensionContext) => {
    compacting = false;
    if (slot.mode !== "sdk") return;
    const compactionMode = getCompactionMode();
    if (compactionMode === "host") {
      await guardHook(pi, slot, ctx, { hook: "session_compact", stage: "commit_host_compaction" }, async () => {
        const session = await requireSession(slot);
        const branch = ctx.sessionManager.getBranch();
        const resolved = resolveHostCompactionBranch(branch);
        const before = resolved.branch.slice(0, resolved.compactionIndex);
        const { sources } = planPiBranch(ctx.sessionManager.getSessionId(), before, compactionMode);
        await session.lifecycle.observePersistedSources(sources);
        session.bindings.assignEntryIds(sources.map(source => source.entryId));
        await session.lifecycle.previewContext();
        const source = await session.lifecycle.sourceSnapshot();
        assertCurrentSession(slot, session);
        const replacements = hostCompactionReplacements(session, before, sources, resolved.compactionEntry);
        const barrier = buildCompactBarrier(source, replacements.messages.length);
        await session.lifecycle.compact(barrier, replacements.messages, replacements.entryIds);
        if (resolved.compactionIndex + 1 < resolved.branch.length) {
          await observePersistedPiSources(session);
        }
        renderSpineTree(ctx, slot, session);
      });
      return;
    }
    const expected = takePendingCompaction(slot);
    if (expected !== null) {
      const mismatch = spineCompactionMismatch(expected, event, ctx.sessionManager.getBranch());
      if (mismatch !== null) {
        faultAndAbort(pi, slot, ctx, { hook: "session_compact", stage: "validate_interception" }, new Error(mismatch));
      }
      return;
    }
    if (slot.fault !== null) return;
    faultAndAbort(pi, slot, ctx, { hook: "session_compact", stage: "validate_interception" }, new Error("Pi native compaction completed without Spine interception"));
  });
}

/** `"host"`: Pi or a later extension compacts. */
const leaveToHost: Compactor = () => {};

/** Pi's own two lists hold the folded context, for whoever compacts from them. */
function foldPreparation({ event: { preparation }, messages }: CompactionView): void {
  const part = (name: FoldedMessage["part"]) =>
    messages.flatMap((item) => item.part === name ? [item.message] : []) as unknown as typeof preparation.messagesToSummarize;
  preparation.messagesToSummarize.splice(0, Infinity, ...part("history"));
  if (preparation.isSplitTurn) preparation.turnPrefixMessages.splice(0, Infinity, ...part("turnPrefix"));
}

/** `"spine"`: one summary of the whole folded context. */
async function compactWithSpine({ event, messages }: CompactionView, ctx: ExtensionContext): Promise<SessionBeforeCompactResult> {
  const model = ctx.model;
  if (model === undefined) throw new Error("Pi compaction requires an active model");
  const { tools } = piToolState(event.branchEntries);
  const previous = event.preparation.previousSummary === undefined
    ? ""
    : `\n\nPrevious summary:\n${event.preparation.previousSummary}`;
  const response = await ctx.modelRegistry.complete(
    model,
    {
      ...(tools.length > 0 ? { tools } : {}),
      messages: [
        ...convertToLlm(messages.map((item) => item.message) as unknown as Parameters<typeof convertToLlm>[0]),
        {
          role: "user",
          content: [{
            type: "text",
            text: `Create a concise structured continuation summary for this session.${previous}`,
          }],
          timestamp: Date.now(),
        },
      ],
    },
    {
      maxTokens: model.maxTokens,
      signal: event.signal,
      cacheRetention: "none",
      sessionId: randomUUID(),
    },
  );
  if (event.signal?.aborted === true || response.stopReason === "aborted") {
    throw abortError("Pi compaction summarization aborted");
  }
  if (response.stopReason === "error") {
    const detail = typeof response.errorMessage === "string" ? response.errorMessage.trim() : "";
    throw new Error(detail.length > 0 ? detail : "Pi compaction model returned stopReason=error");
  }
  const summary = response.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (summary.length === 0) throw new Error("Pi compaction model returned an empty summary");
  // Without a kept entry Pi records the compaction itself as the first kept entry: nothing before it is kept.
  const compaction = {
    summary,
    firstKeptEntryId: retainedPiMessages(event).firstKeptEntryId,
    tokensBefore: event.preparation.tokensBefore,
  } as CompactionResult;
  const usage = response.usage as CompactionResult["usage"];
  if (usage !== undefined) compaction.usage = usage;
  return { compaction };
}

type PiSystemMessage = NonNullable<CompactionEntry["systemMessage"]>;
type PiToolDeclaration = NonNullable<PiSystemMessage["toolsAdded"]>[number];

function piToolState(branchEntries: readonly SessionEntry[]) {
  const tools = new Map<string, PiToolDeclaration>();
  let recorded = false;
  for (const entry of branchEntries) {
    // Pi derives compaction snapshots from these same system messages.
    if (entry.type !== "message" || entry.message.role !== "system") continue;
    recorded = true;
    for (const { name } of entry.message.toolsRemoved ?? []) tools.delete(name);
    for (const added of entry.message.toolsAdded ?? []) tools.set(added.name, added);
  }
  return { tools: [...tools.values()], recorded };
}

/**
 * The raw messages a Spine compaction keeps after its summary. The summary covers the whole
 * model context, so a finished turn keeps nothing; an unfinished turn (tool calls running, a
 * failed response Pi retries) keeps its own messages from where it began, never earlier
 * than Pi's kept range, so the turn can go on. Older raw history would bring back nodes
 * that closed and folded.
 */
function retainedPiMessages(
  event: {
    branchEntries: readonly SessionEntry[];
    preparation: { firstKeptEntryId: string };
    willRetry?: boolean;
  },
): { messages: PiAgentMessage[]; entryIds: (string | null)[]; firstKeptEntryId: string | undefined } {
  const projection = buildSessionProjection([...event.branchEntries]);
  const entries = projection.entries.map((entry) => ({
    id: entry.sourceEntry.id,
    messages: entry.messages.filter((message) => !isPiHostSystemMessage(message)) as PiAgentMessage[],
  }));
  const kept = entries.findIndex((entry) => entry.id === event.preparation.firstKeptEntryId);
  if (kept < 0) throw new Error("Pi compaction first-kept entry is missing from the active branch");
  const none = { messages: [], entryIds: [], firstKeptEntryId: undefined };
  const last = entries.flatMap((entry) => entry.messages).at(-1);
  if (last === undefined || (event.willRetry !== true && finishedTurn(last))) return none;
  let turn = 0;
  entries.forEach((entry, index) => {
    if (entry.messages.some((message) => message.role === "user")) turn = index;
  });
  const start = Math.max(kept, turn);
  const messages: PiAgentMessage[] = [];
  const entryIds: (string | null)[] = [];
  for (const entry of entries.slice(start)) {
    for (const message of entry.messages) {
      messages.push(message);
      entryIds.push(entry.id);
    }
  }
  return { messages, entryIds, firstKeptEntryId: entries[start]?.id };
}

function finishedTurn(message: PiAgentMessage): boolean {
  if (message.role !== "assistant") return false;
  const reply = message as { stopReason?: string; content?: unknown };
  if (reply.stopReason === "error" || reply.stopReason === "toolUse") return false;
  return !(Array.isArray(reply.content) && reply.content.some((part) => (part as { type?: string }).type === "toolCall"));
}

function observePersistedPiSources(session: ActivePiSession): Promise<void> {
  return session.lifecycle.observePersistedSources(session.branch.read().sources);
}

function branchMessages(entries: readonly ProjectedSessionEntry[]) {
  const messages = new Map<string, PiAgentMessage[]>();
  for (const { sourceEntry, messages: visible } of entries) {
    messages.set(sourceEntry.id, visible.filter(m => !isPiHostSystemMessage(m)) as PiAgentMessage[]);
  }
  return messages;
}

// Host edits can change the rendered view without changing the core plan.
// Bind entry ids and project that view from one synchronous branch snapshot.
function materializeCellsFromBranch(
  publication: PublishedContext,
  bindings: PiSourceBindings,
  projectedMessages: ReadonlyMap<string, PiAgentMessage[]>,
  sources: readonly PiReplaySource[] | null,
): MaterializedPiContextCell[] {
  if (sources) bindings.assignEntryIds(sources.map(source => source.entryId));
  return materializePiContextCells(publication, bindings, { projectedMessages });
}

class PiContextConflict extends Error {}

// Pi structured-clones the hook input (e.g. Buffer becomes Uint8Array).
function matchesPiCopy(message: unknown, incoming: unknown): boolean {
  return isDeepStrictEqual(message, incoming) || isDeepStrictEqual(structuredClone(message), incoming);
}

function materializeFromBranch(
  publication: PublishedContext,
  bindings: PiSourceBindings,
  { entries, sources }: ReturnType<LivePiBranch["forProjection"]>,
  request: ContextEvent | null,
): MaterializedPiContextCell[] {
  const projection = buildSessionProjection(entries as SessionEntry[]);
  if (request) {
    // A context handler returns messages without entry IDs. Folding the branch
    // over a changed list could silently undo a deletion or a redaction.
    const expected = projection.messages.filter(message => !isPiHostSystemMessage(message));
    const incoming = request.messages;
    if (incoming.length !== expected.length || expected.some((message, i) => !matchesPiCopy(message, incoming[i]))) {
      throw new PiContextConflict("Pi context changed before Spine could fold it. Load Spine before other context transformers and reload.");
    }
  }
  return materializeCellsFromBranch(publication, bindings, branchMessages(projection.entries), sources);
}

async function initializeSession(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  runtimeFactory: PiExtensionRuntimeFactory,
  compactionMode: PiCompactionOwnership,
  onSessionReady?: CreatePiExtensionOptions["onSessionReady"],
): Promise<ActivePiSession> {
  const sessionId = ctx.sessionManager.getSessionId();
  const { plan, live } = LivePiBranch.open(ctx.sessionManager, compactionMode);
  let runtime: NodeSpineRuntime | null = null;
  let runtimeThread: string | null = null;
  let latestContext: HostContextEnvelope<PiAgentMessage> | null = null;

  try {
    const recovered = await recoverPiSession({
      plan,
      runtimeFactory(thread) {
        runtimeThread = thread;
        runtime = runtimeFactory.create(thread);
        return runtime.client;
      },
      async adapterFactory(client, bindings) {
        const adapter = await createPiSpineAdapter({
          enabled: true,
          runtime: client,
          host: {
            async claimOwnership(claim) {
              if (claim.context !== "exclusive-final" || claim.compaction !== "exclusive") {
                throw new Error("Pi Spine received an invalid ownership claim");
              }
            },
            async appendCustomEntry(type, entry) {
              pi.appendEntry(type, entry);
            },
            async materializeContext(context) {
              return materializeFromBranch(context, bindings, live.forProjection(), null).map(item => item.message);
            },
            async replaceContext(context) {
              const installed = structuredClone(context);
              if (latestContext === null) {
                latestContext = installed;
              } else {
                Object.assign(latestContext, installed);
              }
            },
          },
        });
        if (adapter === null) {
          throw new Error("Pi Spine adapter unexpectedly disabled");
        }
        return adapter;
      },
    });
    if (runtime === null || latestContext === null) {
      throw new Error("Pi Spine recovery did not install runtime context");
    }
    const initialContext: PublishedContext = latestContext as HostContextEnvelope<PiAgentMessage>;
    const active: ActivePiSession = {
      lifecycle: new PiSamplingLifecycle(recovered.adapter, recovered.bindings, recovered.source, {
        contextReady: true,
      }),
      runtime,
      children: new SpawnChildren((arrival, wake) => deliverArrival(pi, slot, active, ctx, arrival, wake)),
      arrivals: new Map(),
      inRun: false,
      removeChildBoundary: undefined,
      latestContext: initialContext,
      branch: live,
      bindings: recovered.bindings,
    };
    if (onSessionReady && runtimeThread !== null) {
      await onSessionReady({
        sessionId,
        thread: runtimeThread,
        epoch: recovered.source.epoch,
        scopeCursor: [...initialContext.projection.cursor],
        runtime,
        entries: ctx.sessionManager.getBranch(),
      });
    }
    return active;
  } catch (cause) {
    (runtime as NodeSpineRuntime | null)?.dispose();
    throw cause;
  }
}

function childRuntimeFlags(ctx: ExtensionContext): string[] {
  const flags: string[] = [];
  const model = ctx.model;
  if (model !== undefined) {
    flags.push("--provider", model.provider, "--model", model.id);
  }
  if (ctx.thinkingLevel !== undefined) {
    flags.push("--thinking", ctx.thinkingLevel);
  }
  return flags;
}

/** One attempt of one child: a fresh session from the birth prefix, or the same session continued. */
async function executePiChild(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  scope: ChildSessionScope,
  birth: ChildBirthRef,
  prefix: readonly unknown[] | null,
  peers: readonly SpawnTask[],
  task: SpawnTask,
  child: SpawnChildContext,
  sessionIds: Map<number, string>,
  compactionMode: PiCompactionOwnership,
  childInvocation: ChildLauncher,
): Promise<SpawnChildTerminal> {
  child.signal.throwIfAborted();
  const producer = child.producer.join(".");
  const destPath = childSessionPath(scope, birth, child.attempt);
  let sessionId: string;
  let prompt: string;
  const assignment = spineChildAssignmentText(task, peers);
  if (child.mode === "initial" || child.mode === "retry") {
    if (prefix === null) throw new Error(`Pi Spawn child ${producer} has no birth context to start from`);
    sessionId = await withChildWriter(scope, birth, child.attempt, () => writeChildPrefixSession({
      cwd: ctx.cwd,
      destPath,
      entries: prefix,
      birth: child.producer,
      ...(scope.parentSessionFile === undefined ? {} : { parentSession: scope.parentSessionFile }),
    }));
    sessionIds.set(child.attempt, sessionId);
    prompt = assignment;
  } else {
    try {
      const inspection = await inspectChildSession({
        cwd: ctx.cwd,
        destPath,
        expectedId: sessionIds.get(child.attempt) ?? await readChildSessionIdentity(destPath),
        assignment,
        compactionMode,
      });
      sessionId = inspection.id;
      prompt = inspection.assignmentPresent
        ? buildChildContinuation(child.guidance)
        : buildChildContinuation(child.guidance, assignment);
    } catch (cause) {
      const diagnostic = cause instanceof Error ? cause.message : String(cause);
      return {
        outcome: "errored",
        diagnostic,
        executionRef: `${producer}:attempt-${child.attempt}:missing-session`,
        recovery: { continueable: false, reason: diagnostic },
      };
    }
  }
  child.signal.throwIfAborted();
  const activeExtensionPath = resolveActiveExtensionPath(pi);
  const defaultExtensionPath = activeExtensionPath ?? EXTENSION_MODULE_PATH;
  const invocation: PiChildInvocation = typeof childInvocation === "function"
    ? await childInvocation({
      producer,
      attempt: child.attempt,
      mode: child.mode,
      sessionId,
      sessionPath: destPath,
      assignment,
      task,
    })
    : childInvocation;
  child.signal.throwIfAborted();
  if (typeof invocation.command !== "string" || invocation.command.length === 0) {
    throw new Error("Pi Spawn child invocation requires a command");
  }
  const invocationArgs = invocation.args ?? [];
  const rawExtensionPaths = invocation.extensionPaths ?? [defaultExtensionPath];
  if (rawExtensionPaths.some((path) => typeof path !== "string" || path.length === 0)) {
    throw new Error("Pi Spawn child invocation extension paths must be non-empty strings");
  }
  const extraExtensionPaths = filterChildExtensionPaths(rawExtensionPaths, invocationArgs);
  const canonicalDefaultModule = canonicalizeExtensionPath(EXTENSION_MODULE_PATH);
  const usesCanonicalModule = [
    ...extractCliExtensionPaths(invocationArgs),
    ...rawExtensionPaths,
  ].some((path) => canonicalizeExtensionPath(path) === canonicalDefaultModule);
  const childCompactionArgs = compactionMode === "host" && usesCanonicalModule
    ? [`--${CHILD_COMPACTION_FLAG}=host`]
    : [];
  const tools = pi.getActiveTools();
  const prompts = typeof childInvocation === "function" ? undefined : childInvocation.prompts;
  const result = await withPromptArgs(prompts, (promptArgs) => {
    child.signal.throwIfAborted();
    return withChildWriter(scope, birth, child.attempt, () => pi.exec(
      invocation.command,
      [
        ...invocationArgs,
        ...promptArgs,
        "--mode",
        "json",
        "-p",
        "--session",
        destPath,
        ...extraExtensionPaths.flatMap((path) => ["--extension", path]),
        `--${CHILD_FLAG}=true`,
        `--${PARENT_PID_FLAG}=${process.pid}`,
        ...childCompactionArgs,
        // The child runs with exactly the parent's active tools.
        ...(tools.length === 0 ? ["--no-tools"] : ["--tools", tools.join(",")]),
        ...childRuntimeFlags(ctx),
        prompt,
      ],
      { cwd: ctx.cwd, signal: child.signal },
    ));
  });
  const executionRef = `${producer}:attempt-${child.attempt}:${sessionId}`;
  // The child's own session is its result record, the same one recovery reads.
  const { open, terminal: end, diagnostic } = await readChildState(destPath, compactionMode);
  // pi.exec kills the child only through child.signal: a cancelled child that had not ended is aborted.
  if (child.signal.aborted && end?.outcome !== "completed") return { outcome: "aborted", executionRef };
  const terminal: SpawnChildTerminal = end ?? {
    outcome: "errored",
    diagnostic: diagnostic ?? (open > 0
      ? `Pi Spawn child exited while ${open} of its own children had not arrived`
      : "Pi Spawn child exited without a final reply"),
  };
  if (result.code === 0) return { ...terminal, executionRef };
  // A failed exit says why; a completed child keeps its memory.
  const stderr = result.stderr.trim();
  const exit = stderr.length > 0 ? stderr : `Pi child exited with code ${result.code}`;
  return { ...terminal, diagnostic: terminal.diagnostic === undefined ? exit : `${terminal.diagnostic}; ${exit}`, executionRef };
}

const CONTROL_TOOLS = ["spine_open", "spine_close", "spine_next", "spine_spawn"] as const;

function controlToolAdmission(
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  toolName: string,
  input: Record<string, unknown>,
): { block: true; reason: string } | undefined {
  if (!CONTROL_TOOLS.includes(toolName as (typeof CONTROL_TOOLS)[number])) return undefined;
  operationFromPiToolCall(toolName as (typeof CONTROL_TOOLS)[number], input);
  const fault = slot.fault ?? slot.current?.lifecycle.fault ?? null;
  if (fault !== null) {
    const detail = fault instanceof Error ? fault.message : String(fault);
    return { block: true, reason: `Spine durability is faulted: ${detail}` };
  }
  if (slot.current === null) return undefined;
  const reason = spineToolRefusal(
    slot.current.latestContext.projection,
    toolName as (typeof CONTROL_TOOLS)[number],
    slot.current.branch.read().entered,
    (ctx.sessionManager.getHeader() as { birth?: number[] } | null)?.birth ?? null,
    slot.current.lifecycle.responseCalls,
  );
  return reason === null ? undefined : { block: true, reason };
}

function childScope(ctx: ExtensionContext): ChildSessionScope {
  const parentSessionFile = ctx.sessionManager.getSessionFile();
  return {
    parentSessionId: ctx.sessionManager.getSessionId(),
    ...(parentSessionFile === undefined ? {} : { parentSessionFile }),
  };
}

/** Names each birth by the Pi entry at its sampling's first source boundary on the current branch. */
function birthRefs(
  sources: readonly PiReplaySource[],
  births: readonly SpawnBirth[],
): ChildBirthRef[] {
  const entries = new Map(sources.map((source) => [source.boundary, source.entryId]));
  return births.map((birth) => {
    const origin = entries.get(birth.start);
    if (origin === undefined || origin === null) {
      throw new Error(`Pi Spawn birth ${birth.producer.join(".")} has no session entry at boundary ${birth.start}`);
    }
    return { origin, producer: birth.producer };
  });
}

/** Starts the children whose births this commit made; the sampling prefix is their fixed birth context. */
function launchChildren(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  slot: MutableSessionSlot,
  session: ActivePiSession,
  projection: SpineProjection,
  compactionMode: PiCompactionOwnership,
  childInvocation: ChildLauncher,
): void {
  const births = trackChildren(pi, slot, session, projection);
  if (births.length === 0) return;
  const leaf = slot.samplingLeaf;
  let prefix: SessionEntry[] | undefined;
  const scope = childScope(ctx);
  const refs = new Map(birthRefs(session.branch.read().sources, births).map((ref) => [ref.producer.join("."), ref]));
  const recovery = spawnRecoveryPolicy(ctx, pi, true);
  session.children.launch(births, (birth, peers, signal) => {
    const ref = refs.get(birth.producer.join("."))!;
    const sessionIds = new Map<number, string>();
    return runSpawnChild({
      producer: birth.producer,
      task: birth.task,
      signal,
      ...(recovery === undefined ? {} : { recovery }),
      executor: {
        execute(task, child) {
          prefix ??= leaf === null ? [] : ctx.sessionManager.getBranch(leaf);
          if (leaf !== null && prefix.at(-1)?.id !== leaf) throw new Error("Pi Spawn birth context is unavailable");
          return executePiChild(pi, ctx, scope, ref, prefix, peers, task, child, sessionIds, compactionMode, childInvocation);
        },
      },
    });
  });
}

/**
 * Register every outstanding birth before a new turn can launch it. Read its
 * newest attempt once the previous branch's writer has stopped. One that
 * ended arrives as it ended, one that did not arrives aborted. Both failures
 * await a recovery decision, and without a UI are abandoned. An arrival read
 * from a child's record does not wake the parent; one from a child that ran
 * again after a Continue or Retry does, like any running child's.
 */
async function recoverChildren(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  slot: MutableSessionSlot,
  session: ActivePiSession,
  compactionMode: PiCompactionOwnership,
  childInvocation: ChildLauncher,
): Promise<void> {
  const births = trackChildren(pi, slot, session, session.latestContext.projection);
  if (births.length === 0) return;
  const scope = childScope(ctx);
  const refs = birthRefs(session.branch.read().sources, births);
  // A restarted parent cannot reconstruct the birth prefix, even after a failed Continue.
  const recovery = spawnRecoveryPolicy(ctx, pi, false);
  const attempts = childSessionAttempts(scope);
  for (const [index, birth] of births.entries()) {
    const ref = refs[index]!;
    let ran = false;
    session.children.start(birth, async (signal) => {
      const latest = await latestChildSession(scope, ref, attempts, signal);
      signal.throwIfAborted();
      const sessionIds = new Map<number, string>();
      return runSpawnChild({
        producer: birth.producer,
        task: birth.task,
        signal,
        ...(recovery === undefined ? {} : { recovery }),
        executor: {
          async execute(task, child) {
            if (child.mode === "initial") {
              const interrupted = "the parent session restarted before this child returned";
              if (latest === null) return {
                outcome: "aborted",
                diagnostic: interrupted,
                recovery: { continueable: false, reason: "no child session was saved" },
              };
              try {
                const saved = await readChildState(latest.path, compactionMode);
                return saved.terminal ?? { outcome: "aborted", diagnostic: saved.diagnostic ?? interrupted };
              } catch (cause) {
                return {
                  outcome: "errored",
                  diagnostic: cause instanceof Error ? cause.message : String(cause),
                  recovery: { continueable: false, reason: "the saved child session could not be read" },
                };
              }
            }
            // Continue is offered only for a saved session.
            ran = true;
            return executePiChild(pi, ctx, scope, ref, null, [], task, {
              ...child,
              attempt: latest!.attempt + child.attempt,
            }, sessionIds, compactionMode, childInvocation);
          },
        },
      });
    }, () => ran);
  }
  // Keep session initialization responsible for discovery errors, without
  // waiting for recovery dialogs or continued children.
  try {
    await attempts;
  } catch (cause) {
    if (slot.current !== session) return;
    session.children.dispose();
    throw cause;
  }
}

/** Subscribe only while births are outstanding: Pi builds a full preview for this boundary. */
function trackChildren(pi: ExtensionAPI, slot: MutableSessionSlot, session: ActivePiSession, projection: SpineProjection) {
  const open = session.branch.undelivered(projection);
  session.children.settle(open, false);
  if (open.length === 0 && session.arrivals.size === 0) {
    session.removeChildBoundary?.();
    session.removeChildBoundary = undefined;
  } else {
    session.removeChildBoundary ??= pi.on("agent_before_settle", (event, ctx) =>
      guardHook(pi, slot, ctx, { hook: event.type, stage: "deliver_children" }, async () => {
        if (slot.current !== session || slot.fault !== null) return;
        // Do not tie a continuation to a replaceable draft: a later handler
        // could repeatedly substitute its own message and keep our wake.
        flushArrivals(pi, session, "before_settle");
        if ([...session.arrivals.values()].some(result => result.wake)) return { continue: true };
      }));
  }
  return open;
}

function deliverArrival(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  session: ActivePiSession,
  ctx: ExtensionContext,
  arrival: SpawnArrival,
  wake: boolean,
): void {
  if (slot.current !== session || slot.fault !== null) return;
  try {
    const key = arrival.producer.join(".");
    if (session.inRun || (wake && !ctx.isIdle())) {
      session.arrivals.set(key, { arrival, wake });
      return;
    }
    if (!session.branch.undelivered(session.latestContext.projection).some(birth => birth.producer.join(".") === key)) return;
    pi.sendMessage(arrivalMessage(arrival), { triggerTurn: wake });
  } catch (cause) {
    faultAndAbort(pi, slot, ctx, { hook: "spawn", stage: "deliver_child" }, cause);
  }
}

function missingArrivals(session: ActivePiSession) {
  if (!session.arrivals.size) return [];
  const missing = new Set(session.branch.undelivered(session.latestContext.projection).map(birth => birth.producer.join(".")));
  return [...session.arrivals].filter(([key]) => missing.has(key)).map(([, result]) => result);
}

/** Proposing an entry isn't a receipt. Pi can discard drafts or abort before the next request. */
function arrivalDrafts(session: ActivePiSession, entries: SessionBoundaryDraft[]) {
  const drafts = missingArrivals(session).map(({ arrival }) => {
    const { role, timestamp, ...message } = arrivalMessage(arrival);
    return { type: "custom_message" as const, ...message };
  });
  if (drafts.length) return { entries: [...entries, ...drafts] };
}

function flushArrivals(pi: ExtensionAPI, session: ActivePiSession, phase: "before_settle" | "stopped" | "idle"): void {
  const remaining = missingArrivals(session);
  if (phase !== "before_settle") session.arrivals.clear();
  const wake = phase === "idle" && remaining.some(result => result.wake);
  for (const [index, { arrival }] of remaining.entries()) {
    pi.sendMessage(arrivalMessage(arrival), { triggerTurn: wake && index === remaining.length - 1 });
  }
}

function assertCurrentSession(slot: MutableSessionSlot, session: ActivePiSession): void {
  if (slot.current !== session) throw new Error("Pi Spine session changed while preparing context");
  const fault = slot.fault ?? session.lifecycle.fault;
  if (fault !== null) throw new Error("Pi Spine extension is faulted", { cause: fault });
}

function assertCompactionBranch(branchEntries: readonly SessionEntry[], ctx: ExtensionContext): void {
  // A manual summary can await the provider while an idle custom message is
  // persisted. Cancel before the compact barrier rather than swallowing its tail.
  const branch = ctx.sessionManager.getBranch();
  if (branch.at(-1)?.id !== branchEntries.at(-1)?.id) {
    throw abortError("Pi session changed during compaction; no compact was committed");
  }
}

async function requireSession(slot: MutableSessionSlot): Promise<ActivePiSession> {
  if (slot.fault !== null) throw new Error("Pi Spine extension is faulted", { cause: slot.fault });
  if (slot.current !== null) return slot.current;
  if (slot.initialization !== null) return slot.initialization;
  throw new Error("Pi Spine session is not initialized");
}

async function beginSessionInitialization(
  slot: MutableSessionSlot,
  initialize: () => Promise<ActivePiSession>,
): Promise<ActivePiSession | undefined> {
  releaseSession(slot);
  const generation = slot.generation;
  slot.fault = null;
  slot.notified = false;
  const pending = initialize();
  slot.initialization = pending;
  try {
    const session = await pending;
    if (slot.generation !== generation) {
      session.runtime.dispose();
      return;
    }
    slot.current = session;
    slot.initialization = null;
    return session;
  } catch (cause) {
    if (slot.generation !== generation) return;
    slot.initialization = null;
    throw cause;
  }
}

interface PiHookBoundary {
  hook: string;
  stage: string;
}

async function guardHook<T>(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  boundary: PiHookBoundary,
  operation: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await operation();
  } catch (cause) {
    faultAndAbort(pi, slot, ctx, boundary, cause);
  }
}

/** Diagnostic only: never archive payloads, model context, or arbitrary error properties. */
function faultErrors(cause: unknown): { name: string; code?: string; message: string }[] {
  const errors: { name: string; code?: string; message: string }[] = [];
  for (let depth = 0; depth < 4 && cause !== undefined; depth += 1) {
    const code = cause instanceof Error && "code" in cause && typeof cause.code === "string"
      ? cause.code.slice(0, 128) : undefined;
    errors.push({
      name: cause instanceof Error ? cause.name.slice(0, 128) : "NonErrorThrow",
      ...(code === undefined ? {} : { code }),
      message: (cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "Non-Error thrown value").slice(0, 2048),
    });
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return errors;
}

function faultAndAbort(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  boundary: PiHookBoundary,
  cause: unknown,
): void {
  const firstFault = slot.fault === null;
  slot.fault ??= cause;
  if (firstFault) {
    const diagnostic = {
      schema: "spine.fault/v1",
      ...boundary,
      timestamp: Date.now(),
      errors: faultErrors(cause),
    };
    try {
      const projection = slot.current?.latestContext.projection;
      pi.appendEntry("spine.fault.v1", {
        ...diagnostic,
        sessionId: ctx.sessionManager.getSessionId(),
        transactionId: slot.current?.latestContext.transactionId ?? null,
        ...(projection === undefined ? {} : {
          cursor: [...projection.cursor],
          lastBoundary: projection.last_boundary,
        }),
      });
    } catch (persistenceError) {
      // Keep the original latch and cancellation even when the session store fails.
      console.error(JSON.stringify({ ...diagnostic, persistenceErrors: faultErrors(persistenceError) }));
    }
  }
  ctx.abort();
  if (!slot.notified && ctx.hasUI) {
    slot.notified = true;
    ctx.ui.notify(cause instanceof PiContextConflict ? cause.message : "Spine faulted; current Pi operation aborted", "error");
  }
}

function isPiCompactionHostAbort(event: SessionBeforeCompactEvent, cause: unknown): boolean {
  return event.signal?.aborted === true || isAbortError(cause);
}

function notifyPiCompactionFailure(ctx: ExtensionContext, cause: unknown): void {
  const message = cause instanceof Error && cause.message.trim() !== ""
    ? cause.message
    : "Pi compaction failed";
  ctx.ui.notify(message, "error");
}

/**
 * The parent that would read this child's terminal memory is gone. Take Pi's own
 * SIGTERM path (stop tracked tool processes, emit session_shutdown, which aborts
 * a running turn, then exit); it also covers a child that has not started its
 * turn yet. The session file stays for recovery.
 */
function endOrphanedChild(): void {
  process.kill(process.pid, "SIGTERM");
  setTimeout(() => process.exit(1), ORPHAN_EXIT_GRACE_MS).unref();
}

function isAbortError(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "name" in cause && cause.name === "AbortError";
}

function abortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function disposeCurrent(slot: MutableSessionSlot): void {
  slot.current?.removeChildBoundary?.();
  slot.current?.children.dispose();
  slot.current?.runtime.dispose();
  slot.current = null;
}

/** The tree the model saw when it made the call being admitted. */
function admittedToolResult(slot: MutableSessionSlot, name: SpineToolName, input: Record<string, unknown>): string {
  if (slot.current === null) throw new Error("a Spine tool ran before its session published a context");
  return spineToolResult(slot.current.latestContext.projection, name, input, slot.current.runtime.nodePrompt());
}

function toolResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: { staged: true } };
}

function resolveActiveExtensionPath(pi: ExtensionAPI): string | undefined {
  if (typeof pi.getAllTools !== "function") return undefined;
  let tools: ReturnType<ExtensionAPI["getAllTools"]>;
  try {
    tools = pi.getAllTools();
  } catch {
    return undefined;
  }
  if (!Array.isArray(tools)) return undefined;
  const ordered = [
    ...tools.filter((tool) => tool?.name === "spine_spawn"),
    ...tools.filter((tool) => tool?.name !== "spine_spawn" && PI_SPINE_TOOL_NAMES.includes(tool?.name as SpineToolName)),
  ];
  for (const tool of ordered) {
    const info = tool?.sourceInfo;
    const path = info?.path;
    if (typeof path !== "string") continue;
    const trimmed = path.trim();
    if (trimmed.length === 0 || trimmed.startsWith("<") || info?.source === "inline") {
      continue;
    }
    return trimmed;
  }
  return undefined;
}

function renderSpineTree(ctx: ExtensionContext, slot: MutableSessionSlot, session: ActivePiSession): void {
  slot.treeDisplay.publish(ctx, slot.generation, session.latestContext.projection);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function compactionView(
  slot: MutableSessionSlot,
  session: ActivePiSession,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  compactionMode: PiCompactionOwnership,
): Promise<CompactionView> {
  assertCurrentSession(slot, session);
  const sessionId = ctx.sessionManager.getSessionId();
  const branch = event.branchEntries;
  const replaySources = planPiBranch(sessionId, branch, compactionMode).sources;
  await session.lifecycle.observePersistedSources(replaySources);
  await session.lifecycle.previewContext();
  assertCurrentSession(slot, session);

  const sessionProjection = buildSessionProjection(branch as SessionEntry[]);
  const projectedEntries = sessionProjection.entries;
  const firstKeptIndex = projectedEntries.findIndex(
    (entry) => entry.sourceEntry.id === event.preparation.firstKeptEntryId,
  );
  if (firstKeptIndex < 0) {
    throw new Error("Pi compaction first-kept entry is missing from the active branch");
  }
  const boundaryStart = projectedEntries[0]?.sourceEntry.type === "compaction" ? 1 : 0;
  const turnStartIndex = event.preparation.isSplitTurn === true
    ? findProjectedTurnStartIndex(projectedEntries, firstKeptIndex, boundaryStart)
    : -1;
  const hasSplitTurn = event.preparation.isSplitTurn === true
    && turnStartIndex >= boundaryStart
    && turnStartIndex < firstKeptIndex;
  const historyEnd = hasSplitTurn ? turnStartIndex : firstKeptIndex;

  const placed = placeMessages(session, projectedEntries, replaySources);
  const messages = placed.map(({ pos, item }): FoldedMessage => ({
    part: pos < boundaryStart ? "checkpoint" : pos < historyEnd ? "history" : pos < firstKeptIndex ? "turnPrefix" : "kept",
    ...item,
  }));
  return { event, messages, branchEntries: foldedBranch(branch, projectedEntries, placed, event.preparation.firstKeptEntryId) };
}

// A fold's position decides which side of a cut it belongs to. Its covered
// entries need not include that position: spine_next can still speak for itself.
interface PlacedMessage {
  pos: number;
  item: CompactionMessage;
  withoutReasoning?: boolean;
}

function placeMessages(
  session: ActivePiSession,
  entries: readonly ProjectedSessionEntry[],
  sources: readonly PiReplaySource[],
  byEntry = branchMessages(entries),
): PlacedMessage[] {
  const cells = materializeCellsFromBranch(session.latestContext, session.bindings, byEntry, sources);
  const locate = indexCompactionSources(sources, entries, cells, session.latestContext.projection);
  const placed: PlacedMessage[] = [];
  const checkpoint = entries[0]?.sourceEntry.type === "compaction";
  let lastPos = checkpoint ? 1 : 0;
  // observePersistedSources and previewContext already included the durable
  // tail. Appending unused Pi messages here would undo a previous fold.
  for (const cell of cells) {
    if (isPiHostSystemMessage(cell.message)) continue;
    const { pos, covered } = locate(cell, lastPos);
    const message = cell.message;
    if (checkpoint && message.role === "compactionSummary") {
      placed.push({ pos: 0, item: { entryId: entries[0]!.sourceEntry.id, message } });
    } else if (pos !== undefined) {
      lastPos = Math.max(lastPos, pos);
      const item = cell.entryId === null ? { coveredEntryIds: covered, message } : { entryId: cell.entryId, message };
      placed.push({ pos, item, withoutReasoning: cell.withoutReasoning });
    }
  }
  return placed;
}

/** The branch as the model sees it, linked in one line. */
function foldedBranch(
  branch: readonly SessionEntry[],
  projected: readonly ProjectedSessionEntry[],
  placed: readonly PlacedMessage[],
  firstKeptEntryId: string,
): SessionEntry[] {
  const head = projected[0]?.sourceEntry;
  const checkpoint = head?.type === "compaction" ? head : undefined;
  // Only the visible plan speaks for conversation entries. In a retained
  // range the descriptor covering a hidden entry can already be summarized.
  const groups = new Map<string, CompactionMessage[]>();
  for (const { sourceEntry } of projected) {
    // An edit can delete the last message from an entry. Its raw form must
    // still be replaced by the (empty) group.
    if (sourceEntry.type !== "compaction" && sessionEntryToContextMessages(sourceEntry).some(m => !isPiHostSystemMessage(m))) {
      groups.set(sourceEntry.id, []);
    }
  }
  for (const { pos, item } of placed) {
    const at = projected[pos]!.sourceEntry;
    if (at === checkpoint) continue;
    const group = groups.get(at.id);
    if (group) group.push(item);
    else groups.set(at.id, [item]);
  }
  const folded: SessionEntry[] = [];
  const push = (entry: SessionEntry) => folded.push({ ...entry, parentId: folded.at(-1)?.id ?? null });
  for (const entry of branch) {
    // The copied messages already incorporate edits, before Spine added
    // anchors and removed reasoning tied to the old prefix.
    const appliedEdit = entry.type === "context_edit" && groups.has(entry.targetId);
    const group = appliedEdit ? [] : groups.get(entry.id);
    if (!group) {
      push(entry);
      continue;
    }
    // Both cuts address positions in this copy, not necessarily messages.
    // A fold can leave no message, or put memory before a surviving spine_next.
    const cut = entry.id === firstKeptEntryId || entry.id === checkpoint?.firstKeptEntryId;
    if (cut && group.length === 0) {
      push({ type: "custom", customType: "spine.folded_cut", id: entry.id, timestamp: entry.timestamp, parentId: null });
    }
    for (const [index, item] of group.entries()) {
      const useOriginal = cut ? index === 0 : "entryId" in item;
      const id = useOriginal ? entry.id : `spine-fold-${folded.length}`;
      if ("entryId" in item) {
        if (entry.type === "message") push({ ...entry, id, message: item.message } as SessionEntry);
        else if (entry.type === "custom_message" && item.message.role === "custom") {
          push({ ...entry, id, content: item.message.content } as SessionEntry);
        } else push({ ...entry, id });
      } else {
        const { customType, content, display, details } = item.message as Extract<PiAgentMessage, { role: "custom" }>;
        push({ type: "custom_message", id, parentId: null, timestamp: entry.timestamp, customType, content, display, details } as SessionEntry);
      }
    }
  }
  return folded;
}

/** The stretch of the session, both ends included, that a message Spine wrote stands for. */
function projectedSpan(
  cell: MaterializedPiContextCell["cell"],
  nodes: ReadonlyMap<string, SpineProjection["nodes"][number]>,
): { start: number; end: number } | undefined {
  if (cell.type === "source") return undefined;
  if ("MemorySlot" in cell.item) {
    const slot = cell.item.MemorySlot;
    if ("Summary" in slot) return slot.Summary.source;
    if ("Birth" in slot) return slot.Birth.source;
  }
  if ("SyntheticNode" in cell.item) {
    const node = nodes.get(cell.item.SyntheticNode.node_id.join("."));
    if (node !== undefined) return { start: node.start, end: node.end ?? Number.MAX_SAFE_INTEGER };
  }
  return undefined;
}

// A validated compact barrier has strictly increasing replacement boundaries;
// each later source advances by one. Edits may hide entries without renumbering them.
function lowerBound(sources: readonly { boundary: number }[], boundary: number): number {
  let low = 0;
  let high = sources.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (sources[mid]!.boundary < boundary) low = mid + 1;
    else high = mid;
  }
  return low;
}

function indexCompactionSources(
  sources: readonly PiReplaySource[],
  projected: readonly ProjectedSessionEntry[],
  cells: readonly MaterializedPiContextCell[],
  projection: SpineProjection,
) {
  const entryIndex = new Map(projected.map((entry, index) => [entry.sourceEntry.id, index]));
  const nodes = new Map(projection.nodes.map(node => [node.id.join("."), node]));
  const own = new Set(cells.flatMap(item => item.entryId ?? []));
  const positions: { boundary: number; pos: number }[] = [];
  const coverable: { boundary: number; entryId: string }[] = [];
  for (const { boundary, entryId } of sources) {
    if (entryId === null) continue;
    const pos = entryIndex.get(entryId);
    if (pos !== undefined) positions.push({ boundary, pos });
    // A message that still speaks for itself (e.g. spine_next) is never covered.
    if (!own.has(entryId)) coverable.push({ boundary, entryId });
  }

  return function locate({ cell, entryId, message }: MaterializedPiContextCell, fallback: number) {
    if (cell.type === "source") {
      if (entryId !== null) return { pos: entryIndex.get(entryId), covered: [] };
      const retained = retainedPosition(message);
      return { pos: retained && entryIndex.get(retained.at), covered: retained?.coveredEntryIds ?? [] };
    }
    const span = projectedSpan(cell, nodes);
    if (span === undefined) return { pos: fallback, covered: [] };

    // Placement uses [start, end). A descriptor prefers its exact start,
    // otherwise the first mapped position in the span. Coverage includes end.
    const first = positions[lowerBound(positions, span.start)];
    const descriptor = "SyntheticNode" in cell.item;
    const pos = first && (first.boundary < span.end || (descriptor && first.boundary === span.start))
      ? first.pos : undefined;
    const covered = new Set<string>();
    for (let i = lowerBound(coverable, span.start); i < coverable.length; i++) {
      const source = coverable[i]!;
      if (source.boundary > span.end) break;
      covered.add(source.entryId);
    }
    return { pos: pos ?? fallback, covered: [...covered] };
  };
}

function isTurnStartMessage(message: PiAgentMessage): boolean {
  switch (message.role) {
    case "user":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    default:
      return false;
  }
}

function findProjectedTurnStartIndex(
  entries: readonly { sourceEntry: SessionEntry; messages: readonly unknown[] }[],
  entryIndex: number,
  startIndex: number,
): number {
  for (let index = entryIndex; index >= startIndex; index -= 1) {
    const entry = entries[index]!;
    if (entry.sourceEntry.type === "compaction") continue;
    if (entry.messages.some((message) => isTurnStartMessage(message as PiAgentMessage))) {
      return index;
    }
  }
  return -1;
}

function resolveHostCompactionBranch(
  branch: readonly SessionEntry[],
): { branch: readonly SessionEntry[]; compactionIndex: number; compactionEntry: CompactionEntry } {
  const latestIndex = findLatestUnanchoredCompactionIndex(branch);
  if (latestIndex >= 0) {
    return {
      branch,
      compactionIndex: latestIndex,
      compactionEntry: branch[latestIndex] as CompactionEntry,
    };
  }
  throw new Error("Pi session_compact did not find an unanchored persisted compaction entry");
}

function findLatestUnanchoredCompactionIndex(branch: readonly SessionEntry[]): number {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]!;
    if (entry.type === "custom" && entry.customType === PI_COMPACT_ENTRY_TYPE) {
      return -1;
    }
    if (entry.type === "compaction") {
      return index;
    }
  }
  return -1;
}

// Reserve an editable position without copying content, attachments or
// diagnostics. In particular, a deleted custom message is not a live arrival.
function omittedPosition(source: SessionEntry): PiAgentMessage | undefined {
  if (source.type === "custom_message") {
    return { role: "custom", customType: "spine.omitted", display: false, content: [], timestamp: 0 };
  }
  if (source.type !== "message") return;
  const message = source.message;
  switch (message.role) {
    case "user":
      return { role: "user", content: [], timestamp: message.timestamp };
    case "assistant":
      return { role: "assistant", content: [], api: message.api, timestamp: message.timestamp };
    case "toolResult": {
      const { toolCallId, toolName, isError, timestamp } = message;
      return { role: "toolResult", content: [], toolCallId, toolName, isError, timestamp };
    }
  }
}

function hostCompactionReplacements(
  session: ActivePiSession,
  before: SessionEntry[],
  sources: readonly PiReplaySource[],
  checkpoint: CompactionEntry,
): { messages: PiAgentMessage[]; entryIds: (string | null)[] } {
  const committed = buildSessionProjection([...before, checkpoint]).entries;
  const head = committed[0];
  const summary = head?.messages.find(m => m.role === "compactionSummary");
  if (!summary || head?.sourceEntry.id !== checkpoint.id) {
    throw new Error("Pi host compaction projection is not anchored on the persisted compaction entry");
  }
  const messages: PiAgentMessage[] = [summary as PiAgentMessage];
  const entryIds: (string | null)[] = [checkpoint.id];
  if (committed.length === 1) return { messages, entryIds };

  // Use Pi's actual retained range, not the cut proposed before the host ran.
  const kept = new Set(committed.slice(1).map(entry => entry.sourceEntry.id));
  const previous = buildSessionProjection(before).entries;
  const byEntry = branchMessages(previous);
  for (const { sourceEntry, messages } of previous) {
    if (messages.length || !kept.has(sourceEntry.id)) continue;
    const position = omittedPosition(sourceEntry);
    if (position) byEntry.set(sourceEntry.id, [position]);
  }
  for (const { pos, item, withoutReasoning } of placeMessages(session, previous, sources, byEntry)) {
    const at = previous[pos]!.sourceEntry.id;
    if (!kept.has(at) || item.message.role === "compactionSummary") continue;
    if ("entryId" in item) {
      // Carry the editable original, without the previous epoch's user labels.
      for (const message of byEntry.get(at)!) {
        // Unlike user anchors, the old reasoning stays invalid across epochs.
        messages.push(withoutReasoning && message.role === "assistant"
          ? { ...message, spineWithoutReasoning: true }
          : message);
        entryIds.push(item.entryId);
      }
    } else {
      // A synthetic message has a place in the branch but no editable Pi source.
      const retained = { at, coveredEntryIds: item.coveredEntryIds.filter(id => kept.has(id)) };
      messages.push(retainProjection(item.message, retained));
      entryIds.push(null);
    }
  }
  return { messages, entryIds };
}

function spineCompactionMismatch(
  expected: PendingSpineCompaction,
  event: SessionCompactEvent | undefined,
  branch: readonly SessionEntry[],
): string | null {
  if (!isRecord(event)) {
    return "Pi compaction event is missing Spine compaction confirmation";
  }
  if (event.fromExtension !== true) {
    return 'Pi compaction completed without Spine extension result; use compaction: "host" to let the host manage compaction';
  }
  const latestInBranch = findLatestUnanchoredCompactionIndex(branch);
  const persisted: unknown = latestInBranch >= 0 ? branch[latestInBranch] : event.compactionEntry;
  if (!isRecord(persisted) || typeof persisted.summary !== "string") {
    return "Pi compaction entry is missing expected Spine compaction payload";
  }
  if (persisted.fromHook === false) {
    return 'Pi compaction entry was not produced by Spine hook; use compaction: "host" to let the host manage compaction';
  }
  if (persisted.summary !== expected.summary) {
    return 'Pi compaction summary was overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  if (typeof persisted.tokensBefore === "number" && persisted.tokensBefore !== expected.tokensBefore) {
    return 'Pi compaction tokensBefore was overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  if (persisted.details !== undefined) {
    return 'Pi compaction details were overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  if (expected.firstKeptEntryId === undefined) {
    if (persisted.firstKeptEntryId !== undefined && persisted.firstKeptEntryId !== persisted.id) {
      return 'Pi compaction firstKeptEntryId was overwritten by another handler; use compaction: "host" to delegate compaction';
    }
  } else if (persisted.firstKeptEntryId !== expected.firstKeptEntryId) {
    return 'Pi compaction firstKeptEntryId was overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  return null;
}
