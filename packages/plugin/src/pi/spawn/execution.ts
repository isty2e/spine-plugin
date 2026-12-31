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
import { readChildHistory, readChildInputs, type AssignmentContext } from "./history.js";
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
  | { mode: "continue"; session: Session; assignment: AssignmentContext | undefined };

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
const preparationFailed = "Could not prepare the Pi Spawn child launch";

function diagnostic(error: unknown, fallback: string): string {
  try {
    const message = error instanceof Error ? error.message : error;
    return String(message ?? "").trim() || fallback;
  } catch {
    return fallback;
  }
}

function inspect(job: Job, target: ChildAttempt & { id?: string }, observation?: Observation) {
  const { scope, birth, compactionMode } = job;
  const activity = observation?.type === "dispatched"
    ? { from: observation.from, observedWork: job.observedWork } : undefined;
  return readChildHistory(target.path, compactionMode, { scope, birth, ...target }, activity);
}

/** Add process and dialog failures in display order after the SDK has validated the saved reply. */
function withDiagnostics(arrival: SpawnArrival, errors: { process?: string | undefined; dialog?: string }): SpawnArrival {
  if (!errors.process && !errors.dialog) return arrival;
  const causes = [errors.process, arrival.diagnostic, errors.dialog];
  return toArrival(arrival.producer, {
    outcome: arrival.outcome,
    memory: arrival.memory ?? null,
    executionRef: arrival.execution_ref ?? null,
    diagnostic: [...new Set(causes.filter(Boolean))].join("; "),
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
    const message = diagnostic(cause, "Could not inspect the Pi Spawn child session");
    const unreadable = toArrival(producer, { outcome: "errored", diagnostic: message });
    const failure = observation.type === "restored" ? undefined : observation.error;
    return { arrival: withDiagnostics(unreadable, { process: failure }) };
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

  // Work on another branch can wake the parent without producing a new reply on this one.
  const fresh = observation.type === "dispatched" &&
    history.replyPosition !== undefined && history.replyPosition >= observation.from;
  if (fresh && saved) return { session, arrival: withDiagnostics(saved, { process: observation.error }) };

  const pending = end.open ? `Pi Spawn child exited while ${end.open} of its own children had not arrived` : null;
  const detail = saved?.diagnostic ?? end.diagnostic ?? pending;
  const failure = observation.error || (saved ? "Pi Spawn child exited without a new final reply" : undefined);
  const arrival = toArrival(producer, {
    outcome: "errored", executionRef,
    diagnostic: detail || failure || "Pi Spawn child exited without a final reply",
  });
  return { session, arrival: detail ? withDiagnostics(arrival, { process: failure }) : arrival };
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
      const error = diagnostic(cause, "Could not create the Pi Spawn child session");
      return observe(job, { type: "creation", sessionIds, error });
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
      if (action.mode === "continue" && before && action.assignment !== before.assignment) {
        const notice = assignmentNotice(before.assignment) || "The original assignment is now available.";
        try {
          ctx.ui.notify(`Spine Spawn child ${birth.producer.join(".")}: ${notice}`, "warning");
        } catch {
          // An optional display can't veto the user's Continue.
        }
        signal.throwIfAborted();
      }
      const prompt = action.mode === "continue"
        ? buildChildContinuation(guidance, before?.assignment === "unreceived" ? assignment : undefined)
        : assignment + guidanceText(guidance);
      dispatch = { type: "dispatched", target: session, from: before?.recordCount ?? 0 };
      const result = await exec(prompt);
      if (result.code !== 0) dispatch.error = result.stderr.trim() || `Pi child exited with code ${result.code}`;
    }));
  } catch (cause) {
    const error = diagnostic(cause, dispatch ? "Pi Spawn child execution failed" : preparationFailed);
    if (!dispatch) return observe(job, { type: "preparation", target: session, error });
    dispatch.error = error;
  }
  // A rejected exec can still have left a complete result.
  return observe(job, dispatch!);
}

function assignmentNotice(assignment: AssignmentContext | undefined): string {
  switch (assignment) {
    case "unreceived": return "The child hasn't received the assignment. Continue will include it.";
    case "absent": return "The original assignment message is absent from Pi's current context.";
    case "edited": return "Pi shows an edited assignment.";
    case undefined: return "Could not check the current assignment.";
    case "present": return "";
  }
}

async function choose(job: Job, result: Result, live: LiveBirth | undefined) {
  const { arrival, session } = result;
  const { ctx, pi, birth, signal } = job;
  if (!ctx.hasUI || pi.getFlag(CHILD_FLAG) || typeof ctx.ui.select !== "function") return;
  const options = [];
  if (session) options.push("Continue");
  if (live) options.push("Retry");
  const label = `Spine Spawn child ${birth.producer.join(".")} (${birth.task.summary}) ${arrival.outcome}`;
  const choice = await ctx.ui.select(`${label}: ${arrival.diagnostic!.slice(0, 240)}`, [...options, "Abandon"], { signal });
  if (signal.aborted) return;

  let action: Execution;
  let title = `${choice} guidance (optional)`;
  if (choice === "Continue" && session) {
    // Other dialogs can take time. Check Pi's view now, without replaying the child's descendants.
    const assignment = await readChildInputs(session.path, { scope: job.scope, birth, ...session })
      .then(input => input.assignment, () => undefined);
    if (signal.aborted) return;
    action = { mode: "continue", session, assignment };
    const notice = assignmentNotice(assignment);
    if (notice) title += `. ${notice}`;
  } else if (choice === "Retry" && live) {
    action = { mode: "retry", live };
  } else {
    return;
  }
  const guidance = await ctx.ui.input(title, "Leave empty to continue without guidance", { signal });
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
        const message = diagnostic(cause, preparationFailed);
        result = { arrival: toArrival(birth.producer, { outcome: "errored", diagnostic: message }) };
      }
    } else {
      const latest = await latestChildSession(scope, birth, start.attempts, signal);
      signal.throwIfAborted();
      result = latest ? await observe(job, { type: "restored", target: latest })
        : { arrival: toArrival(birth.producer, { outcome: "aborted", diagnostic: interrupted }) };
    }
    for (;;) {
      const { arrival } = result;
      if (arrival.outcome === "completed" || job.childInvocation === null) return arrival;
      if (signal.aborted) return { ...arrival, outcome: "aborted" };
      const answer = this.#dialog.then(() => signal.aborted ? undefined : choose(job, result, live));
      this.#dialog = answer.then(() => undefined, () => undefined);
      let decision: Awaited<typeof answer>;
      try {
        decision = await answer;
      } catch (cause) {
        if (!signal.aborted) return withDiagnostics(arrival, { dialog: diagnostic(cause, "Pi Spawn recovery dialog failed") });
      }
      if (signal.aborted) return { ...arrival, outcome: "aborted" };
      if (!decision) return arrival;
      result = await execute(job, decision.action, decision.guidance);
    }
  }
}
