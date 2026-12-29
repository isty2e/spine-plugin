import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { SpawnArrival, SpineProjection } from "@spinejit/spine-sdk";
import { SpawnChildren, type FinishSamplingResult, type SpawnBirth } from "@spinejit/spine-sdk/host";

import { lowerBound, type LivePiBranch } from "../branch.js";
import { childPrefix, childSessionAttempts, type ChildPrefix, type ChildSessionScope } from "../child-session.js";
import { committedSpawn } from "./history.js";
import { arrivalMessage } from "../messages.js";
import type { PiCompactionOwnership } from "../protocol.js";
import { ChildRecovery, type AssignedBirth, type Start } from "./execution.js";
import type { ChildLauncher } from "./launch.js";

export function childScope(ctx: ExtensionContext): ChildSessionScope {
  const parentSessionFile = ctx.sessionManager.getSessionFile();
  return {
    parentSessionId: ctx.sessionManager.getSessionId(),
    ...(parentSessionFile === undefined ? {} : { parentSessionFile }),
  };
}

/** Peers are fixed by the committing sampling, not the set of producers still waiting to join. */
function assignments(branch: LivePiBranch, projection: SpineProjection, births: SpawnBirth[]): AssignedBirth[] {
  const { sources } = branch.read();
  const cohort = (start: number, id: number[]) => `${start}:${id.slice(0, -1).join(".")}`;
  const groups = new Map<string, SpawnBirth[]>();
  for (const birth of births) groups.set(cohort(birth.start, birth.producer), []);
  for (const node of projection.nodes) {
    if (node.kind !== "Spawn") continue;
    const group = groups.get(cohort(node.start, node.id));
    if (!group) continue;
    const slot = node.memory?.[0];
    if (!slot || !("Birth" in slot)) throw new Error(`Spine birth ${node.id.join(".")} has no birth record`);
    group.push({ producer: node.id, start: node.start, task: slot.Birth.task });
  }
  return births.map(birth => {
    const source = sources[lowerBound(sources, birth.start)];
    const origin = source?.boundary === birth.start ? source.entryId : null;
    if (!origin) throw new Error(`Pi Spawn birth ${birth.producer.join(".")} has no session entry at boundary ${birth.start}`);
    return { ...birth, origin, group: groups.get(cohort(birth.start, birth.producer))! };
  });
}

interface Parent {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  branch: LivePiBranch;
  projection: () => SpineProjection;
  compactionMode: PiCompactionOwnership;
  childInvocation: ChildLauncher;
  active: () => boolean;
  fault: (ctx: ExtensionContext, cause: unknown) => void;
}

/** One active Pi branch. Only unsampled handoffs live here; the parent branch owns receipts. */
export class PiSpawn {
  readonly #children: SpawnChildren;
  readonly #recovery = new ChildRecovery();
  readonly #pending = new Map<string, { arrival: SpawnArrival; wake: boolean }>();
  #unsubscribe: (() => void) | undefined;
  #inRun = false;

  constructor(private readonly parent: Parent) {
    this.#children = new SpawnChildren((arrival, wake) => this.#deliver(arrival, wake));
  }

  launch(ctx: ExtensionContext, commit: Extract<FinishSamplingResult, { type: "committed" }>, leaf: string | null): void {
    const { projection } = commit;
    const births = this.#track(projection);
    if (!births.length || !committedSpawn(commit.record)) return;
    let prefix: ChildPrefix | undefined;
    this.#start(ctx, assignments(this.parent.branch, projection, births), {
      type: "new",
      prefix: () => {
        prefix ??= childPrefix(leaf === null ? [] : ctx.sessionManager.getBranch(leaf));
        if (prefix.leaf !== leaf) throw new Error("Pi Spawn birth context is unavailable");
        return prefix;
      },
    });
  }

  async recover(): Promise<void> {
    const { ctx, branch } = this.parent;
    const projection = this.parent.projection();
    const births = this.#track(projection);
    if (!births.length) return;
    const jobs = assignments(branch, projection, births);
    const attempts = childSessionAttempts(childScope(ctx));
    this.#start(ctx, jobs, { type: "restore", attempts });
    // Register all births synchronously. Only discovery errors belong to session initialization.
    try {
      await attempts;
    } catch (cause) {
      if (!this.parent.active()) return;
      this.dispose();
      throw cause;
    }
  }

  #start(ctx: ExtensionContext, jobs: AssignedBirth[], start: Start): void {
    const { pi, childInvocation, compactionMode } = this.parent;
    const scope = childScope(ctx);
    for (const birth of jobs) {
      let wake = start.type === "new";
      this.#children.start(birth, signal => this.#recovery.run({
        pi, ctx, scope, birth, signal, compactionMode, childInvocation,
        observedWork: () => { wake = true; },
      }, start), () => wake);
    }
  }

  async waitForRecovery(): Promise<void> {
    while (this.parent.active() && this.#children.running) await this.#children.next();
  }

  startRun(): void {
    this.#inRun = true;
  }

  sampled(entered: ReadonlySet<string>): void {
    for (const key of this.#pending.keys()) {
      if (entered.has(key)) this.#pending.delete(key);
    }
  }

  /** Pi can replace or discard drafts. A proposal neither confirms delivery nor consumes a wake. */
  drafts(entries: SessionBoundaryDraft[]): { entries: SessionBoundaryDraft[] } | undefined {
    const drafts = this.#missing().map(({ arrival }) => {
      const { role, timestamp, ...message } = arrivalMessage(arrival);
      return { type: "custom_message" as const, ...message };
    });
    if (drafts.length) return { entries: [...entries, ...drafts] };
  }

  async settle(aborted: boolean, hasUI: boolean): Promise<void> {
    if (aborted) this.#children.stop();
    if (!this.parent.active()) return;
    // Print mode and nested children would exit after settlement.
    while (!hasUI && !aborted && this.#children.running && !this.#missing().some(result => result.wake)) {
      await this.#children.next();
      if (!this.parent.active()) return;
    }
    this.#inRun = false;
    this.#flush(aborted ? "stopped" : "idle");
    this.#track(this.parent.projection());
  }

  compactionFailed(): void {
    if (!this.#inRun && this.parent.ctx.isIdle()) this.#flush("idle");
  }

  dispose(): void {
    this.#unsubscribe?.();
    this.#children.dispose();
  }

  #track(projection: SpineProjection) {
    const { pi, branch, active, fault } = this.parent;
    const open = branch.undelivered(projection);
    this.#children.settle(open, false);
    // Pi builds a full preview whenever an agent_before_settle subscriber exists.
    if (!open.length && !this.#pending.size) {
      this.#unsubscribe?.();
      this.#unsubscribe = undefined;
    } else {
      this.#unsubscribe ??= pi.on("agent_before_settle", (_event, ctx) => {
        if (!active()) return;
        try {
          this.#flush("before_settle");
          if ([...this.#pending.values()].some(result => result.wake)) return { continue: true };
        } catch (cause) {
          fault(ctx, cause);
        }
      });
    }
    return open;
  }

  #deliver(arrival: SpawnArrival, wake: boolean): void {
    const { active, branch, projection, pi, ctx, fault } = this.parent;
    if (!active()) return;
    try {
      const key = arrival.producer.join(".");
      if (this.#inRun || (wake && !ctx.isIdle())) {
        this.#pending.set(key, { arrival, wake });
      } else if (branch.undelivered(projection()).some(birth => birth.producer.join(".") === key)) {
        pi.sendMessage(arrivalMessage(arrival), { triggerTurn: wake });
      }
    } catch (cause) {
      fault(ctx, cause);
    }
  }

  #missing() {
    if (!this.#pending.size) return [];
    const { branch, projection } = this.parent;
    const missing = new Set(branch.undelivered(projection()).map(birth => birth.producer.join(".")));
    return [...this.#pending].filter(([key]) => missing.has(key)).map(([, result]) => result);
  }

  #flush(phase: "before_settle" | "stopped" | "idle"): void {
    const remaining = this.#missing();
    if (phase !== "before_settle") this.#pending.clear();
    const wake = phase === "idle" && remaining.some(result => result.wake);
    for (const [index, { arrival }] of remaining.entries()) {
      this.parent.pi.sendMessage(arrivalMessage(arrival), { triggerTurn: wake && index === remaining.length - 1 });
    }
  }
}
