import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  type FileEntry,
  type SessionEntry,
  type SessionHeader,
} from "@earendil-works/pi-coding-agent";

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

export interface ChildOwner {
  scope: ChildSessionScope;
  birth: ChildBirthRef;
  attempt: number;
}

function digest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function childSessionDir(scope: ChildSessionScope, legacy = false): string {
  const root = scope.parentSessionFile === undefined
    ? join(tmpdir(), "pi-spine-spawn")
    : join(dirname(scope.parentSessionFile), "spine-spawn");
  return join(root, legacy ? safeSegment(scope.parentSessionId)
    : `v2-${digest([scope.parentSessionId, scope.parentSessionFile])}`);
}

function stem(birth: ChildBirthRef, legacy = false): string {
  return legacy ? `${safeSegment(birth.origin)}.${birth.producer.join(".")}` : digest([birth.origin, birth.producer]);
}

const LEGACY_LIMIT = 64;
function safeSegment(value: string): string {
  const trimmed = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "");
  return (trimmed.length === 0 ? "call" : trimmed).slice(0, LEGACY_LIMIT);
}

function attemptPath(scope: ChildSessionScope, birth: ChildBirthRef, attempt: number, legacy: boolean): string {
  const suffix = attempt === 0 ? "" : `.attempt-${attempt}`;
  return join(childSessionDir(scope, legacy), `${stem(birth, legacy)}${suffix}.jsonl`);
}

export function childSessionPath(scope: ChildSessionScope, birth: ChildBirthRef, attempt = 0): string {
  return attemptPath(scope, birth, attempt, false);
}

export interface ChildAttempt {
  path: string;
  attempt: number;
}

interface ChildWriter {
  owner?: ChildSessionScope;
  done: AbortSignal;
  target?: ChildAttempt;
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
  const target = { path: childSessionPath(scope, birth, attempt), attempt };
  writers.set(key, { owner: scope, done: done.signal, target });
  try {
    return await write();
  } finally {
    writers.delete(key);
    done.abort();
  }
}

/** Drain this parent's writers, including an older extension's writes across reload. */
export async function waitForChildWriters(scope: ChildSessionScope): Promise<void> {
  const pending = [...writers].filter(([path, { owner }]) => owner === undefined
    ? dirname(path) === childSessionDir(scope, true)
    : owner.parentSessionId === scope.parentSessionId && owner.parentSessionFile === scope.parentSessionFile);
  await Promise.all(pending.map(([, writer]) => once(writer.done, "abort")));
}

async function scan(dir: string) {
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

/** Share discovery across births, but never wait on unrelated writers. */
export async function childSessionAttempts(scope: ChildSessionScope) {
  const [current, legacy] = await Promise.all([scan(childSessionDir(scope)), scan(childSessionDir(scope, true))]);
  return { current, legacy };
}

export async function latestChildSession(
  scope: ChildSessionScope,
  birth: ChildBirthRef,
  attempts = childSessionAttempts(scope),
  signal?: AbortSignal,
): Promise<ChildAttempt | null> {
  const oldDir = childSessionDir(scope, true);
  const writer = writers.get(childSessionPath(scope, birth)) ?? writers.get(attemptPath(scope, birth, 0, true));
  const { current, legacy } = await attempts;
  const latest = current.get(stem(birth));
  if (writer) {
    if (!writer.done.aborted) await once(writer.done, "abort", { signal });
    // A write can fail after creating the retry file. Check disk, not its return value.
    if (!writer.target) return latest ?? (await scan(oldDir)).get(stem(birth, true)) ?? null;
    if (!latest || latest.attempt < writer.target.attempt) {
      try {
        await stat(writer.target.path);
        return writer.target;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      }
    }
  }
  return latest ?? legacy.get(stem(birth, true)) ?? null;
}

interface ChildHeader extends SessionHeader {
  inheritedEntryCount: number;
  birth: readonly number[];
  spawn?: { parentId: string; origin: string; attempt: number; inheritedLeaf: string | null };
}

/** Snapshot the sampling prefix once. All siblings and retries inherit exactly these bytes. */
export function childPrefix(entries: readonly SessionEntry[]) {
  return {
    leaf: entries.at(-1)?.id ?? null,
    count: entries.length,
    body: entries.map(entry => JSON.stringify(entry) + "\n").join(""),
  };
}

export type ChildPrefix = ReturnType<typeof childPrefix>;

export async function writeChildPrefixSession(options: ChildOwner & {
  id?: string;
  cwd: string;
  prefix: ChildPrefix;
}): Promise<string> {
  const { scope, birth, attempt, prefix } = options;
  const path = childSessionPath(scope, birth, attempt);
  await mkdir(dirname(path), { recursive: true });
  const header: ChildHeader = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: options.id ?? randomUUID(),
    timestamp: new Date().toISOString(),
    cwd: options.cwd,
    ...(scope.parentSessionFile === undefined ? {} : { parentSession: scope.parentSessionFile }),
    inheritedEntryCount: prefix.count,
    birth: birth.producer,
    spawn: { parentId: scope.parentSessionId, origin: birth.origin, attempt, inheritedLeaf: prefix.leaf },
  };
  await writeFile(path, JSON.stringify(header) + "\n" + prefix.body, { flag: "wx" });
  return header.id;
}

function verifyOwner(path: string, header: ChildHeader, { scope, birth, attempt }: ChildOwner): void {
  const saved = header.spawn;
  const current = path === childSessionPath(scope, birth, attempt);
  const matches = current
    ? saved?.parentId === scope.parentSessionId && saved.origin === birth.origin && saved.attempt === attempt
    : saved === undefined && path === attemptPath(scope, birth, attempt, true) &&
      [scope.parentSessionId, birth.origin].every(id => id.length < LEGACY_LIMIT && safeSegment(id) === id);
  if (!matches || header.parentSession !== scope.parentSessionFile ||
      JSON.stringify(header.birth) !== JSON.stringify(birth.producer)) {
    throw new Error("Pi Spawn session does not belong to this birth");
  }
}

/** Visit attributable entries as Pi appended them. A later broken line invalidates the end,
 * but doesn't undo work already recorded in this execution. Never open the file for writing. */
export async function readChildSession(
  path: string,
  expected: (ChildOwner & { id?: string }) | undefined,
  onChildEntry: (entry: SessionEntry, position: number) => void,
) {
  const lines = (await readFile(path, "utf8")).split("\n").filter(line => line.trim());
  const header = lines[0] ? JSON.parse(lines[0]) as ChildHeader : undefined;
  if (header?.type !== "session" || typeof header.id !== "string" || !header.id.trim()) {
    throw new Error("Pi Spawn child session is missing its identity");
  }
  if (expected?.id !== undefined && header.id !== expected.id) throw new Error("Pi Spawn child session identity changed");
  if (expected) verifyOwner(path, header, expected);
  const inherited = header.inheritedEntryCount;
  if (!Number.isSafeInteger(inherited) || inherited < 0 || inherited >= lines.length) {
    throw new Error("Pi Spawn child session has an invalid inherited prefix");
  }

  const records: FileEntry[] = [header];
  // Null marks entries outside the child's own history, including the inherited prefix.
  const childPositions = new Map<string, number | null>();
  function readEntry(i: number) {
    const entry = JSON.parse(lines[i]!) as FileEntry;
    if (entry.type === "session" || typeof entry.type !== "string" || typeof entry.id !== "string" ||
        !entry.id || childPositions.has(entry.id) || (entry.parentId !== null && !childPositions.has(entry.parentId))) {
      throw new Error("Invalid Pi Spawn child session ancestry");
    }
    records.push(entry);
    return entry;
  }

  let leaf: string | null = null;
  for (let i = 1; i <= inherited; i++) {
    const entry = readEntry(i);
    if (entry.parentId !== leaf) throw new Error("Pi Spawn inherited prefix is not a chain");
    leaf = entry.id;
    childPositions.set(entry.id, null);
  }
  if (header.spawn && header.spawn.inheritedLeaf !== leaf) throw new Error("Pi Spawn inherited prefix changed");

  for (let i = inherited + 1; i < lines.length; i++) {
    const entry = readEntry(i);
    const ours = entry.parentId === leaf || (entry.parentId !== null && childPositions.get(entry.parentId) != null);
    childPositions.set(entry.id, ours ? i : null);
    if (ours) onChildEntry(entry, i);
  }
  if (records.length > inherited + 1 && childPositions.get(records.at(-1)!.id) == null) {
    throw new Error("Pi Spawn child left its inherited prefix");
  }
  const branch = SessionManager.inMemory(header.cwd, undefined, records).getBranch();
  return { id: header.id, inherited, branch, recordCount: records.length, childPositions };
}
