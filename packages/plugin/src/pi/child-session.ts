import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  sessionEntryToContextMessages,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

import { childState, unarrivedBirths, type ChildLogItem } from "@spinejit/spine-sdk/host";

import { enteredArrivals, planPiBranch } from "./branch.js";
import { PI_ARCHIVE_ENTRY_TYPE, type PiCompactionOwnership } from "./protocol.js";
import { isPiHostSystemMessage, sourceObservation, type PiAgentMessage } from "./messages.js";
import { decodeArchiveEntry } from "./recovery.js";
import { replayPiProjection } from "./runtime.js";

export interface ChildSessionScope {
  /** The parent Pi session id; birth ids are unique only within it. */
  parentSessionId: string;
  parentSessionFile?: string;
}

/**
 * A birth within its parent session. Birth ids repeat across Pi tree branches
 * of one session, so the birth is named by the Pi entry of the sampling that
 * bore it (`origin`) together with its id.
 */
export interface ChildBirthRef {
  origin: string;
  producer: readonly number[];
}

/** A child's session file for one attempt, named by its birth. */
export function childSessionPath(
  scope: ChildSessionScope,
  birth: ChildBirthRef,
  attempt = 0,
): string {
  const stem = childSessionStem(birth);
  return join(childSessionDir(scope), attempt === 0 ? `${stem}.jsonl` : `${stem}.attempt-${attempt}.jsonl`);
}

function childSessionStem(birth: ChildBirthRef): string {
  return `${safeSegment(birth.origin)}.${birth.producer.join(".")}`;
}

function childSessionDir(scope: ChildSessionScope): string {
  const root = scope.parentSessionFile === undefined
    ? join(tmpdir(), "pi-spine-spawn")
    : join(dirname(scope.parentSessionFile), "spine-spawn");
  return join(root, safeSegment(scope.parentSessionId));
}

interface ChildAttempt {
  path: string;
  attempt: number;
}

interface ChildWriter {
  owner?: ChildSessionScope;
  done: AbortSignal;
  saved?: ChildAttempt;
}

// Reload can replace the entire module while an aborted pi.exec is still
// writing. Share only in-flight writes across extension instances in this VM.
const writerKey = Symbol.for("@spinejit/pi-spinejit/child-writers/v1");
const writers = (globalThis as typeof globalThis & {
  [writerKey]?: Map<string, ChildWriter>;
})[writerKey] ??= new Map<string, ChildWriter>();

export async function withChildWriter<T>(
  scope: ChildSessionScope,
  birth: ChildBirthRef,
  attempt: number,
  write: () => Promise<T>,
): Promise<T> {
  const key = childSessionPath(scope, birth);
  if (writers.has(key)) throw new Error("Pi Spawn child session already has a writer");
  const done = new AbortController();
  const writer: ChildWriter = { owner: scope, done: done.signal };
  writers.set(key, writer);
  try {
    const result = await write();
    writer.saved = { path: childSessionPath(scope, birth, attempt), attempt };
    return result;
  } finally {
    writers.delete(key);
    done.abort();
  }
}

/** Drain the outgoing session's writers after cancellation, including those from a previous branch. */
export async function waitForChildWriters(scope: ChildSessionScope): Promise<void> {
  // The path serializes writes, but can abbreviate a long parent ID. Only
  // writers started before upgrading via /reload lack the full owner.
  const pending = [...writers].filter(([path, { owner }]) => owner === undefined
    ? dirname(path) === childSessionDir(scope)
    : owner.parentSessionId === scope.parentSessionId && owner.parentSessionFile === scope.parentSessionFile);
  await Promise.all(pending.map(([, writer]) => once(writer.done, "abort")));
}

/** Index one parent's attempts once for all outstanding births. */
export async function childSessionAttempts(scope: ChildSessionScope): Promise<Map<string, ChildAttempt>> {
  const dir = childSessionDir(scope);
  const attempts = new Map<string, ChildAttempt>();
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (cause) {
    // The directory is made with the first child session of this parent.
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return attempts;
    throw cause;
  }
  for (const name of names) {
    const match = /^(.+?)(?:\.attempt-(\d+))?\.jsonl$/.exec(name);
    if (!match) continue;
    const stem = match[1]!;
    const attempt = Number(match[2] ?? 0);
    if (attempt > (attempts.get(stem)?.attempt ?? -1)) {
      attempts.set(stem, { path: join(dir, name), attempt });
    }
  }
  return attempts;
}

/** A recovering birth waits for its previous writer without holding up navigation or reload. */
export async function latestChildSession(
  scope: ChildSessionScope,
  birth: ChildBirthRef,
  attempts = childSessionAttempts(scope),
  signal?: AbortSignal,
): Promise<ChildAttempt | null> {
  const writer = writers.get(childSessionPath(scope, birth));
  const latest = (await attempts).get(childSessionStem(birth));
  if (writer && !writer.done.aborted) await once(writer.done, "abort", { signal });
  // A new prefix may have been created after readdir took its snapshot.
  const saved = writer?.saved;
  return saved && (!latest || saved.attempt > latest.attempt) ? saved : latest ?? null;
}

/** Only a committed Spawn bears children. A failed request can explain an exit even before they return. */
export async function readChildState(
  path: string,
  compactionMode?: PiCompactionOwnership,
): Promise<ReturnType<typeof childState> & { diagnostic?: string }> {
  const session = SessionManager.open(path);
  const branch = session.getBranch();
  const { inheritedEntryCount } = session.getHeader() as unknown as { inheritedEntryCount: number };
  if (!Number.isSafeInteger(inheritedEntryCount) || inheritedEntryCount < 0 || inheritedEntryCount > branch.length) {
    throw new Error("Pi Spawn child session has an invalid inherited prefix");
  }
  let spawned = false;
  let sampling: number | undefined;
  let replyInput: number | undefined;
  let tail: PiAgentMessage | undefined;
  for (let i = inheritedEntryCount; i < branch.length; i++) {
    const entry = branch[i]!;
    if (entry.type === "custom" && entry.customType === PI_ARCHIVE_ENTRY_TYPE) {
      const { record } = decodeArchiveEntry(entry.data);
      if (record.type === "sampling_started") {
        sampling = record.record.pre_boundary.ordinal;
      } else {
        spawned ||= record.record.executions.some(execution => execution.operation.type === "spawn");
        sampling = undefined;
      }
      continue;
    }
    for (const message of sessionEntryToContextMessages(entry)) {
      if (isPiHostSystemMessage(message) || message.role === "compactionSummary" || message.role === "branchSummary") continue;
      tail = message as PiAgentMessage;
      if (message.role === "assistant") {
        replyInput = sampling;
        sampling = undefined;
      }
    }
  }
  const last = childLogItem(tail);
  const end = childState([last]);
  if (!spawned) return end;

  // Replay the full prefix to let Core assign identities and distinguish inherited births.
  const plan = planPiBranch(session.getSessionId(), branch, compactionMode);
  const pending = unarrivedBirths(await replayPiProjection(plan));
  if (pending.length === 0) return end;

  // A reply may already be on disk before its commit. A later arrival can
  // discharge a delivery obligation, but cannot have informed that reply.
  const entered = enteredArrivals(plan.sources);
  const open = pending.filter(birth => !entered.has(birth.producer.join("."))).length;
  if (open > 0) return { open, terminal: null, ...(last.type === "error" ? { diagnostic: last.message } : {}) };
  if (last.type !== "reply") return end;
  const through = replyInput ?? -1;
  const seen = enteredArrivals(plan.sources.filter(source => source.boundary <= through));
  return pending.every(birth => seen.has(birth.producer.join("."))) ? end : { open, terminal: null };
}

function childLogItem(message: PiAgentMessage | undefined): ChildLogItem {
  if (message?.role !== "assistant") return { type: "other" };
  if (message.stopReason === "error") {
    const error = typeof message.errorMessage === "string" ? message.errorMessage : "the model request ended with stopReason error";
    return { type: "error", message: error };
  }
  const { character } = sourceObservation(message, 0);
  if (character.type === "message" && character.role === "reply") return { type: "reply", text: character.content };
  return { type: "other" };
}

export async function writeChildPrefixSession(options: {
  cwd: string;
  destPath: string;
  entries: readonly unknown[];
  birth: readonly number[];
  parentSession?: string;
}): Promise<string> {
  await mkdir(dirname(options.destPath), { recursive: true });
  const id = randomUUID();
  const header: Record<string, unknown> = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id,
    timestamp: new Date().toISOString(),
    cwd: options.cwd,
    // Where the child's own entries begin: readChildState reads past it.
    inheritedEntryCount: options.entries.length,
    // The Spawn birth this child runs: it starts in the node its parent spawned it in.
    birth: options.birth,
  };
  if (options.parentSession !== undefined) {
    header.parentSession = options.parentSession;
  }
  const lines = [JSON.stringify(header)];
  for (const entry of options.entries) {
    lines.push(JSON.stringify(entry));
  }
  await writeFile(options.destPath, `${lines.join("\n")}\n`);
  return id;
}

export async function readChildSessionIdentity(destPath: string): Promise<string> {
  const firstLine = (await readFile(destPath, "utf8")).split("\n", 1)[0]?.trim();
  if (firstLine === undefined || firstLine.length === 0) {
    throw new Error(`Pi Spawn child session is empty: ${destPath}`);
  }
  let header: unknown;
  try {
    header = JSON.parse(firstLine);
  } catch (cause) {
    throw new Error(`Pi Spawn child session header is invalid: ${destPath}`, { cause });
  }
  const record = header !== null && typeof header === "object"
    ? header as Record<string, unknown>
    : null;
  if (
    record === null ||
    record.type !== "session" ||
    typeof record.id !== "string" ||
    record.id.trim().length === 0
  ) {
    throw new Error(`Pi Spawn child session header is missing identity: ${destPath}`);
  }
  return record.id;
}

export async function inspectChildSession(options: {
  cwd: string;
  destPath: string;
  expectedId: string;
  assignment: string;
  compactionMode?: PiCompactionOwnership;
}): Promise<{ id: string; assignmentPresent: boolean }> {
  const id = await readChildSessionIdentity(options.destPath);
  if (id !== options.expectedId) {
    throw new Error(`Pi Spawn child session identity changed: ${options.destPath}`);
  }
  const session = SessionManager.open(options.destPath, undefined, options.cwd);
  const header = session.getHeader();
  if (header === null || header.id !== options.expectedId) {
    throw new Error(`Pi Spawn child session header is inconsistent: ${options.destPath}`);
  }
  const branch = session.getBranch();
  try {
    planPiBranch(session.getSessionId(), branch, options.compactionMode);
  } catch (cause) {
    throw new Error(
      `Pi Spawn child session cannot continue after Spine recovery validation: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { cause },
    );
  }
  const assignmentPresent = branch.some((entry) =>
    sessionEntryContainsText(entry, options.assignment),
  );
  return { id, assignmentPresent };
}

export function buildChildContinuation(guidance?: string, fallbackAssignment?: string): string {
  const fallback = fallbackAssignment === undefined
    ? ""
    : `\n\nThe original assignment was not present in the active session context. Use the following only to restore task context; inspect the existing state first and do not repeat work that is already complete.\n\nAssignment context:\n${fallbackAssignment}`;
  const note = guidance === undefined ? "" : `\n\nUser guidance:\n${guidance}`;
  return `The previous execution attempt did not complete the assigned work. Continue the same active branch from the existing session history. Inspect the current state, finish the assignment, and end with a final reply that holds the complete terminal memory. Do not start a new branch or repeat work that is already complete.${fallback}${note}`;
}

function sessionEntryContainsText(entry: SessionEntry, text: string): boolean {
  if (entry.type !== "message" || entry.message.role !== "user") return false;
  const content = entry.message.content;
  if (typeof content === "string") return content.includes(text);
  if (!Array.isArray(content)) return false;
  return content.some((item) =>
    typeof item === "object" && item !== null &&
    "type" in item && item.type === "text" &&
    "text" in item && typeof item.text === "string" && item.text.includes(text),
  );
}

function safeSegment(value: string): string {
  const trimmed = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "");
  return (trimmed.length === 0 ? "call" : trimmed).slice(0, 64);
}
