import { randomUUID } from "node:crypto";

import type { SpawnArrival } from "@spinejit/spine-sdk";
import { spineChildAssignmentText, toArrival, type SpawnBirth } from "@spinejit/spine-sdk/host";

import {
  childSessionPath,
  latestChildSession,
  withChildWriter,
  writeChildPrefixSession,
  type ChildAttempt,
  type ChildPrefix,
  type childSessionAttempts,
  type ChildSessionScope,
} from "../child-session.js";
import { readChildHistory } from "./history.js";
import { CHILD_FLAG, withChildCommand, type ChildHost } from "./launch.js";

export interface AssignedBirth extends SpawnBirth {
  origin: string;
  group: SpawnBirth[];
}

export type Start =
  | { type: "new"; prefix: () => ChildPrefix }
  | { type: "restore"; attempts: ReturnType<typeof childSessionAttempts> };

interface Session extends ChildAttempt {
  id: string;
}

interface LiveBirth {
  prefix: ChildPrefix;
  /** Indexed by attempt, even if creating the file or reading it back failed. */
  sessionIds: string[];
}

type Execution =
  | { mode: "initial" | "retry"; live: LiveBirth }
  | { mode: "continue"; session: Session };

interface Result {
  arrival: SpawnArrival;
  session?: Session;
}

interface Job extends ChildHost {
  scope: ChildSessionScope;
  birth: AssignedBirth;
  signal: AbortSignal;
  observedWork: () => void;
}

type Observation =
  | { type: "restored"; target: ChildAttempt }
  | { type: "creation"; error: string; sessionIds: readonly string[] }
  | { type: "preparation"; error: string; target: Session }
  | { type: "dispatched"; target: Session; from: number; error?: string };

const interrupted = "the parent session restarted before this child returned";
const diagnostic = (error: unknown) => error instanceof Error ? error.message : String(error);

function inspect(job: Job, target: ChildAttempt & { id?: string }, observation?: Observation) {
  const { scope, birth, compactionMode } = job;
  const activity = observation?.type === "dispatched"
    ? { from: observation.from, observedWork: job.observedWork } : undefined;
  return readChildHistory(target.path, compactionMode, { scope, birth, ...target }, activity);
}

/** Apply host diagnostics after the SDK checks the reply, so a size rejection can't erase them. */
function withDiagnostic(arrival: SpawnArrival, detail: string): SpawnArrival {
  return toArrival(arrival.producer, {
    outcome: arrival.outcome,
    memory: arrival.memory ?? null,
    executionRef: arrival.execution_ref ?? null,
    diagnostic: arrival.diagnostic ? `${arrival.diagnostic}; ${detail}` : detail,
  });
}

/** Whether a session can be continued depends on what's on disk, not whether dispatch succeeded. */
async function observe(job: Job, observation: Observation): Promise<Result> {
  const { producer } = job.birth;
  let target: ChildAttempt & { id?: string };
  let history: Awaited<ReturnType<typeof inspect>>;
  try {
    if (observation.type === "creation") {
      // A failed close can leave a valid file. A failed create can leave an earlier attempt current.
      const latest = await latestChildSession(job.scope, job.birth, undefined, job.signal);
      const id = latest && observation.sessionIds[latest.attempt];
      if (!latest || !id) return { arrival: toArrival(producer, { outcome: "errored", diagnostic: observation.error }) };
      target = { ...latest, id };
    } else {
      target = observation.target;
    }
    history = await inspect(job, target, observation);
  } catch (cause) {
    const error = diagnostic(cause);
    const prior = observation.type === "restored" ? undefined : observation.error;
    const detail = prior && prior !== error ? `${error}; ${prior}` : error;
    return { arrival: toArrival(producer, { outcome: "errored", diagnostic: detail }) };
  }
  const { id, end } = history;
  const session = { ...target, id };
  const executionRef = observation.type === "dispatched"
    ? `${producer.join(".")}:attempt-${target.attempt}:${id}` : null;
  const saved = end.terminal && toArrival(producer, { ...end.terminal, executionRef });
  if (observation.type === "restored") {
    const arrival = saved ?? toArrival(producer, { outcome: "aborted", diagnostic: end.diagnostic ?? interrupted });
    return { session, arrival };
  }
  if (observation.type === "creation" || observation.type === "preparation") {
    const previous = saved?.diagnostic ?? end.diagnostic;
    const detail = previous ? `${observation.error}; ${previous}` : observation.error;
    return { session, arrival: toArrival(producer, { outcome: "errored", diagnostic: detail }) };
  }
  const { error } = observation;
  if (saved) return { session, arrival: error ? withDiagnostic(saved, error) : saved };
  const pending = end.open ? `Pi Spawn child exited while ${end.open} of its own children had not arrived` : null;
  const detail = [end.diagnostic ?? pending, error].filter(Boolean).join("; ") || "Pi Spawn child exited without a final reply";
  return { session, arrival: toArrival(producer, { outcome: "errored", diagnostic: detail, executionRef }) };
}

/** The SDK renders labels. Make them distinct without changing the committed tasks. */
function assignmentFor(birth: AssignedBirth): string {
  const group = birth.group;
  const ambiguous = new Set(group.map(item => item.task.summary.trim())).size !== group.length;
  const display = ({ producer, task }: SpawnBirth) => ambiguous
    ? { ...task, summary: `${task.summary.trim()} (${producer.join(".")})` }
    : task;
  const peers = group.filter(peer => peer.producer.join(".") !== birth.producer.join("."));
  return spineChildAssignmentText(display(birth), peers.map(display));
}

function guidanceText(guidance?: string): string {
  return guidance ? `\n\nUser guidance:\n${guidance}` : "";
}

export function buildChildContinuation(guidance?: string, fallbackAssignment?: string): string {
  const fallback = fallbackAssignment === undefined
    ? ""
    : `\n\nThe original assignment was not present in the active session context. Use the following only to restore task context; inspect the existing state first and do not repeat work that is already complete.\n\nAssignment context:\n${fallbackAssignment}`;
  return `The previous execution attempt did not complete the assigned work. Continue the same active branch from the existing session history. Inspect the current state, finish the assignment, and end with a final reply that holds the complete terminal memory. Do not start a new branch or repeat work that is already complete.${fallback}${guidanceText(guidance)}`;
}

async function execute(job: Job, action: Execution, guidance?: string): Promise<Result> {
  const { scope, birth, ctx, signal } = job;
  const assignment = assignmentFor(birth);
  let session: Session;
  if (action.mode === "continue") {
    session = action.session;
  } else {
    const { prefix, sessionIds } = action.live;
    const attempt = sessionIds.length;
    const id = randomUUID();
    sessionIds.push(id);
    session = { attempt, path: childSessionPath(scope, birth, attempt), id };
    try {
      signal.throwIfAborted();
      await withChildWriter(scope, birth, attempt, () =>
        writeChildPrefixSession({ scope, birth, attempt, id, cwd: ctx.cwd, prefix }));
    } catch (cause) {
      return observe(job, { type: "creation", sessionIds, error: diagnostic(cause) });
    }
  }
  const { attempt } = session;
  let dispatch: Extract<Observation, { type: "dispatched" }> | undefined;
  try {
    await withChildCommand(job, {
      producer: birth.producer.join("."), attempt, mode: action.mode,
      sessionId: session.id, sessionPath: session.path, assignment, task: birth.task,
    }, signal, exec => withChildWriter(scope, birth, attempt, async () => {
      // Recheck after any dialog and asynchronous invocation factory, just before dispatch.
      const before = action.mode === "continue" || typeof job.childInvocation === "function"
        ? await inspect(job, session) : undefined;
      signal.throwIfAborted();
      const prompt = action.mode === "continue"
        ? buildChildContinuation(guidance, before?.assigned ? undefined : assignment)
        : assignment + guidanceText(guidance);
      dispatch = { type: "dispatched", target: session, from: before?.recordCount ?? 0 };
      const result = await exec(prompt);
      if (result.code !== 0) dispatch.error = result.stderr.trim() || `Pi child exited with code ${result.code}`;
    }));
  } catch (cause) {
    const error = diagnostic(cause);
    if (!dispatch) return observe(job, { type: "preparation", target: session, error });
    dispatch.error = error;
  }
  // A rejected exec can still have left a complete result.
  return observe(job, dispatch!);
}

async function choose(job: Job, arrival: SpawnArrival, session: Session | undefined, live: LiveBirth | undefined) {
  const { ctx, pi, birth, signal } = job;
  if (!ctx.hasUI || pi.getFlag(CHILD_FLAG) || typeof ctx.ui.select !== "function") return;
  const actions = new Map<string, Execution>();
  if (session) actions.set("Continue", { mode: "continue", session });
  if (live) actions.set("Retry", { mode: "retry", live });
  const label = `Spine Spawn child ${birth.producer.join(".")} (${birth.task.summary}) ${arrival.outcome}`;
  const choice = await ctx.ui.select(`${label}: ${arrival.diagnostic!.slice(0, 240)}`, [...actions.keys(), "Abandon"], { signal });
  const action = choice && actions.get(choice);
  if (!action || signal.aborted) return;
  const guidance = await ctx.ui.input(`${choice} guidance (optional)`, "Leave empty to continue without guidance", { signal });
  if (guidance === undefined || signal.aborted) return;
  return { action, guidance: guidance.trim() || undefined };
}

/** Pi 1.1 shares one editor slot. Serialize selection and guidance, never execution or delivery. */
export class ChildRecovery {
  #dialog = Promise.resolve();

  async run(job: Job, start: Start): Promise<SpawnArrival> {
    const { scope, birth, signal } = job;
    let live: LiveBirth | undefined;
    let result: Result;
    if (start.type === "new") {
      try {
        live = { prefix: start.prefix(), sessionIds: [] };
        result = await execute(job, { mode: "initial", live });
      } catch (cause) {
        result = { arrival: toArrival(birth.producer, { outcome: "errored", diagnostic: diagnostic(cause) }) };
      }
    } else {
      const latest = await latestChildSession(scope, birth, start.attempts, signal);
      signal.throwIfAborted();
      result = latest ? await observe(job, { type: "restored", target: latest })
        : { arrival: toArrival(birth.producer, { outcome: "aborted", diagnostic: interrupted }) };
    }
    for (;;) {
      const { arrival } = result;
      if (arrival.outcome === "completed") return arrival;
      if (signal.aborted) return { ...arrival, outcome: "aborted" };
      const answer = this.#dialog.then(() => signal.aborted ? undefined : choose(job, arrival, result.session, live));
      this.#dialog = answer.then(() => undefined, () => undefined);
      let decision: Awaited<typeof answer>;
      try {
        decision = await answer;
      } catch (cause) {
        if (!signal.aborted) return withDiagnostic(arrival, diagnostic(cause));
      }
      if (signal.aborted) return { ...arrival, outcome: "aborted" };
      if (!decision) return arrival;
      result = await execute(job, decision.action, decision.guidance);
    }
  }
}
