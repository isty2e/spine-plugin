import { isDeepStrictEqual } from "node:util";

import { buildSessionProjection, sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SamplingArchiveRecord } from "@spinejit/spine-sdk";
import { unarrivedBirths, type SpawnChildTerminal } from "@spinejit/spine-sdk/host";

import { readChildSession, type ChildOwner } from "../child-session.js";
import { enteredArrivals, planPiBranch } from "../branch.js";
import { PI_ARCHIVE_ENTRY_TYPE, type PiCompactionOwnership } from "../protocol.js";
import { isPiHostSystemMessage, sourceObservation, type PiAgentMessage } from "../messages.js";
import { decodeArchiveEntry } from "../recovery.js";
import { replayPiProjection } from "../runtime.js";

export function committedSpawn(record: SamplingArchiveRecord): boolean {
  return record.type === "sampling_commit" && record.record.executions.some(execution => execution.operation.type === "spawn");
}

function samplingBoundary(record: SamplingArchiveRecord): number | undefined {
  if (record.type !== "sampling_started") return;
  const ordinal = record.record.pre_boundary?.ordinal;
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) throw new Error("Invalid Pi Spawn sampling boundary");
  return ordinal;
}

interface ChildEnd {
  open: number;
  terminal: SpawnChildTerminal | null;
  diagnostic?: string;
}

export type AssignmentContext = "unreceived" | "present" | "edited" | "absent";

function assignmentContext(branch: SessionEntry[], id: string | undefined): AssignmentContext {
  if (id === undefined) return "unreceived";
  const at = branch.findIndex(entry => entry.id === id);
  if (at < 0) return "absent";
  // No checkpoint or edit before this message can affect it.
  if (!branch.some((e, i) => i > at && (e.type === "compaction" || (e.type === "context_edit" && e.targetId === id)))) {
    return "present";
  }
  const projected = buildSessionProjection(branch).entries.find(e => e.sourceEntry.id === id);
  if (!projected?.messages.length) return "absent";
  return isDeepStrictEqual(projected.messages, sessionEntryToContextMessages(projected.sourceEntry)) ? "present" : "edited";
}

interface Activity {
  from: number;
  observedWork: () => void;
}

/** Pi's assignment is the first user input after the inherited prefix. Edits don't undo receipt. */
export async function readChildInputs(
  path: string,
  expected?: ChildOwner & { id?: string },
  activity?: Activity,
) {
  let assignmentId: string | undefined;
  const session = await readChildSession(path, expected, (entry, position) => {
    // Receipt and execution survive changing the active branch. A result belongs only to that branch.
    if (entry.type === "message" && entry.message.role === "user") assignmentId ??= entry.id;
    if (!activity || position < activity.from) return;
    if ((entry.type === "message" && entry.message.role === "assistant") ||
        (entry.type === "custom" && entry.customType === PI_ARCHIVE_ENTRY_TYPE &&
          samplingBoundary(decodeArchiveEntry(entry.data).record) !== undefined)) {
      activity.observedWork();
    }
  });
  return { ...session, assignment: assignmentContext(session.branch, assignmentId) };
}

export async function readChildHistory(
  path: string,
  compactionMode?: PiCompactionOwnership,
  expected?: ChildOwner & { id?: string },
  activity?: Activity,
) {
  const { id, branch, inherited, recordCount, childPositions, assignment } = await readChildInputs(path, expected, activity);
  const plan = planPiBranch(id, branch, compactionMode);
  let spawned = false;
  let sampling: number | undefined;
  let replyInput: number | undefined;
  let replyPosition: number | undefined;
  let tail: PiAgentMessage | undefined;
  for (let i = inherited; i < branch.length; i++) {
    const entry = branch[i]!;
    if (entry.type === "custom" && entry.customType === PI_ARCHIVE_ENTRY_TYPE) {
      const { record } = decodeArchiveEntry(entry.data);
      sampling = samplingBoundary(record);
      spawned ||= committedSpawn(record);
      continue;
    }
    for (const message of sessionEntryToContextMessages(entry)) {
      if (isPiHostSystemMessage(message) || message.role === "compactionSummary" || message.role === "branchSummary") continue;
      tail = message as PiAgentMessage;
      if (message.role === "assistant") {
        replyPosition = childPositions.get(entry.id) ?? undefined;
        replyInput = sampling;
        sampling = undefined;
      }
    }
  }
  const terminal = lastResponse(tail);
  const end: ChildEnd = spawned ? await checkDescendants(plan, terminal, replyInput) : { open: 0, terminal };
  return { id, assignment, end, recordCount, replyPosition };
}

async function checkDescendants(
  plan: ReturnType<typeof planPiBranch>,
  terminal: SpawnChildTerminal | null,
  replyInput: number | undefined,
): Promise<ChildEnd> {
  const end = { open: 0, terminal };
  const pending = unarrivedBirths(await replayPiProjection(plan));
  if (pending.length === 0) return end;

  // A reply may already be on disk before its commit. A later arrival can
  // discharge a delivery obligation, but cannot have informed that reply.
  const entered = enteredArrivals(plan.sources);
  const open = pending.filter(birth => !entered.has(birth.producer.join("."))).length;
  if (open > 0) return { open, terminal: null, ...(terminal?.diagnostic ? { diagnostic: terminal.diagnostic } : {}) };
  if (terminal?.outcome !== "completed") return end;
  const through = replyInput ?? -1;
  const seen = enteredArrivals(plan.sources.filter(source => source.boundary <= through));
  return pending.every(birth => seen.has(birth.producer.join("."))) ? end : { open, terminal: null };
}

function lastResponse(message: PiAgentMessage | undefined): SpawnChildTerminal | null {
  if (message?.role !== "assistant") return null;
  if (message.stopReason === "error") {
    const diagnostic = typeof message.errorMessage === "string" ? message.errorMessage : "the model request ended with stopReason error";
    return { outcome: "errored", diagnostic };
  }
  const { character } = sourceObservation(message, 0);
  return character.type === "message" && character.role === "reply" ? { outcome: "completed", memory: character.content } : null;
}
