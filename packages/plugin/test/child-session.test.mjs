import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readChildHistory } from "../dist/pi/spawn/history.js";
import { buildChildContinuation } from "../dist/pi/spawn/execution.js";
import {
  childPrefix,
  childSessionPath,
  latestChildSession,
  waitForChildWriters,
  withChildWriter,
  writeChildPrefixSession,
} from "../dist/pi/child-session.js";
import { spawnAcceptedDetails } from "../dist/pi/spawn-view.js";

async function owner() {
  const root = await mkdtemp(join(tmpdir(), "pi-spine-child-"));
  return {
    scope: { parentSessionId: "parent", parentSessionFile: join(root, "parent.jsonl") },
    birth: { origin: "entry", producer: [1, 1] }, attempt: 0,
  };
}

const readChildState = async (path, mode) => (await readChildHistory(path, mode)).end;

test("written prefix session is a Pi-openable fork of the parent branch", async () => {
  const child = await owner();
  const dest = childSessionPath(child.scope, child.birth);
  const entries = [
    {
      type: "message",
      id: "aaaaaaaa",
      parentId: null,
      timestamp: "2026-09-17T12:00:00.000Z",
      message: { role: "user", content: "parent prefix TOKEN", timestamp: 1 },
    },
  ];
  const id = await writeChildPrefixSession({ ...child, cwd: "/tmp/project", prefix: childPrefix(entries) });
  const saved = await readChildHistory(dest, "spine", child);
  assert.equal(saved.id, id);
  const session = SessionManager.open(dest, undefined, "/tmp/project");
  assert.equal(session.getHeader().parentSession, child.scope.parentSessionFile);
  const branch = session.getBranch();
  assert.equal(branch.length, 1);
  assert.equal(branch[0].type, "message");
  assert.equal(branch[0].message.content, "parent prefix TOKEN");
});

test("a child path distinguishes full parent, file, origin, producer and attempt identities", () => {
  const prefix = "p".repeat(64);
  const scope = { parentSessionId: prefix + "1", parentSessionFile: "/tmp/sessions/a.jsonl" };
  const birth = { origin: "a/b", producer: [1, 2] };
  const path = childSessionPath(scope, birth);
  assert.ok(path.startsWith("/tmp/sessions/spine-spawn/"));
  assert.notEqual(path, childSessionPath({ ...scope, parentSessionId: prefix + "2" }, birth));
  assert.notEqual(path, childSessionPath({ ...scope, parentSessionFile: "/tmp/sessions/b.jsonl" }, birth));
  assert.notEqual(path, childSessionPath(scope, { ...birth, origin: "a_b" }));
  assert.notEqual(path, childSessionPath(scope, { ...birth, producer: [1, 3] }));
  assert.notEqual(path, childSessionPath(scope, birth, 1));
});

test("a child's latest session is its newest attempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-spine-latest-"));
  const scope = { parentSessionId: "parent", parentSessionFile: join(root, "parent.jsonl") };
  const birth = { origin: "e7", producer: [0, 1] };
  assert.equal(await latestChildSession(scope, birth), null);
  const first = childSessionPath(scope, birth);
  await writeChildPrefixSession({ cwd: root, scope, birth, attempt: 0, prefix: childPrefix([]) });
  assert.deepEqual(await latestChildSession(scope, birth), { path: first, attempt: 0 });
  const retry = childSessionPath(scope, birth, 1);
  await writeChildPrefixSession({ cwd: root, scope, birth, attempt: 1, prefix: childPrefix([]) });
  assert.deepEqual(await latestChildSession(scope, birth), { path: retry, attempt: 1 });
  // A sibling whose id extends this one, or the same id born on another branch, is a different child.
  assert.equal(await latestChildSession(scope, { origin: "e7", producer: [0] }), null);
  assert.equal(await latestChildSession(scope, { origin: "e8", producer: [0, 1] }), null);
});

test("recovery checks the previous layout against the parent file and producer", async () => {
  const { scope, birth } = await owner();
  const dir = join(dirname(scope.parentSessionFile), "spine-spawn", scope.parentSessionId);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "entry.1.1.attempt-2.jsonl");
  const header = {
    type: "session", id: "legacy", version: 3, cwd: "/tmp", timestamp: "2026-11-04T12:00:00.000Z",
    parentSession: scope.parentSessionFile, birth: birth.producer, inheritedEntryCount: 0,
  };
  await appendFile(path, JSON.stringify(header) + "\n");
  SessionManager.open(path).appendMessage(reply("legacy result"));
  const latest = await latestChildSession(scope, birth);
  assert.deepEqual(latest, { path, attempt: 2 });
  const expected = { scope, birth, attempt: latest.attempt };
  const saved = await readChildHistory(path, "spine", expected);
  assert.equal(saved.end.terminal.memory, "legacy result");
  const other = { ...scope, parentSessionFile: join(dirname(scope.parentSessionFile), "other.jsonl") };
  await assert.rejects(readChildHistory(path, "spine", { ...expected, scope: other }), /belong/);
  await assert.rejects(readChildHistory(path, "spine", { ...expected, birth: { ...birth, producer: [1, 2] } }), /belong/);
  const longId = "A".repeat(64);
  const otherDir = join(dirname(dir), longId);
  await mkdir(otherDir);
  const ambiguous = join(otherDir, "entry.1.1.attempt-2.jsonl");
  await appendFile(ambiguous, await readFile(path));
  const truncated = { ...scope, parentSessionId: longId };
  await assert.rejects(readChildHistory(ambiguous, "spine", { ...expected, scope: truncated }), /belong/);
});

test("shutdown does not wait for another parent with the same long session ID prefix", async () => {
  const prefix = "p".repeat(64);
  const gate = Promise.withResolvers();
  const birth = { origin: "entry", producer: [1, 1] };
  const writing = withChildWriter({ parentSessionId: prefix + "A" }, birth, 0, () => gate.promise);
  let exited = false;
  const closing = waitForChildWriters({ parentSessionId: prefix + "B" }).then(() => { exited = true; });
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  assert.equal(exited, true);
  await Promise.all([closing, writing]);
});

for (const fails of [false, true]) test(`reload sees a new retry even if its writer ${fails ? "fails" : "returns"} after saving`, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-spine-retry-"));
  const scope = { parentSessionId: "parent", parentSessionFile: join(root, "parent.jsonl") };
  const birth = { origin: "entry", producer: [1, 2] };
  const retry = childSessionPath(scope, birth, 1);
  await writeChildPrefixSession({ cwd: root, scope, birth, attempt: 0, prefix: childPrefix([]) });
  const reloaded = await import("../dist/pi/child-session.js?reload");
  const gate = Promise.withResolvers();
  const writing = withChildWriter(scope, birth, 1, async () => {
    await gate.promise;
    await writeChildPrefixSession({ cwd: root, scope, birth, attempt: 1, prefix: childPrefix([]) });
    if (fails) throw new Error("interrupted");
  });
  const attempts = reloaded.childSessionAttempts(scope);
  const latest = reloaded.latestChildSession(scope, birth, attempts);
  await attempts;
  gate.resolve();
  if (fails) await assert.rejects(writing, /interrupted/);
  else await writing;
  assert.deepEqual(await latest, { path: retry, attempt: 1 });
});

const message = (id, value) => ({ type: "message", id, timestamp: "2026-11-04T12:00:00.000Z", message: value });
const user = (content) => ({ role: "user", content, timestamp: 1 });
const reply = (text) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2 });
const spawnCall = (id) => ({ role: "assistant", content: [{ type: "toolCall", id, name: "spine_spawn", arguments: {} }], stopReason: "toolUse", timestamp: 2 });
const spawnResult = (id, tasks) => ({
  role: "toolResult", toolCallId: id, toolName: "spine_spawn", content: [{ type: "text", text: "accepted" }],
  details: spawnAcceptedDetails(tasks), isError: false, timestamp: 3,
});
/** A child session as Pi writes it: one chain of entries, the prefix first. */
async function childFile(prefix, own) {
  const chain = (entries, parentId) => entries.map((entry, index) => ({ ...entry, parentId: index === 0 ? parentId : entries[index - 1].id }));
  const child = await owner();
  const path = childSessionPath(child.scope, child.birth);
  const written = chain(prefix, null);
  await writeChildPrefixSession({ ...child, cwd: "/tmp/project", prefix: childPrefix(written) });
  await appendFile(path, chain(own, written.at(-1)?.id ?? null).map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return path;
}
test("a longer branch off the middle of the inherited prefix cannot supply a child's reply", async () => {
  const path = await childFile([message("p1", user("parent")), message("p2", reply("parent"))], []);
  const session = SessionManager.open(path);
  session.branch("p1");
  session.appendMessage(user("not the assignment"));
  session.appendMessage(reply("wrong branch"));
  await assert.rejects(readChildState(path), /prefix/);
});

test("recovery reads neither initialize an empty session nor accept a truncated tail", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "pi-spine-empty-")), "empty.jsonl");
  await appendFile(path, "");
  await assert.rejects(readChildState(path));
  assert.equal(await readFile(path, "utf8"), "");
  const ended = await childFile([], [message("c1", reply("stale"))]);
  await appendFile(ended, '{"type":"message"');
  await assert.rejects(readChildState(ended));
});

test("a child's end is read from what it wrote after its birth prefix", async () => {
  // The parent's own Spawn is unarrived in the prefix: its births are the parent's to join.
  const prefix = [
    message("p1", user("request")),
    message("p2", spawnCall("spawn-p")),
    message("p3", spawnResult("spawn-p", [{ summary: "X", prompt: "x" }])),
    message("p4", reply("parent reply")),
  ];
  const ended = [message("c1", user("assignment")), message("c2", reply("child result"))];
  const completed = { open: 0, terminal: { outcome: "completed", memory: "child result" } };
  assert.deepEqual(await readChildState(await childFile(prefix, ended)), completed);
  // Pi may compact after the last reply: the summary is bookkeeping, not a message of the child's.
  const compaction = { type: "compaction", id: "c3", timestamp: "2026-11-04T12:00:00.000Z", summary: "s", firstKeptEntryId: "c1", tokensBefore: 100 };
  assert.deepEqual(await readChildState(await childFile(prefix, [...ended, compaction]), "host"), completed);
  // A child that wrote nothing has not ended, whatever its prefix ends with.
  assert.deepEqual(await readChildState(await childFile(prefix, [])), { open: 0, terminal: null });
});

test("a Spawn receipt without its commit creates no children to wait for on Continue", async () => {
  const tasks = [{ summary: "X1", prompt: "a" }, { summary: "X2", prompt: "b" }];
  const own = [
    message("c1", user("assignment")), message("c2", spawnCall("spawn-c")), message("c3", spawnResult("spawn-c", tasks)),
    message("c4", user("Continue")), message("c5", reply("finished")),
  ];
  assert.deepEqual(await readChildState(await childFile([], own)), { open: 0, terminal: { outcome: "completed", memory: "finished" } });
});

test("child continuation preserves the active session and optional guidance", () => {
  const prompt = buildChildContinuation("focus on the failing test");
  assert.match(prompt, /same active branch/);
  assert.match(prompt, /focus on the failing test/);
  assert.match(prompt, /end with a final reply that holds the complete terminal memory/);
});

test("assignment receipt survives edits and branch changes independently of the active input", async () => {
  const child = await owner();
  const path = childSessionPath(child.scope, child.birth);
  const entries = [{ ...message("p1", user("assignment")), parentId: null }];
  const id = await writeChildPrefixSession({ ...child, cwd: "/tmp/project", prefix: childPrefix(entries) });
  const context = async (mode = "spine") => (await readChildHistory(path, mode, { ...child, id })).assignment;
  assert.equal(await context(), "unreceived");
  const session = SessionManager.open(path);
  const target = session.appendMessage(user("reworded by the user"));
  assert.equal(await context(), "present");
  session.appendContextEdit(target, null);
  assert.equal(await context(), "absent");
  session.appendContextEdit(target, { content: "revised task" });
  assert.equal(await context(), "edited");
  session.appendContextEdit(target, { content: "reworded by the user" });
  assert.equal(await context(), "present");
  const latest = session.appendMessage(user("Continue"));
  session.appendCompaction("task summary", latest, 100);
  assert.equal(await context("host"), "absent");
  session.branch("p1");
  session.appendMessage(user("Continue"));
  const moved = await readChildHistory(path, "spine", { ...child, id });
  assert.equal(moved.assignment, "absent");
  assert.equal(moved.end.terminal, null);
  await assert.rejects(readChildHistory(path, "spine", { ...child, id: "wrong-session" }), /identity changed/);
  await assert.rejects(readChildHistory(path, "spine", { ...child, attempt: 1 }), /belong/);
});

test("an incomplete sampling record alone cannot establish new work", async () => {
  const path = await childFile([], []);
  const before = await readChildHistory(path);
  SessionManager.open(path).appendCustomEntry("spine.archive.v1", {
    schema: "spine-plugin/pi/v1", durabilityId: "request",
    record: { type: "sampling_started", record: { attempt_id: { thread: before.id, value: "request" } } },
  });
  let started = false;
  await assert.rejects(readChildHistory(path, "spine", undefined, {
    from: before.recordCount,
    observedWork: () => { started = true; },
  }));
  assert.equal(started, false);
});

test("a damaged tail invalidates results but cannot undo newly recorded work", async () => {
  const path = await childFile([], [message("u1", user("task")), message("a1", reply("old"))]);
  const before = await readChildHistory(path);
  const seen = [];
  const current = () => readChildHistory(path, "spine", undefined, {
    from: before.recordCount,
    observedWork: () => seen.push("started"),
  });
  const session = SessionManager.open(path);
  session.appendMessage(user("Continue"));
  await current();
  assert.deepEqual(seen, []);
  session.appendMessage(reply("new"));
  await appendFile(path, '{"type":"message"');
  await assert.rejects(current());
  assert.deepEqual(seen, ["started"]);
});

test("child continuation includes assignment only for the missing-context fallback", () => {
  const assignment = "Assignment:\nreturn TOKEN_A";
  const normal = buildChildContinuation();
  const fallback = buildChildContinuation(undefined, assignment);
  assert.doesNotMatch(normal, /Assignment context:/);
  assert.match(fallback, /Assignment context:/);
  assert.match(fallback, /return TOKEN_A/);
});
