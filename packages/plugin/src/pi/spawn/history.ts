import { isDeepStrictEqual } from "node:util";

import {
  buildSessionProjection,
  sessionEntryToContextMessages,
  type ContextEditableContent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { SamplingArchiveRecord } from "@spinejit/spine-sdk";
import { spineArrivalText, unarrivedBirths, type SpawnChildTerminal } from "@spinejit/spine-sdk/host";

import { readChildSession, type ChildOwner } from "../child-session.js";
import { enteredArrivals, planPiBranch } from "../branch.js";
import { PI_ARCHIVE_ENTRY_TYPE, type PiCompactionOwnership } from "../protocol.js";
import { arrivalOf, isPiHostSystemMessage, sourceObservation, type PiAgentMessage } from "../messages.js";
import { decodeArchiveEntry, type PiReplaySource } from "../recovery.js";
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
  const answered = new Set<number>();
  let firstSpawn: number | undefined;
  let sampling: { start: number; boundary: number } | undefined;
  let replyInput: number | undefined;
  let replyPosition: number | undefined;
  let tail: PiAgentMessage | undefined;
  for (let i = inherited; i < branch.length; i++) {
    const entry = branch[i]!;
    if (entry.type === "custom" && entry.customType === PI_ARCHIVE_ENTRY_TYPE) {
      const { record } = decodeArchiveEntry(entry.data);
      const boundary = samplingBoundary(record);
      sampling = boundary === undefined ? undefined : { start: i, boundary };
      if (committedSpawn(record)) firstSpawn ??= i;
      continue;
    }
    for (const message of sessionEntryToContextMessages(entry)) {
      if (isPiHostSystemMessage(message) || message.role === "compactionSummary" || message.role === "branchSummary") continue;
      tail = message as PiAgentMessage;
      if (message.role === "assistant") {
        replyPosition = childPositions.get(entry.id) ?? undefined;
        replyInput = sampling?.boundary;
        if (firstSpawn !== undefined && sampling &&
            (message.stopReason === "stop" || message.stopReason === "toolUse" || message.stopReason === "length")) {
          answered.add(sampling.start);
        }
        sampling = undefined;
      }
    }
  }
  const terminal = lastResponse(tail);
  const results = firstSpawn !== undefined && terminal?.outcome === "completed"
    ? nestedResults(branch, firstSpawn, answered) : undefined;
  const plan = planPiBranch(id, branch, compactionMode, results?.checkpoint);
  let end: ChildEnd = firstSpawn === undefined
    ? { open: 0, terminal } : await checkDelivery(plan, terminal, replyInput);
  if (end.terminal?.outcome === "completed" && results && !results.complete()) {
    end = { open: 0, terminal: null, diagnostic: "A nested Spawn result was missing from every answered request" };
  }
  return { id, assignment, end, recordCount, replyPosition };
}

async function checkDelivery(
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
  const onTime = enteredArrivals(plan.sources.filter(source => source.boundary <= through));
  return pending.every(birth => onTime.has(birth.producer.join("."))) ? end : { open, terminal: null };
}

// Walk the branch once. A result belongs to a producer, but Pi edits apply
// to individual sources. A checkpoint replaces the sources, not the results.
function nestedResults(branch: readonly SessionEntry[], from: number, answered: ReadonlySet<number>) {
  type Result = { text: string; seen: boolean };
  const results = new Map<string, Result>();
  let editable = new Map<string, Result>();
  const visible = new Map<string | number, Result>();
  let cursor = from;

  // Draft filters and saved edits can keep the typed arrival but remove its text.
  // A source without a Pi entry ID is a fixed copy, keyed by its Spine boundary.
  function project(key: string | number, result: Result, content: ContextEditableContent | undefined) {
    if (result.seen) return;
    if (typeof key === "string") editable.set(key, result);
    const text = typeof content === "string"
      ? content : content?.map(part => part.type === "text" ? part.text : "").join("");
    if (text?.includes(result.text)) visible.set(key, result);
    else visible.delete(key);
  }

  function advance(to: number) {
    for (; cursor < to; cursor++) {
      const entry = branch[cursor]!;
      if (answered.has(cursor)) {
        for (const result of visible.values()) result.seen = true;
        visible.clear();
      } else if (entry.type === "context_edit") {
        const result = editable.get(entry.targetId);
        if (result) project(entry.targetId, result, entry.replacement?.content);
      } else if (entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "custom")) {
        const message = sessionEntryToContextMessages(entry)[0];
        if (message?.role !== "custom") continue;
        const arrival = arrivalOf(message);
        if (!arrival) continue;
        // Core admits only the first arrival per producer before compaction.
        const producer = arrival.producer.join(".");
        if (results.has(producer)) continue;
        const result = { text: spineArrivalText(arrival), seen: false };
        results.set(producer, result);
        project(entry.id, result, message.content);
      }
    }
  }

  return {
    checkpoint(at: number, sources: readonly PiReplaySource[]) {
      if (at < from) return;
      advance(at);
      const previous = editable;
      editable = new Map();
      visible.clear();
      for (const { message, entryId, boundary } of sources) {
        if (message.role !== "custom") continue;
        // Host compaction may retain an editable placeholder without arrival details.
        const arrival = arrivalOf(message);
        const result = arrival ? results.get(arrival.producer.join(".")) : entryId && previous.get(entryId);
        if (result) project(entryId ?? boundary, result, message.content);
      }
    },
    complete() {
      advance(branch.length);
      for (const result of results.values()) if (!result.seen) return false;
      return true;
    },
  };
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
