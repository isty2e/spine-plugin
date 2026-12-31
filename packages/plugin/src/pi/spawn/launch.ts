import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SpawnTask } from "@spinejit/spine-sdk";
import type { SpineToolName } from "@spinejit/spine-sdk/host";

import {
  canonicalizeExtensionPath,
  extractCliExtensionPaths,
  filterChildExtensionPaths,
  withPromptArgs,
  type PiInvocation,
} from "../invocation.js";
import { PI_SPINE_TOOL_NAMES } from "../lifecycle.js";
import type { PiCompactionOwnership } from "../protocol.js";

export const CHILD_FLAG = "spine-child";
export const CHILD_COMPACTION_FLAG = "spine-child-compaction";
export const PARENT_PID_FLAG = "spine-parent-pid";
const EXTENSION_MODULE_PATH = fileURLToPath(new URL("../extension.js", import.meta.url));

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

export type ChildLauncher = PiChildInvocationFactory | PiInvocation;

export interface ChildHost {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  compactionMode: PiCompactionOwnership;
  /** A disabled host can recover saved outcomes but cannot start a process. */
  childInvocation: ChildLauncher | null;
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

export async function withChildCommand<T>(
  { pi, ctx, compactionMode, childInvocation }: ChildHost,
  child: PiChildInvocationContext,
  signal: AbortSignal,
  run: (exec: (prompt: string) => ReturnType<ExtensionAPI["exec"]>) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  if (childInvocation === null) throw new Error("Spine Spawn is disabled");
  const activeExtensionPath = resolveActiveExtensionPath(pi);
  const defaultExtensionPath = activeExtensionPath ?? EXTENSION_MODULE_PATH;
  const invocation: PiChildInvocation = typeof childInvocation === "function"
    ? await childInvocation(child)
    : childInvocation;
  signal.throwIfAborted();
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
  return withPromptArgs(prompts, (promptArgs) => {
    signal.throwIfAborted();
    return run((prompt) => pi.exec(
      invocation.command,
      [
        ...invocationArgs,
        ...promptArgs,
        "--mode",
        "json",
        "-p",
        "--session",
        child.sessionPath,
        ...extraExtensionPaths.flatMap((path) => ["--extension", path]),
        `--${CHILD_FLAG}=true`,
        `--${PARENT_PID_FLAG}=${process.pid}`,
        ...childCompactionArgs,
        // The child runs with exactly the parent's active tools.
        ...(tools.length === 0 ? ["--no-tools"] : ["--tools", tools.join(",")]),
        ...childRuntimeFlags(ctx),
        prompt,
      ],
      { cwd: ctx.cwd, signal },
    ));
  });
}
