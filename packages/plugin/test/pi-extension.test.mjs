import assert from "node:assert/strict";
import fs, { appendFile, mkdtemp, readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildSessionProjection, SessionManager } from "@earendil-works/pi-coding-agent";

import extension, {
  createPiExtension,
  createPiSpinePlugin,
  SPINE_CANONICAL_PLUGIN_MANIFEST,
} from "../dist/pi/extension.js";
import { createNodeSpineRuntime } from "@spinejit/spine-sdk/node";
import { resolvePiInvocation } from "../dist/pi/invocation.js";
import { loadSpineConfigToml, SpawnChildren } from "@spinejit/spine-sdk/host";
import { childSessionPath, childPrefix, writeChildPrefixSession } from "../dist/pi/child-session.js";
import { readChildHistory } from "../dist/pi/spawn/history.js";
import { SPINE_TREE_VIEW_REQUEST } from "../dist/pi/tree-view-contract.js";

function requestContext(pi, ctx) {
  const messages = buildSessionProjection(ctx.sessionManager.getBranch()).messages.filter(m => m.role !== "system");
  return pi.emit("context", { type: "context", messages: structuredClone(messages) }, ctx);
}

function mockPi() {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const entries = [];
  const sent = [];
  const eventListeners = new Map();
  let childFlag = false;
  return {
    handlers,
    tools,
    commands,
    entries,
    sent,
    setChildFlag(value) {
      childFlag = value;
    },
    api: {
      events: {
        on(name, listener) {
          const listeners = eventListeners.get(name) ?? new Set();
          listeners.add(listener);
          eventListeners.set(name, listeners);
          return () => listeners.delete(listener);
        },
        emit(name, data) {
          for (const listener of eventListeners.get(name) ?? []) listener(data);
        },
      },
      registerFlag() {},
      getFlag(name) {
        return name === "spine-child" && childFlag;
      },
      registerTool(tool) {
        tools.set(tool.name, tool);
      },
      registerCommand(name, command) {
        commands.set(name, command);
      },
      getThinkingLevel() {
        return "low";
      },
      getActiveTools() {
        return this.activeTools ?? [
          "read",
          "bash",
          "edit",
          "write",
          "spine_open",
          "spine_close",
          "spine_next",
          "spine_spawn",
        ];
      },
      setActiveTools(names) {
        this.activeTools = [...names];
      },
      on(name, handler) {
        const existing = handlers.get(name) ?? [];
        existing.push(handler);
        handlers.set(name, existing);
        return () => existing.splice(existing.indexOf(handler), 1);
      },
      appendEntry(customType, data) {
        entries.push({ customType, data });
      },
      sendMessage(message, options) {
        sent.push([message, options]);
      },
      async exec() {
        throw new Error("unexpected child execution");
      },
    },
    async emit(name, event, ctx) {
      let result;
      for (const handler of handlers.get(name) ?? []) {
        result = await handler(event, ctx);
      }
      return result;
    },
  };
}

function extensionContext(sessionId = "pi-session", options = {}) {
  const notifications = [];
  const widgets = [];
  let aborts = 0;
  return {
    notifications,
    widgets,
    get aborts() {
      return aborts;
    },
    context: {
      mode: "tui",
      hasUI: true,
      isIdle: () => true,
      signal: undefined,
      cwd: "/tmp",
      model: { provider: "google", id: "gemini-3.8-flash" },
      thinkingLevel: "low",
      sessionManager: {
        getSessionId: () => sessionId,
        getBranch(fromId) {
          const branch = options.branch ?? [];
          return fromId === undefined ? branch : branch.slice(0, branch.findIndex(entry => entry.id === fromId) + 1);
        },
        getEntries: () => options.entries ?? options.branch ?? [],
        getHeader: () => options.header ?? null,
        getSessionFile: () => options.sessionFile,
      },
      ui: {
        notify(message, level) {
          notifications.push([message, level]);
        },
        setWidget(key, content, options) {
          widgets.push([key, content, options]);
        },
        ...(options.select === undefined ? {} : { select: options.select }),
        ...(options.input === undefined ? {} : { input: options.input }),
      },
      abort() {
        aborts += 1;
      },
    },
  };
}

function gatedRuntimeFactory() {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let first = true;
  const runtimes = [];
  return {
    runtimes,
    release() {
      release();
    },
    create(thread) {
      const runtime = createNodeSpineRuntime({ thread, features: ["jit", "spawn"] });
      let disposed = false;
      const execute = runtime.client.execute.bind(runtime.client);
      const client = {
        async execute(command) {
          if (first) {
            first = false;
            await gate;
          }
          return execute(command);
        },
      };
      const wrapped = {
        client,
        extendSystemPrompt(base) {
          return runtime.extendSystemPrompt(base);
        },
        nodePrompt() {
          return runtime.nodePrompt();
        },
        toolCatalog() {
          return runtime.toolCatalog();
        },
        get disposed() {
          return disposed;
        },
        dispose() {
          disposed = true;
          runtime.dispose();
        },
      };
      runtimes.push(wrapped);
      return wrapped;
    },
  };
}

function widgetLines(widget, width = 80) {
  const content = widget[1];
  if (content === undefined) return [];
  if (Array.isArray(content)) return content;
  const theme = {
    fg(_color, text) {
      return text;
    },
    bold(text) {
      return text;
    },
  };
  return content({ terminal: { rows: 40 }, requestRender() {} }, theme).render(width);
}

function user(content) {
  return { role: "user", content, timestamp: 1 };
}

function assistant(content, stopReason = "stop") {
  return {
    role: "assistant",
    content,
    api: "test",
    provider: "test",
    model: "test",
    usage: { input: 7 },
    stopReason,
    timestamp: 2,
  };
}

// Pi ends every model request with turn_end. This is a synthetic boundary that only
// separates context projections: a real Pi cancel first emits message_end for the
// aborted assistant, which Spine observes as a source.
async function cancelTurn(pi, ctx) {
  await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message: assistant([], "aborted"), toolResults: [] }, ctx.context);
}

test("durable context-only custom messages enter canonical context once and preserve replay order", async () => {
  const branch = [];
  const pi = mockPi();
  const ctx = extensionContext("persisted-custom", { branch });
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const custom = { type: "custom_message", id: "custom-1", customType: "ordinary-resource",
    content: "version one", display: false, timestamp: "2026-09-26T00:00:00.000Z" };
  branch.push(custom); // Pi's context-only flush does not call extension message_end.
  const first = await requestContext(pi, ctx.context);
  await cancelTurn(pi, ctx);
  const second = await requestContext(pi, ctx.context);
  await cancelTurn(pi, ctx);
  assert.deepEqual(first, second);
  assert.equal(first.messages.filter(message => message.customType === "ordinary-resource").length, 1);
  branch.push({ ...custom, id: "custom-2", content: "version two" });
  const next = user("feedback");
  await pi.emit("message_end", { type: "message_end", message: next }, ctx.context);
  branch.push({ type: "message", id: "user-1", message: next });
  const live = await requestContext(pi, ctx.context);
  assert.deepEqual(live.messages.map(message => message.content), ["version one", "version two", "[U1]\nfeedback"]);
  const recovered = mockPi();
  createPiExtension()(recovered.api);
  await recovered.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  assert.deepEqual(await requestContext(recovered, ctx.context), live);
  assert.equal(ctx.aborts, 0);
});

test("Pi isolates the next request from edits to returned messages and the observed commit", async (t) => {
  const pi = mockPi();
  const ctx = extensionContext("request-isolation", { branch: recordBranch(pi) });
  let commit;
  createPiExtension({ onSamplingCommit(info) { commit = info.commit; } })(pi.api);
  t.after(() => pi.emit("session_shutdown", { type: "session_shutdown" }, ctx.context));
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const message = user([{ type: "text", text: "original" }]);
  await pi.emit("message_end", { type: "message_end", message }, ctx.context);

  const { context } = await sample(pi, ctx, [], "reply");
  context[0].content[0].text = "filtered";
  commit.contextPlan.cells.length = 0;

  const next = await requestContext(pi, ctx.context);
  assert.deepEqual(contents(next.messages), ["[U1]\noriginal", "reply"]);
  assert.equal(ctx.aborts, 0);
});

test("ordinary sampling sees kept edits and silent messages without rereading summarized history", async (t) => {
  const manager = SessionManager.inMemory();
  manager.appendMessage(user("summarized"));
  const kept = manager.appendMessage(user("kept"));
  manager.appendCompaction("checkpoint", kept, 500);
  const pi = mockPi();
  const harness = extensionContext();
  const ctx = harness.context;
  ctx.sessionManager = manager;
  pi.api.appendEntry = (type, data) => manager.appendCustomEntry(type, data);
  createPiExtension({ compaction: "host" })(pi.api);
  t.after(() => pi.emit("session_shutdown", { type: "session_shutdown" }, ctx));
  await pi.emit("session_start", { type: "session_start", reason: "resume" }, ctx);

  manager.appendContextEdit(kept, { content: "revised" });
  manager.appendCustomMessageEntry("resource-update", "silent", false);
  const messages = manager.buildSessionProjection().messages;
  const reads = t.mock.method(manager, "getBranch");
  const live = await pi.emit("context", { type: "context", messages }, ctx);
  assert.deepEqual(live.messages.map(m => m.summary ?? m.content), ["checkpoint", "revised", "silent"]);
  const reply = assistant([{ type: "text", text: "done" }]);
  await pi.emit("message_end", { type: "message_end", message: reply }, ctx);
  manager.appendMessage(reply);
  await pi.emit("turn_end", { type: "turn_end", message: reply, toolResults: [] }, ctx);
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);

  assert.equal(reads.mock.callCount(), 0);
  reads.mock.restore();
  await pi.emit("session_start", { type: "session_start", reason: "reload" }, ctx);
  const resumed = await pi.emit("context", { type: "context", messages: manager.buildSessionProjection().messages }, ctx);
  assert.deepEqual(resumed.messages, [...live.messages, reply]);
  assert.equal(harness.aborts, 0);
});

test("custom steering after a silent durable message preserves sources and committed replay", async (t) => {
  const branch = [];
  const pi = mockPi();
  const ctx = extensionContext("silent-then-custom", { branch });
  const append = pi.api.appendEntry.bind(pi.api);
  pi.api.appendEntry = (customType, data) => {
    append(customType, data);
    branch.push({ type: "custom", id: `archive-${pi.entries.length}`, customType, data });
  };
  let liveRuntime;
  let commit;
  createPiExtension({
    onSessionReady(info) { liveRuntime = info.runtime; },
    onSamplingCommit(info) { commit = info.commit; },
  })(pi.api);
  t.after(() => pi.emit("session_shutdown", { type: "session_shutdown" }, ctx.context));
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);

  const silent = { type: "custom_message", id: "silent", customType: "resource-update",
    content: "silent A", display: false, timestamp: "2026-09-26T00:00:00.000Z" };
  // Pi flushes context-only A after turn_end without an extension message event.
  branch.push(silent);
  const queued = { role: "custom", customType: "resource-update", content: "queued B",
    display: false, timestamp: 2 };
  // Both custom steer and followUp queues deliver this event before persistence
  // and before the next context hook in Pi 0.87.1.
  await pi.emit("message_end", { type: "message_end", message: queued }, ctx.context);
  branch.push({ ...silent, id: "queued", content: queued.content });
  const projected = await requestContext(pi, ctx.context);
  const admitted = (await liveRuntime.client.execute({ type: "source_snapshot" })).source;
  await t.test("canonical source characters agree with the displayed entry order", () => {
    assert.deepEqual(admitted.cells.map(cell => cell.item.Message.message.content), ["silent A", "queued B"]);
    assert.deepEqual(projected.messages.map(message => message.content), ["silent A", "queued B"]);
  });

  const done = assistant([{ type: "text", text: "acknowledged both updates" }]);
  await pi.emit("message_end", { type: "message_end", message: done }, ctx.context);
  branch.push({ type: "message", id: "done", message: done });
  await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message: done }, ctx.context);
  assert.equal(ctx.aborts, 0);
  assert.equal(commit.type, "committed");
  assert.deepEqual(pi.entries.filter(entry => entry.customType === "spine.archive.v1")
    .map(entry => entry.data.record.type), ["sampling_started", "sampling_commit"]);
  const committedSource = (await liveRuntime.client.execute({ type: "source_snapshot" })).source;
  const live = await requestContext(pi, ctx.context);

  await t.test("the persisted sampling receipt replays the same sources and projection", async () => {
    const recovered = mockPi();
    const recoveredCtx = extensionContext("silent-then-custom", { branch });
    let recoveredRuntime;
    createPiExtension({ onSessionReady(info) { recoveredRuntime = info.runtime; } })(recovered.api);
    t.after(() => recovered.emit("session_shutdown", { type: "session_shutdown" }, recoveredCtx.context));
    await recovered.emit("session_start", { type: "session_start", reason: "resume" }, recoveredCtx.context);
    assert.equal(recoveredCtx.aborts, 0, JSON.stringify(recoveredCtx.notifications));
    assert.deepEqual((await recoveredRuntime.client.execute({ type: "source_snapshot" })).source, committedSource);
    const replayed = await requestContext(recovered, recoveredCtx.context);
    // Pi persists custom entries with its own timestamp; compare message meaning,
    // while the source snapshot above checks exact canonical identities/content.
    const projectedMeaning = ({ messages }) => messages.map(({ role, customType, content, display }) =>
      ({ role, customType, content, display }));
    assert.deepEqual(projectedMeaning(replayed), projectedMeaning(live));
  });
});

test("default export is a loadable Pi extension with the canonical tools", () => {
  const pi = mockPi();
  extension(pi.api);
  assert.deepEqual(
    [...pi.tools.keys()].sort(),
    ["spine_close", "spine_next", "spine_open", "spine_spawn"],
  );
  for (const name of ["spine_open", "spine_close", "spine_next"]) {
    const tool = pi.tools.get(name);
    assert.equal(tool.renderShell, "self");
    assert.deepEqual(tool.renderCall({}, {}, {}).render(80), []);
    assert.deepEqual(
      tool.renderResult(
        { content: [{ type: "text", text: `Spine ${name} staged` }], details: { staged: true } },
        { expanded: false, isPartial: false },
        { fg(_c, t) { return t; }, bold(t) { return t; } },
        { isError: false },
      ).render(80),
      [],
    );
  }
  assert.equal(typeof pi.tools.get("spine_spawn").renderCall, "function");
  assert.deepEqual([...pi.commands.keys()], ["spine-tree"]);
  assert.ok(pi.handlers.has("context"));
  assert.ok(pi.handlers.has("before_agent_start"));
  assert.ok(pi.handlers.has("session_before_compact"));
});

test("canonical Pi extension is also a SpineHost owner plugin", async () => {
  const pi = mockPi();
  const plugin = createPiSpinePlugin({ pi: pi.api });

  assert.deepEqual(plugin.manifest, SPINE_CANONICAL_PLUGIN_MANIFEST);
  await plugin.activate({});
  assert.deepEqual(
    [...pi.tools.keys()].sort(),
    ["spine_close", "spine_next", "spine_open", "spine_spawn"],
  );
  assert.ok(pi.handlers.has("context"));
  assert.ok(pi.handlers.has("turn_end"));
});

test("before_agent_start composes the configured prompt and registers its tool catalog", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);

  const event = {
    type: "before_agent_start",
    prompt: "Implement the task",
    systemPrompt: "base system prompt",
    systemPromptOptions: { appendSystemPrompt: "host append instructions" },
  };
  await pi.emit("before_agent_start", event, ctx.context);

  const expectedRuntime = createNodeSpineRuntime({
    thread: "pi-session",
    features: ["jit", "spawn"],
    configToml: loadSpineConfigToml(),
  });
  try {
    assert.equal(
      event.systemPromptOptions.appendSystemPrompt,
      expectedRuntime.extendSystemPrompt("host append instructions"),
    );
    assert.deepEqual(
      [...pi.tools.values()].map(({ name, description, parameters }) => ({
        name,
        description,
        parameters: JSON.parse(JSON.stringify(parameters)),
      })),
      expectedRuntime.toolCatalog().map(({ id, description, parameters }) => ({
        name: `spine_${id}`,
        description,
        parameters,
      })),
    );
  } finally {
    expectedRuntime.dispose();
  }
});

test("Spine leaves the provider transcript to Pi", async () => {
  const pi = mockPi();
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, extensionContext().context);
  assert.equal(await pi.emit("context_with_system", { messages: [] }, extensionContext().context), undefined);
});

test("before_agent_start extends a prompt an earlier extension already replaced", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const event = {
    type: "before_agent_start",
    prompt: "Implement the task",
    systemPrompt: "prompt replaced by another extension",
    systemPromptOptions: { forceSystemPrompt: "prompt replaced by another extension" },
  };
  const result = await pi.emit("before_agent_start", event, ctx.context);
  const expectedRuntime = createNodeSpineRuntime({
    thread: "pi-session",
    features: ["jit", "spawn"],
    configToml: loadSpineConfigToml(),
  });
  try {
    assert.equal(
      result?.systemPrompt,
      expectedRuntime.extendSystemPrompt("prompt replaced by another extension"),
    );
    assert.match(result.systemPrompt, /^prompt replaced by another extension/);
    assert.match(result.systemPrompt, /spine_instruction/);
    assert.equal(event.systemPromptOptions.appendSystemPrompt, undefined);
  } finally {
    expectedRuntime.dispose();
  }
});

test("child mode installs Spine lifecycle so descendant open/close/next can run", async () => {
  const pi = mockPi();
  pi.setChildFlag(true);
  createPiExtension()(pi.api);
  const ctx = extensionContext();
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const event = {
    type: "before_agent_start",
    prompt: "child work",
    systemPrompt: "base system prompt",
    systemPromptOptions: {},
  };
  await pi.emit("before_agent_start", event, ctx.context);
  assert.match(event.systemPromptOptions.appendSystemPrompt, /spine_open/);
  assert.match(event.systemPromptOptions.appendSystemPrompt, /spine_close/);
  assert.match(event.systemPromptOptions.appendSystemPrompt, /spine_next/);
});

test("session transitions never install a stale asynchronous runtime", async () => {
  const pi = mockPi();
  const factory = gatedRuntimeFactory();
  const firstCtx = extensionContext("first-session");
  const secondCtx = extensionContext("second-session");
  createPiExtension({ runtimeFactory: factory })(pi.api);

  const first = pi.emit(
    "session_start",
    { type: "session_start", reason: "new" },
    firstCtx.context,
  );
  await new Promise((resolve) => setImmediate(resolve));
  const second = pi.emit(
    "session_tree",
    { type: "session_tree" },
    secondCtx.context,
  );
  await second;
  factory.release();
  await first;

  assert.equal(factory.runtimes.length, 2);
  assert.equal(factory.runtimes[0].disposed, true);
  assert.equal(factory.runtimes[1].disposed, false);
  await pi.emit("message_end", { type: "message_end", message: user("current") }, secondCtx.context);
  const current = await requestContext(pi, secondCtx.context);
  assert.deepEqual(current.messages, [user("[U1]\ncurrent")]);
});

test("session_tree resets a prior lifecycle fault", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit(
    "tool_call",
    {
      type: "tool_call",
      toolCallId: "open-1",
      toolName: "spine_open",
      input: { goal: "inspect" },
    },
    ctx.context,
  );
  assert.equal(ctx.aborts, 1);

  await pi.emit("session_tree", { type: "session_tree" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("recovered") }, ctx.context);
  const recovered = await requestContext(pi, ctx.context);
  assert.deepEqual(recovered.messages, [user("[U1]\nrecovered")]);
});

async function finishHeadlessSampling(pi, ctx) {
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("private task content") }, ctx.context);
  await requestContext(pi, ctx.context);
  const done = assistant([{ type: "text", text: "done" }]);
  await pi.emit("message_end", { type: "message_end", message: done }, ctx.context);
  await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message: done }, ctx.context);
}

test("headless post-commit fault is recorded once before abort with its typed cause", async () => {
  const pi = mockPi();
  const ctx = extensionContext("headless-fault");
  ctx.context.hasUI = false;
  const order = [];
  const append = pi.api.appendEntry.bind(pi.api);
  pi.api.appendEntry = (type, data) => {
    append(type, data);
    if (type === "spine.fault.v1") order.push("fault");
  };
  const abort = ctx.context.abort;
  ctx.context.abort = () => {
    order.push("abort");
    abort();
  };
  const conflict = Object.assign(new Error("Cannot replace a live mapping"), {
    name: "SpineTreeScopeError",
    code: "binding-conflict",
    payload: "private error payload",
  });
  createPiExtension({
    onSamplingCommit() {
      throw new Error("ProjectTree import failed", { cause: conflict });
    },
  })(pi.api);

  await finishHeadlessSampling(pi, ctx);
  assert.deepEqual(order, ["fault", "abort"]);
  const faults = () => pi.entries.filter((entry) => entry.customType === "spine.fault.v1");
  assert.equal(faults().length, 1);
  const diagnostic = faults()[0].data;
  assert.equal(diagnostic.schema, "spine.fault/v1");
  assert.equal(diagnostic.hook, "turn_end");
  assert.equal(diagnostic.stage, "sampling_commit_observer");
  assert.equal(diagnostic.sessionId, "headless-fault");
  assert.ok(diagnostic.transactionId.startsWith("headless-fault-commit-"));
  assert.deepEqual(diagnostic.cursor, [1]);
  assert.ok(Number.isInteger(diagnostic.lastBoundary));
  assert.ok(Number.isFinite(diagnostic.timestamp));
  assert.deepEqual(diagnostic.errors, [
    { name: "Error", message: "ProjectTree import failed" },
    { name: "SpineTreeScopeError", code: "binding-conflict", message: "Cannot replace a live mapping" },
  ]);
  assert.equal(JSON.stringify(diagnostic).includes("private"), false);
  assert.equal(JSON.stringify(diagnostic).includes("stack"), false);
  await requestContext(pi, ctx.context);
  assert.equal(faults().length, 1);
  assert.deepEqual(order, ["fault", "abort", "abort"]);
  assert.deepEqual(ctx.notifications, []);
  await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx.context);
});

test("headless successful post-commit hook produces no fault diagnostic", async () => {
  const pi = mockPi();
  const ctx = extensionContext("headless-success");
  ctx.context.hasUI = false;
  let commits = 0;
  createPiExtension({ onSamplingCommit() { commits += 1; } })(pi.api);
  await finishHeadlessSampling(pi, ctx);
  assert.equal(commits, 1);
  assert.equal(ctx.aborts, 0);
  assert.deepEqual(pi.entries.filter((entry) => entry.customType === "spine.fault.v1"), []);
  await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx.context);
});

test("headless fault persistence failure preserves original fault and abort", async (t) => {
  const pi = mockPi();
  const ctx = extensionContext("headless-store-failure");
  ctx.context.hasUI = false;
  const errors = [];
  t.mock.method(console, "error", (text) => errors.push(JSON.parse(text)));
  const append = pi.api.appendEntry.bind(pi.api);
  let attempts = 0;
  pi.api.appendEntry = (type, data) => {
    if (type === "spine.fault.v1") {
      attempts += 1;
      throw Object.assign(new Error("Session append failed"), { code: "EIO" });
    }
    append(type, data);
  };
  createPiExtension({
    onSamplingCommit() {
      throw Object.assign(new Error("Original binding failure"), { code: "binding-conflict" });
    },
  })(pi.api);
  await finishHeadlessSampling(pi, ctx);
  assert.equal(ctx.aborts, 1);
  assert.equal(attempts, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].errors[0].code, "binding-conflict");
  assert.equal(errors[0].persistenceErrors[0].code, "EIO");
  const admission = await pi.emit("tool_call", {
    type: "tool_call", toolCallId: "after-fault", toolName: "spine_open", input: { goal: "continue" },
  }, ctx.context);
  assert.deepEqual(admission, { block: true, reason: "Spine durability is faulted: Original binding failure" });
  await requestContext(pi, ctx.context);
  assert.equal(attempts, 1);
  assert.equal(ctx.aborts, 2);
  await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx.context);
});

test("user abort of a host tool does not latch a fault on a stray follow-up turn_end", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const commits = [];
  createPiExtension({
    onSamplingCommit(info) {
      commits.push(info.commit);
    },
  })(pi.api);

  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("investigate") }, ctx.context);
  const firstPrompt = {
    type: "before_agent_start",
    prompt: "investigate",
    systemPrompt: "base system prompt",
    systemPromptOptions: {},
  };
  await pi.emit("before_agent_start", firstPrompt, ctx.context);
  assert.match(firstPrompt.systemPromptOptions.appendSystemPrompt, /spine_open/);
  await requestContext(pi, ctx.context);

  const callMessage = assistant(
    [{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "find /data /home" } }],
    "toolUse",
  );
  await pi.emit("message_end", { type: "message_end", message: callMessage }, ctx.context);
  await pi.emit(
    "tool_call",
    {
      type: "tool_call",
      toolCallId: "bash-1",
      toolName: "bash",
      input: { command: "find /data /home" },
    },
    ctx.context,
  );

  const aborted = new AbortController();
  aborted.abort();
  ctx.context.signal = aborted.signal;
  await pi.emit(
    "tool_result",
    {
      type: "tool_result",
      toolCallId: "bash-1",
      toolName: "bash",
      input: { command: "find /data /home" },
      content: [{ type: "text", text: "Command aborted" }],
      details: {},
      isError: true,
    },
    ctx.context,
  );
  await pi.emit(
    "turn_end",
    { type: "turn_end", turnIndex: 0, message: callMessage, toolResults: [] },
    ctx.context,
  );
  await pi.emit(
    "turn_end",
    { type: "turn_end", turnIndex: 1, message: assistant([], "error") },
    ctx.context,
  );

  assert.equal(ctx.aborts, 0);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].type, "committed");
  assert.equal(commits[0].record.type, "sampling_commit");
  assert.equal(
    pi.entries.filter((entry) => entry.customType === "spine.archive.v1").length,
    2,
  );

  ctx.context.signal = new AbortController().signal;
  const continued = {
    type: "before_agent_start",
    prompt: "continue",
    systemPrompt: "base system prompt",
    systemPromptOptions: {},
  };
  await pi.emit("before_agent_start", continued, ctx.context);
  assert.match(continued.systemPromptOptions.appendSystemPrompt, /spine_open/);
  await requestContext(pi, ctx.context);
  const done = assistant([{ type: "text", text: "ok" }], "stop");
  await pi.emit("message_end", { type: "message_end", message: done }, ctx.context);
  await pi.emit("turn_end", { type: "turn_end", turnIndex: 2, message: done }, ctx.context);

  assert.equal(ctx.aborts, 0);
  assert.equal(commits.length, 2);
  assert.equal(
    pi.entries.filter((entry) => entry.customType === "spine.archive.v1").length,
    4,
  );
});

test("Pi cache-warming replays are not samplings, during a tool call or after the run settles", async () => {
  // Pi's CacheWarmer re-sends the last request with maxTokens: 1 and the same
  // onPayload, so before_provider_request fires without a context hook: while
  // a long tool call runs ("streaming") and after turn_end ("idle").
  const pi = mockPi();
  const ctx = extensionContext("cache-warm");
  const commits = [];
  createPiExtension({ onSamplingCommit(info) { commits.push(info.commit); } })(pi.api);
  const warm = () => pi.emit(
    "before_provider_request",
    { type: "before_provider_request", payload: { model: "test", max_tokens: 1 } },
    ctx.context,
  );
  const request = async () => {
    await requestContext(pi, ctx.context);
    await pi.emit("before_provider_request", { type: "before_provider_request", payload: { model: "test" } }, ctx.context);
  };

  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("sleep 300") }, ctx.context);
  await request();
  const callMessage = assistant(
    [{ type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "sleep 300" } }],
    "toolUse",
  );
  await pi.emit("message_end", { type: "message_end", message: callMessage }, ctx.context);
  await pi.emit("tool_call", { type: "tool_call", toolCallId: "bash-1", toolName: "bash", input: { command: "sleep 300" } }, ctx.context);
  await warm();
  assert.equal(ctx.aborts, 0, JSON.stringify(ctx.notifications));
  const toolResult = {
    role: "toolResult",
    toolCallId: "bash-1",
    toolName: "bash",
    content: [{ type: "text", text: "" }],
    isError: false,
    timestamp: 3,
  };
  await pi.emit("tool_result", { type: "tool_result", toolCallId: "bash-1", toolName: "bash",
    input: { command: "sleep 300" }, content: toolResult.content, details: {}, isError: false }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: toolResult }, ctx.context);
  await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message: callMessage, toolResults: [toolResult] }, ctx.context);
  await warm();

  await request();
  const done = assistant([{ type: "text", text: "slept" }]);
  await pi.emit("message_end", { type: "message_end", message: done }, ctx.context);
  await pi.emit("turn_end", { type: "turn_end", turnIndex: 1, message: done, toolResults: [] }, ctx.context);

  assert.equal(ctx.aborts, 0, JSON.stringify(ctx.notifications));
  assert.deepEqual(pi.entries.filter(entry => entry.customType === "spine.fault.v1"), []);
  assert.deepEqual(commits.map(commit => commit.type), ["committed", "committed"]);
  assert.deepEqual(pi.entries.filter(entry => entry.customType === "spine.archive.v1")
    .map(entry => entry.data.record.type), ["sampling_started", "sampling_commit", "sampling_started", "sampling_commit"]);
});

test("a model request while the prior sampling is still open faults", async () => {
  const pi = mockPi();
  const ctx = extensionContext("missed-turn-end");
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("first") }, ctx.context);
  await requestContext(pi, ctx.context);
  assert.equal(ctx.aborts, 0);
  assert.deepEqual(await requestContext(pi, ctx.context), { messages: [] });
  assert.equal(ctx.aborts, 1);
  const faults = pi.entries.filter(entry => entry.customType === "spine.fault.v1");
  assert.equal(faults.length, 1);
  assert.equal(faults[0].data.hook, "context");
  assert.match(faults[0].data.errors.at(-1).message, /before the prior turn ended/);
});

/** A child process that ended with `last`, its final message, recorded after its assignment in its session. */
async function childEnded(args, last, exit = { stderr: "", code: 0 }) {
  await appendChildEntries(args[args.indexOf("--session") + 1], [user(args.at(-1)), last]);
  return { stdout: "", ...exit, killed: false };
}

const childReply = (args, text) => childEnded(args, assistant([{ type: "text", text }], "stop"));

/** Appends messages to a child session as Pi does: each entry follows the last. */
async function appendChildEntries(path, messages) {
  const tail = JSON.parse((await readFile(path, "utf8")).trim().split("\n").at(-1));
  let parentId = tail.type === "session" ? null : tail.id;
  const lines = messages.map((message) => {
    const entry = { type: "message", id: `c${recordedEntries++}`, parentId, timestamp: "2026-11-04T12:00:00.000Z", message };
    parentId = entry.id;
    return `${JSON.stringify(entry)}\n`;
  });
  await appendFile(path, lines.join(""));
}


async function until(condition) {
  for (let tries = 0; !condition(); tries += 1) {
    if (tries > 200) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Records what Pi would persist, in order, so a second extension can replay it. */
let recordedEntries = 0;

/** Pi entry ids are unique in a session, across its tree branches too. */
function recordBranch(pi) {
  const branch = [];
  const emit = pi.emit.bind(pi);
  // Pi emits message_end before it persists the message.
  pi.emit = async (name, event, ctx) => {
    const result = await emit(name, event, ctx);
    if (name === "message_end") {
      const message = structuredClone(event.message);
      const parentId = branch.at(-1)?.id ?? null;
      branch.push(message.role === "custom"
        ? { type: "custom_message", id: `e${recordedEntries++}`, parentId, customType: message.customType, content: message.content, display: message.display, details: message.details }
        : { type: "message", id: `e${recordedEntries++}`, parentId, message });
    }
    return result;
  };
  const appendEntry = pi.api.appendEntry;
  pi.api.appendEntry = (customType, data) => {
    branch.push({ type: "custom", id: `e${recordedEntries++}`, parentId: branch.at(-1)?.id ?? null, customType, data: structuredClone(data) });
    appendEntry(customType, data);
  };
  return branch;
}

/** One model request: the assistant message, its tool calls with their results, then turn_end. */
async function sample(pi, ctx, calls, text) {
  const context = await requestContext(pi, ctx.context);
  const message = assistant([
    ...(text === undefined ? [] : [{ type: "text", text }]),
    ...calls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: call.input })),
  ], calls.length === 0 ? "stop" : "toolUse");
  await pi.emit("message_end", { type: "message_end", message }, ctx.context);
  const admissions = [];
  for (const call of calls) {
    const admission = await pi.emit(
      "tool_call",
      { type: "tool_call", toolCallId: call.id, toolName: call.name, input: call.input },
      ctx.context,
    );
    admissions.push(admission);
    const result = admission?.block
      ? { content: [{ type: "text", text: admission.reason }], details: {}, isError: true }
      : { ...(await pi.tools.get(call.name).execute(call.id, call.input, undefined, undefined, ctx.context)), isError: false };
    await pi.emit("tool_result", { type: "tool_result", toolCallId: call.id, toolName: call.name, input: call.input, ...result }, ctx.context);
    await pi.emit("message_end", {
      type: "message_end",
      message: { role: "toolResult", toolCallId: call.id, toolName: call.name, ...result, timestamp: 3 },
    }, ctx.context);
  }
  await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message, toolResults: [] }, ctx.context);
  return { context: context.messages, admissions };
}

function contents(messages) {
  return messages.map((message) => typeof message.content === "string"
    ? message.content
    : message.content.map((part) => part.text ?? `[${part.type}]`).join(""));
}

const SPAWN_TASKS = [{ summary: "alpha", prompt: "do alpha work" }, { summary: "beta", prompt: "do beta work" }];

test("Spawn returns at once; children start after the commit and each arrives on its own", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spine-spawn-live-"));
  const pi = mockPi();
  const branch = recordBranch(pi);
  branch.push({
    type: "message",
    id: "aaaaaaaa",
    parentId: null,
    timestamp: "2026-09-17T12:00:00.000Z",
    message: { role: "user", content: "parent prefix TOKEN", timestamp: 1 },
  });
  const ctx = extensionContext("pi-live", { sessionFile: join(dir, "parent.jsonl"), branch });
  const invocations = [];
  pi.api.exec = async (command, args) => {
    invocations.push({ command, args });
    return childReply(args, args.at(-1).includes("You are: alpha") ? "alpha memory" : "beta memory");
  };
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "open-1", name: "spine_open", input: { goal: "work" } }]);

  // The tool only acknowledges; nothing runs until turn_end commits the births.
  const spawn = { id: "spawn-1", name: "spine_spawn", input: { tasks: SPAWN_TASKS } };
  const spawnCall = assistant([{ type: "toolCall", id: spawn.id, name: spawn.name, arguments: spawn.input }], "toolUse");
  const inherited = JSON.parse(JSON.stringify(branch));
  await requestContext(pi, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: spawnCall }, ctx.context);
  await pi.emit("tool_call", { type: "tool_call", toolCallId: spawn.id, toolName: spawn.name, input: spawn.input }, ctx.context);
  const accepted = await pi.tools.get("spine_spawn").execute(spawn.id, spawn.input, undefined, undefined, ctx.context);
  assert.match(accepted.content[0].text, /accepted 2 tasks/);
  assert.equal(invocations.length, 0);
  await pi.emit("tool_result", { type: "tool_result", toolCallId: spawn.id, toolName: spawn.name, input: spawn.input, ...accepted, isError: false }, ctx.context);
  await pi.emit("message_end", {
    type: "message_end",
    message: { role: "toolResult", toolCallId: spawn.id, toolName: spawn.name, ...accepted, isError: false, timestamp: 3 },
  }, ctx.context);
  await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message: spawnCall, toolResults: [] }, ctx.context);
  await until(() => pi.sent.length === 2);

  const invocation = resolvePiInvocation({ execPath: process.execPath, execArgv: process.execArgv, argv: process.argv });
  const alpha = invocations.find(({ args }) => args.at(-1).includes("You are: alpha"));
  assert.equal(alpha.command, invocation.command);
  assert.ok(alpha.args.includes("--spine-child=true"));
  assert.ok(alpha.args.includes(`--spine-parent-pid=${process.pid}`));
  assert.equal(alpha.args[alpha.args.indexOf("--tools") + 1], pi.api.getActiveTools().join(","), "the child runs with its parent's active tools");
  assert.match(alpha.args.at(-1), /^- beta$/m);
  const sessionPath = alpha.args[alpha.args.indexOf("--session") + 1];
  const origin = branch.find((entry) => entry.message === spawnCall || entry.message?.content?.[0]?.id === spawn.id).id;
  assert.equal(sessionPath, childSessionPath({ parentSessionId: "pi-live", parentSessionFile: join(dir, "parent.jsonl") }, { origin, producer: [1, 1, 1] }));
  const childLines = (await readFile(sessionPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(childLines.slice(1, 1 + childLines[0].inheritedEntryCount), inherited);

  const arrivals = pi.sent.map(([message]) => message.details.arrival).sort((a, b) => a.producer.join(".").localeCompare(b.producer.join(".")));
  assert.deepEqual(arrivals.map(({ producer, outcome, memory }) => [producer.join("."), outcome, memory]), [
    ["1.1.1", "completed", "alpha memory"],
    ["1.1.2", "completed", "beta memory"],
  ]);
  assert.deepEqual(pi.sent.map(([, options]) => options), [
    { triggerTurn: true },
    { triggerTurn: true },
  ]);

  // Close waits for every birth in its scope.
  const early = await sample(pi, ctx, [{ id: "close-early", name: "spine_close", input: { memory: "too soon" } }], "narration inside the node");
  assert.equal(early.admissions[0].block, true);
  assert.match(early.admissions[0].reason, /1\.1\.1 \(alpha\), 1\.1\.2 \(beta\) have not arrived/);

  await pi.emit("message_end", { type: "message_end", message: pi.sent[0][0] }, ctx.context);
  const partial = await sample(pi, ctx, [{ id: "close-partial", name: "spine_close", input: { memory: "still early" } }]);
  assert.equal(partial.admissions[0].block, true);
  await pi.emit("message_end", { type: "message_end", message: pi.sent[1][0] }, ctx.context);

  // A reply stays in the closed node when a user message answered it.
  await sample(pi, ctx, [], "interim answer for the user");
  await pi.emit("message_end", { type: "message_end", message: user("thanks") }, ctx.context);
  await sample(pi, ctx, [{ id: "close-1", name: "spine_close", input: { memory: "node memory" } }]);
  assert.equal(ctx.aborts, 0);
  // The node shows as it was until a sampling after it completes, which folds it.
  const report = await sample(pi, ctx, [], "report");
  assert.equal(contents(report.context).filter((text) => /narration inside the node/.test(text)).length, 1);
  const after = contents((await requestContext(pi, ctx.context)).messages);
  const once = (pattern) => after.filter((text) => pattern.test(text)).length;
  assert.equal(once(/<spine_spawn node_id="1\.1\.1" summary="alpha">/), 1);
  assert.equal(once(/<spine_arrival node_id="1\.1\.1" outcome="completed">\nalpha memory/), 1);
  assert.equal(once(/<spine_arrival node_id="1\.1\.2" outcome="completed">\nbeta memory/), 1);
  assert.equal(once(/^interim answer for the user$/), 1);
  assert.equal(once(/narration inside the node/), 0);
  assert.equal(once(/<spine_memory node_id="1\.1">\nnode memory/), 1);
  // What the closed node keeps comes in log order, its summary last.
  const order = ["<spine_spawn node_id=\"1.1.1\"", "<spine_arrival node_id=\"1.1.1\"", "interim answer", "<spine_memory node_id=\"1.1\""]
    .map((marker) => after.findIndex((text) => text.includes(marker)));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test("returning to a branch recovers each child only after its previous writer exits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spine-spawn-return-"));
  const pi = mockPi();
  const branch = recordBranch(pi);
  const questions = [];
  const ctx = extensionContext("pi-return", {
    sessionFile: join(dir, "parent.jsonl"),
    branch,
    select: async (title, choices) => {
      questions.push(title);
      return choices.includes("Continue") ? "Continue" : "Abandon";
    },
    input: async () => "",
  });
  const held = new Map();
  const resumed = [];
  pi.api.exec = async (_command, args, { signal }) => {
    const path = args[args.indexOf("--session") + 1];
    if (held.has(path)) {
      resumed.push(path);
      return childReply(args, "continued");
    }
    return new Promise((resolve, reject) => held.set(path, { args, signal, resolve, reject }));
  };
  createPiExtension()(pi.api);
  const tree = () => pi.emit("session_tree", { type: "session_tree" }, ctx.context);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  const cut = branch.length;
  await sample(pi, ctx, [{ id: "spawn-1", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => held.size === 2);
  const suffix = branch.splice(cut);
  await tree();
  const [alpha, beta] = [...held.keys()].sort();
  assert.ok(held.get(alpha).signal.aborted && held.get(beta).signal.aborted);
  branch.push(...suffix);
  // Navigation finishes before either cancelled child has exited.
  await tree();

  // Beta can continue even while alpha is still writing its final reply.
  held.get(beta).reject(new Error("child terminated"));
  await until(() => pi.sent.length > 0);
  assert.deepEqual(resumed, [beta]);
  assert.equal(questions.length, 1);
  assert.equal(pi.sent[0][1].triggerTurn, true);
  held.get(alpha).resolve(await childReply(held.get(alpha).args, "late alpha"));
  await until(() => pi.sent.length === 2);
  assert.deepEqual(pi.sent.map(([message]) => message.details.arrival.memory), ["continued", "late alpha"]);
  assert.equal(pi.sent[1][1].triggerTurn, false);
  assert.equal(questions.length, 1);
  assert.equal(ctx.aborts, 0);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

async function nestedSpawn(compaction = "spine") {
  const scope = { parentSessionId: "parent", parentSessionFile: join(await mkdtemp(join(tmpdir(), "pi-spine-nested-")), "parent.jsonl") };
  const birth = { origin: "entry", producer: [1, 1] };
  const sessionFile = childSessionPath(scope, birth);
  const id = await writeChildPrefixSession({ cwd: tmpdir(), scope, birth, attempt: 0, prefix: childPrefix([]) });
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext(id, { sessionFile, branch });
  pi.api.exec = async (_command, args) => childReply(args, "done");
  createPiExtension({ compaction })(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const record = (message) => pi.emit("message_end", { type: "message_end", message }, ctx.context);
  let written = 0;
  const saved = async () => {
    await appendFile(sessionFile, branch.slice(written).map(entry => JSON.stringify(entry) + "\n").join(""));
    written = branch.length;
    return (await readChildHistory(sessionFile, compaction)).end;
  };
  const edit = (entry, replacement) => branch.push({
    type: "context_edit", id: `edit-${branch.length}`, parentId: branch.at(-1).id,
    targetId: entry.id, replacement,
  });

  await record(user("assignment"));
  await sample(pi, ctx, [{ id: "spawn", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => pi.sent.length === 2);
  return { pi, branch, ctx, record, saved, edit };
}

for (const timing of ["before", "during"]) {
  test(`a nested child sees each producer once (last result ${timing} the final request)`, async () => {
    const { pi, ctx, record, saved } = await nestedSpawn();
    const [[first], [second]] = pi.sent;
    await record(first);
    await record(first);
    await sample(pi, ctx, [], "still waiting");
    assert.deepEqual(await saved(), { open: 1, terminal: null });

    // Pi can persist a reply before turn_end. Only the inputs at sampling_started count.
    const reply = assistant([{ type: "text", text: "finished" }], "stop");
    if (timing === "before") await record(second);
    await requestContext(pi, ctx.context);
    if (timing === "during") await record(second);
    await record(reply);
    const terminal = timing === "before" ? { outcome: "completed", memory: "finished" } : null;
    assert.deepEqual(await saved(), { open: 0, terminal });
    assert.equal(ctx.aborts, 0);
    await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
  });
}

test("a nested reply needs each result in an answered request, not just a Core join", async () => {
  const { pi, ctx, branch, record, saved, edit } = await nestedSpawn();
  const [[first], [second]] = pi.sent;
  await record(first);
  await record(second);
  const result = branch.at(-1);
  await record(second); // Core uses only the first source for this producer.
  edit(result, null);
  const hidden = await sample(pi, ctx, [], "missing a result");
  assert.equal(contents(hidden.context).includes(second.content), false);
  const incomplete = await saved();
  assert.equal(incomplete.open, 0);
  assert.equal(incomplete.terminal, null);
  assert.match(incomplete.diagnostic, /result/);

  // A replacement still carries the arrival's typed details.
  edit(result, { content: "redacted" });
  const changed = await sample(pi, ctx, [], "still missing");
  assert.ok(contents(changed.context).includes("redacted"));
  assert.equal((await saved()).terminal, null);

  edit(result, { content: result.content });
  const seen = await sample(pi, ctx, [{ id: "open", name: "spine_open", input: { goal: "review" } }]);
  assert.equal(contents(seen.context).filter(text => text === second.content).length, 1);
  edit(result, null);
  const final = await sample(pi, ctx, [], "finished");
  assert.equal(contents(final.context).includes(second.content), false);
  assert.deepEqual(await saved(), { open: 0, terminal: { outcome: "completed", memory: "finished" } });
  assert.equal(ctx.aborts, 0);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

test("an arrival draft can keep its details but lose the result before Pi saves it", async () => {
  const { pi, ctx, branch, record, saved, edit } = await nestedSpawn();
  const [[first], [second]] = pi.sent;
  await record(first);
  await record({ ...second, content: "redacted" });
  const result = branch.at(-1);
  const { context } = await sample(pi, ctx, [], "partial");
  assert.ok(contents(context).includes("redacted"));
  assert.equal((await saved()).terminal, null);

  edit(result, { content: [{ type: "text", text: second.content }] });
  await sample(pi, ctx, [], "finished");
  assert.deepEqual((await saved()).terminal, { outcome: "completed", memory: "finished" });
  assert.equal(ctx.aborts, 0);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

for (const checkpoint of ["retained", "summarized", "without entry IDs"]) {
  test(`a nested result must reach an answered request across a checkpoint (${checkpoint})`, async () => {
    const { pi, ctx, branch, record, saved, edit } = await nestedSpawn("host");
    const [[first], [second]] = pi.sent;
    await record(first);
    await record(second);
    const result = branch.at(-1);

    // Even a saved assistant error is not evidence that the model received its input.
    await requestContext(pi, ctx.context);
    const failed = { ...assistant([], "error"), errorMessage: "unavailable" };
    await record(failed);
    await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message: failed, toolResults: [] }, ctx.context);
    assert.deepEqual((await saved()).terminal, { outcome: "errored", diagnostic: "unavailable" });
    const unbound = checkpoint === "without entry IDs";
    if (!unbound) {
      edit(result, null);
      await sample(pi, ctx, [], "partial");
      assert.equal((await saved()).terminal, null);
    }

    const keep = checkpoint !== "summarized";
    const compactionEntry = {
      type: "compaction", id: "checkpoint", parentId: branch.at(-1).id, summary: "partial work", tokensBefore: 12,
      firstKeptEntryId: keep ? branch[0].id : "checkpoint",
    };
    branch.push(compactionEntry);
    await pi.emit("session_compact", {
      type: "session_compact", compactionEntry, fromExtension: false, reason: "manual", willRetry: false,
    }, ctx.context);
    if (unbound) {
      // Without bindings, replay uses the saved copy rather than the editable Pi entry.
      delete branch.at(-1).data.replacementEntryIds;
      edit(result, null);
      await pi.emit("session_tree", { type: "session_tree" }, ctx.context);
    } else {
      edit(result, { content: result.content });
    }
    const final = await sample(pi, ctx, [], "finished");
    assert.equal(contents(final.context.filter(m => m.role === "custom")).includes(second.content), keep);
    assert.deepEqual((await saved()).terminal, keep ? { outcome: "completed", memory: "finished" } : null);
    assert.equal(ctx.aborts, 0);
    await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
  });
}

test("resume only recovers missing arrivals, even before a request commits the recorded ones", async () => {
  const sessionFile = join(await mkdtemp(join(tmpdir(), "pi-spine-arrived-")), "parent.jsonl");
  const open = async (prefix) => {
    const pi = mockPi();
    const branch = recordBranch(pi);
    branch.push(...prefix);
    const ctx = extensionContext("pi-arrived", { sessionFile, branch });
    ctx.context.hasUI = false;
    pi.api.exec = async (_command, args) => childReply(args, "done");
    createPiExtension()(pi.api);
    await pi.emit("session_start", { type: "session_start", reason: "resume" }, ctx.context);
    return { pi, ctx, branch };
  };
  const live = await open([]);
  await live.pi.emit("message_end", { type: "message_end", message: user("request") }, live.ctx.context);
  await sample(live.pi, live.ctx, [{ id: "spawn", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => live.pi.sent.length === 2);
  const [[first], [second]] = live.pi.sent;
  await live.pi.emit("message_end", { type: "message_end", message: first }, live.ctx.context);
  await live.pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, live.ctx.context);

  const resumed = await open(live.branch);
  await until(() => resumed.pi.sent.some(([m]) => m.details.arrival.producer.join(".") === second.details.arrival.producer.join(".")));
  for (const [message] of resumed.pi.sent) {
    await resumed.pi.emit("message_end", { type: "message_end", message }, resumed.ctx.context);
  }
  assert.deepEqual(resumed.pi.sent.map(([m]) => m.details.arrival.producer), [second.details.arrival.producer]);
  await resumed.pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, resumed.ctx.context);

  const again = await open(resumed.branch);
  await sample(again.pi, again.ctx, [], "both in");
  assert.equal(again.ctx.aborts, 0);
  assert.deepEqual(again.pi.sent, []);
  await again.pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, again.ctx.context);
});

test("reload hands off pending children without blocking shutdown or reading unfinished sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spine-spawn-restart-"));
  const sessionFile = join(dir, "parent.jsonl");
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext("pi-restart", { sessionFile, branch });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let started = 0;
  pi.api.exec = async () => {
    started += 1;
    return held;
  };
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn-1", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => started === 2);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx.context);

  const restarted = mockPi();
  restarted.api.exec = async () => {
    throw new Error("recovery must not rerun a child");
  };
  const headless = extensionContext("pi-restart", { sessionFile, branch });
  headless.context.hasUI = false;
  createPiExtension()(restarted.api);
  await restarted.emit("session_start", { type: "session_start", reason: "resume" }, headless.context);
  assert.equal(restarted.sent.length, 0);
  const origin = branch.find((entry) => entry.message?.content?.[0]?.id === "spawn-1").id;
  const alpha = childSessionPath({ parentSessionId: "pi-restart", parentSessionFile: sessionFile }, { origin, producer: [1, 1] });
  await appendChildEntries(alpha, [assistant([{ type: "text", text: "alpha memory" }], "stop")]);
  release({ stdout: "", stderr: "", code: 0, killed: false });
  await until(() => restarted.sent.length === 2);
  const byProducer = Object.fromEntries(restarted.sent.map(([message, options]) => [message.details.arrival.producer.join("."), [message.details.arrival, options]]));
  assert.deepEqual(byProducer["1.1"], [{ producer: [1, 1], outcome: "completed", memory: "alpha memory" }, { triggerTurn: false }]);
  assert.equal(byProducer["1.2"][0].outcome, "aborted");
  assert.match(byProducer["1.2"][0].diagnostic, /restarted before this child returned/);
  assert.equal(pi.sent.length, 0);
  assert.equal(headless.aborts, 0);
});

test("enableSpawn: false keeps serial work, refuses Spawn and still opens a tree that spawned", async () => {
  const sessionFile = join(await mkdtemp(join(tmpdir(), "pi-spine-serial-")), "parent.jsonl");
  let saved = [];
  let ran = 0;
  let dialogs = 0;
  async function open(options, reason) {
    const pi = mockPi();
    const branch = recordBranch(pi);
    branch.push(...saved);
    saved = branch;
    pi.api.exec = async (_command, args) => {
      ran += 1;
      return args.at(-1).includes("You are: alpha") ? childReply(args, "alpha memory") : childEnded(args, assistant([], "aborted"));
    };
    const ctx = extensionContext("pi-serial", {
      sessionFile, branch,
      select: async () => { dialogs += 1; return "Abandon"; },
    });
    ctx.context.hasUI = options !== undefined;
    createPiExtension(options)(pi.api);
    await pi.emit("session_start", { type: "session_start", reason }, ctx.context);
    const systemPromptOptions = {};
    await pi.emit("before_agent_start", { type: "before_agent_start", systemPromptOptions }, ctx.context);
    return { pi, ctx, prompt: systemPromptOptions.appendSystemPrompt };
  }
  const spawn = (id) => ({ id, name: "spine_spawn", input: { tasks: SPAWN_TASKS } });
  const deliver = async ({ pi, ctx }) => {
    await until(() => pi.sent.length === 2);
    for (const [message] of pi.sent) await pi.emit("message_end", { type: "message_end", message }, ctx.context);
  };
  const quit = ({ pi, ctx }) => pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);

  const first = await open(undefined, "new");
  await first.pi.emit("message_end", { type: "message_end", message: user("request") }, first.ctx.context);
  await sample(first.pi, first.ctx, [{ id: "open-1", name: "spine_open", input: { goal: "work" } }]);
  await sample(first.pi, first.ctx, [spawn("spawn-1")]);
  await until(() => first.pi.sent.length === 2);
  await quit(first);

  const serial = await open({ enableSpawn: false }, "resume");
  assert.deepEqual([...serial.pi.tools.keys()].sort(), ["spine_close", "spine_next", "spine_open"]);
  assert.doesNotMatch(serial.prompt, /spawn/i);
  assert.match(serial.prompt, /spine_open/);
  assert.match(first.prompt, /spine_spawn/);
  await deliver(serial);
  assert.deepEqual(serial.pi.sent.map(([message]) => message.details.arrival.outcome).sort(), ["aborted", "completed"]);
  const refused = await sample(serial.pi, serial.ctx, [spawn("spawn-2")]);
  assert.equal(refused.admissions[0].block, true);
  assert.match(refused.admissions[0].reason, /spine_spawn is disabled/);
  await sample(serial.pi, serial.ctx, [{ id: "next-1", name: "spine_next", input: { memory: "first", goal: "second" } }]);
  const closed = await sample(serial.pi, serial.ctx, [{ id: "close-1", name: "spine_close", input: { memory: "second" } }]);
  assert.equal(closed.admissions[0], undefined);
  assert.equal(serial.ctx.aborts, 0);
  assert.equal(dialogs, 0);
  assert.equal(ran, 2);
  await quit(serial);

  const again = await open(undefined, "resume");
  assert.equal(again.prompt, first.prompt);
  const accepted = await sample(again.pi, again.ctx, [spawn("spawn-3")]);
  assert.equal(accepted.admissions[0], undefined);
  await until(() => again.pi.sent.length === 2);
  assert.equal(ran, 4);
  assert.equal(again.ctx.aborts, 0);
  await quit(again);
});

test("restart asks about failed children and wakes the parent only for a child that ran again", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spine-spawn-continue-"));
  const sessionFile = join(dir, "parent.jsonl");
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext("pi-continue", { sessionFile, branch });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let started = 0;
  pi.api.exec = async () => {
    started += 1;
    return held;
  };
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  const tasks = [...SPAWN_TASKS, { summary: "gamma", prompt: "do gamma work" }];
  await sample(pi, ctx, [{ id: "spawn-1", name: "spine_spawn", input: { tasks } }]);
  await until(() => started === 3);
  const origin = branch.find((entry) => entry.message?.content?.[0]?.id === "spawn-1").id;
  const scope = { parentSessionId: "pi-continue", parentSessionFile: sessionFile };
  await appendChildEntries(childSessionPath(scope, { origin, producer: [1, 1] }), [assistant([{ type: "text", text: "alpha memory" }], "stop")]);
  const broken = childSessionPath(scope, { origin, producer: [1, 3] });
  await appendChildEntries(broken, [assistant([], "aborted")]);
  SessionManager.open(broken).appendCustomEntry("spine.archive.v1", {});
  const closing = pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
  release({ stdout: "", stderr: "", code: 0, killed: false });
  await closing;

  const restarted = mockPi();
  const continuedPrompts = [];
  restarted.api.exec = async (_command, args) => {
    continuedPrompts.push(args.at(-1));
    return childReply(args, "beta memory");
  };
  const asked = [];
  const ui = extensionContext("pi-continue", {
    sessionFile,
    branch,
    select: async (_title, choices) => {
      asked.push(choices);
      return choices.includes("Continue") ? "Continue" : "Abandon";
    },
    input: async () => "",
  });
  createPiExtension()(restarted.api);
  await restarted.emit("session_start", { type: "session_start", reason: "resume" }, ui.context);
  await until(() => restarted.sent.length === 3);
  const byProducer = Object.fromEntries(restarted.sent.map(([message, options]) => [message.details.arrival.producer.join("."), [message.details.arrival, options]]));
  // Read back from its record: no run, no wake.
  assert.deepEqual(byProducer["1.1"], [{ producer: [1, 1], outcome: "completed", memory: "alpha memory" }, { triggerTurn: false }]);
  // No birth prefix for Retry, and the unreadable record cannot be continued.
  assert.deepEqual(asked.map(choices => [...choices].sort()).sort(), [["Abandon"], ["Abandon", "Continue"]]);
  assert.equal(byProducer["1.3"][0].outcome, "errored");
  assert.equal(byProducer["1.3"][1].triggerTurn, false);
  // Continued: it ran again, and its arrival starts the parent's next turn.
  assert.equal(continuedPrompts.length, 1);
  assert.match(continuedPrompts[0], /^- alpha$/m);
  assert.match(continuedPrompts[0], /^- gamma$/m);
  assert.equal(byProducer["1.2"][0].outcome, "completed");
  assert.equal(byProducer["1.2"][0].memory, "beta memory");
  assert.deepEqual(byProducer["1.2"][1], { triggerTurn: true });
});

test("Continue restores the original group including a joined namesake; input alone is not a run", async () => {
  const sessionFile = join(await mkdtemp(join(tmpdir(), "pi-spine-peers-")), "parent.jsonl");
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext("peers", { sessionFile, branch });
  const tasks = SPAWN_TASKS.map(task => ({ ...task, summary: "same" }));
  pi.api.exec = async (_command, args) => {
    if (args.at(-1).includes("do alpha work")) return childReply(args, "first");
    throw new Error("failed before assignment");
  };
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn", name: "spine_spawn", input: { tasks } }]);
  await until(() => pi.sent.length === 2);
  const [first] = pi.sent.find(([m]) => m.details.arrival.memory === "first");
  await pi.emit("message_end", { type: "message_end", message: first }, ctx.context);
  await sample(pi, ctx, [], "received first");
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);

  const resumed = mockPi();
  const choices = ["Continue", "Abandon"];
  const ui = extensionContext("peers", { sessionFile, branch, select: async () => choices.shift(), input: async () => "" });
  const prompts = [];
  resumed.api.exec = async (_command, args) => {
    prompts.push(args.at(-1));
    await appendChildEntries(args[args.indexOf("--session") + 1], [user(args.at(-1))]);
    throw new Error("interrupted before sampling");
  };
  createPiExtension()(resumed.api);
  await resumed.emit("session_start", { type: "session_start", reason: "resume" }, ui.context);
  await until(() => resumed.sent.length === 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^You are: same \(1\.2\)$/m);
  assert.match(prompts[0], /^- same \(1\.1\)$/m);
  assert.doesNotMatch(prompts[0], /do alpha work/);
  assert.match(prompts[0], /do beta work/);
  assert.equal(resumed.sent[0][1].triggerTurn, false);
  assert.deepEqual(resumed.sent[0][0].details.arrival.producer, [1, 2]);
  await resumed.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.context);
});

test("a saved assignment is not reissued, and requesting Continue alone cannot wake the parent", async () => {
  const sessionFile = join(await mkdtemp(join(tmpdir(), "pi-spine-continue-")), "parent.jsonl");
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext("parent", { sessionFile, branch });
  let alpha;
  pi.api.exec = async (_command, args) => {
    const exit = await childEnded(args, { ...assistant([], "error"), errorMessage: "first model failed" });
    if (args.at(-1).includes("do alpha work")) {
      const child = SessionManager.open(args[args.indexOf("--session") + 1]);
      alpha = { child, assignmentId: child.getBranch().at(-2).id };
    }
    return exit;
  };
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => pi.sent.length === 2);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);

  const restarted = mockPi();
  const seen = new Map();
  const launches = [];
  const prompts = [];
  const guidance = [];
  const ui = extensionContext("parent", {
    sessionFile, branch,
    select: async (title, choices) => {
      const id = title.match(/1\.\d+/)[0];
      if ((seen.get(id) ?? 0) >= 2 || !choices.includes("Continue")) return "Abandon";
      if (id === "1.1" && !seen.has(id)) alpha.child.appendContextEdit(alpha.assignmentId, null);
      seen.set(id, (seen.get(id) ?? 0) + 1);
      return "Continue";
    },
    input: async title => {
      guidance.push(title);
      return "only finish what remains";
    },
  });
  restarted.api.exec = async (_command, args) => {
    prompts.push(args.at(-1));
    return childReply(args, "continued");
  };
  createPiExtension({
    childInvocation: ({ producer, sessionId }) => {
      launches.push({ producer, sessionId });
      if (producer === "1.2" || seen.get(producer) === 1) throw new Error("launcher unavailable");
      alpha.child.appendContextEdit(alpha.assignmentId, { content: "revised task" });
      return { command: "fixture" };
    },
  })(restarted.api);
  await restarted.emit("session_start", { type: "session_start", reason: "resume" }, ui.context);
  await until(() => restarted.sent.length === 2);
  const outcomes = restarted.sent.map(([m, opts]) => [m.details.arrival.producer.join("."), m.details.arrival.outcome, opts.triggerTurn]).sort();
  assert.deepEqual(outcomes, [["1.1", "completed", true], ["1.2", "errored", false]]);
  const failure = restarted.sent.find(([m]) => m.details.arrival.outcome === "errored")[0].details.arrival;
  assert.match(failure.diagnostic, /first model failed/);
  assert.match(failure.diagnostic, /launcher unavailable/);
  assert.equal(launches.length, 4);
  assert.equal(new Set(launches.map(call => call.sessionId)).size, 2);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /only finish what remains/);
  assert.doesNotMatch(prompts[0], /do alpha work/);
  assert.equal(guidance.length, 4);
  assert.equal(guidance.filter(title => /assignment.*absent/i.test(title)).length, 2);
  assert.ok(guidance.every(title => !title.includes("do alpha work")));
  assert.ok(ui.notifications.some(([message]) => /1\.1.*edited assignment/i.test(message)));
  await restarted.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ui.context);
});

test("a failed Continue cannot take its result or its primary diagnostic from a previous run", async () => {
  const pi = mockPi();
  const branch = recordBranch(pi);
  const sessionFile = join(await mkdtemp(join(tmpdir(), "pi-spine-diagnostic-")), "parent.jsonl");
  const previous = "saved failure: " + "x".repeat(5000);
  const questions = new Map();
  const firstQuestions = [];
  const ctx = extensionContext("diagnostic", {
    sessionFile, branch,
    select: async (title) => {
      const id = title.match(/1\.\d+/)[0];
      const prior = questions.get(id);
      if (!prior) firstQuestions.push(title);
      questions.set(id, title);
      if (prior && id === "1.2") throw new Error("dialog failed: " + "x".repeat(5000));
      return prior ? "Abandon" : "Continue";
    },
    input: async () => "",
  });
  createPiExtension({
    childInvocation: async ({ mode, producer, sessionPath }) => {
      if (mode === "continue" && producer === "1.2") {
        // The child file may advance while the parent is still preparing Continue.
        await appendChildEntries(sessionPath, [assistant([{ type: "text", text: "older reply" }], "stop")]);
      }
      return { command: mode === "initial" ? "initial" : producer };
    },
  })(pi.api);
  pi.api.exec = async (command, args) => {
    if (command === "initial") {
      return childEnded(args, { ...assistant([], "error"), errorMessage: previous },
        { stderr: "initial process failed", code: 1 });
    }
    if (command === "1.1") throw new Error("dispatch failed: rejection");
    // Work on a side branch cannot turn the earlier reply into this execution's result.
    const child = SessionManager.open(args[args.indexOf("--session") + 1]);
    const previousLeaf = child.getLeafId();
    child.appendMessage(assistant([{ type: "text", text: "unselected" }], "stop"));
    child.branch(previousLeaf);
    child.appendCustomEntry("fixture:branch", {});
    return { code: 1, stdout: "", stderr: "dispatch failed: exit" };
  };
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => pi.sent.length === 2);
  assert.equal(firstQuestions.length, 2);
  for (const title of firstQuestions) assert.match(title, /initial process failed/);
  for (const [id, cause] of [["1.1", "rejection"], ["1.2", "exit"]]) {
    const detail = "dispatch failed: " + cause;
    assert.ok(questions.get(id).includes(detail));
    const result = pi.sent.map(([m]) => m.details.arrival).find(a => a.producer.join(".") === id);
    assert.equal(result.outcome, "errored");
    assert.ok(result.diagnostic.includes(detail));
    if (id === "1.1") assert.match(result.diagnostic, /saved failure/);
    else assert.match(result.diagnostic, /dialog failed/);
    assert.equal(result.memory, undefined);
  }
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

test("failed launchers leave valid fresh sessions available to Continue, with one dialog at a time", async () => {
  const sessionFile = join(await mkdtemp(join(tmpdir(), "pi-spine-setup-")), "parent.jsonl");
  const pi = mockPi();
  const branch = recordBranch(pi);
  const attempts = new Map();
  const dialogs = [];
  const failures = [];
  const ctx = extensionContext("setup", {
    sessionFile, branch,
    select: async (title, choices) => {
      failures.push(title);
      dialogs.push(choices);
      return dialogs.length <= 3 && choices.includes("Continue") ? "Continue" : "Abandon";
    },
    input: async () => {
      await until(() => attempts.size === SPAWN_TASKS.length);
      await new Promise(resolve => setImmediate(resolve));
      dialogs.push("guidance");
      return "";
    },
  });
  createPiExtension({
    childInvocation: ({ mode, producer, sessionId }) => {
      if (mode === "initial") {
        attempts.set(producer, sessionId);
        throw new Error(producer === "1.1" ? "" : "   ");
      }
      if (attempts.get(producer) !== sessionId) throw new Error("changed session");
      return { command: "fixture" };
    },
  })(pi.api);
  pi.api.exec = async (_command, args) => childReply(args, "done");
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => pi.sent.length === 2);
  const options = ["Continue", "Retry", "Abandon"];
  assert.deepEqual(dialogs, [options, "guidance", options, "guidance"]);
  for (const title of failures) assert.match(title, /prepar.*launch/i);
  assert.ok(pi.sent.every(([m, opts]) => m.details.arrival.memory === "done" && opts.triggerTurn));
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

test("Retry retains guidance; an unreadable result is not a failure to launch", async () => {
  const sessionFile = join(await mkdtemp(join(tmpdir(), "pi-spine-retry-")), "parent.jsonl");
  const pi = mockPi();
  const branch = recordBranch(pi);
  const questions = [];
  const guidance = "try a different approach: " + "read the notes; ".repeat(300) + "do not repeat the first step";
  const ctx = extensionContext("retry", {
    sessionFile, branch,
    select: async (title, choices) => {
      questions.push({ title, choices });
      return questions.length === 1 && choices.includes("Retry") ? "Retry" : "Abandon";
    },
    input: async () => guidance,
  });
  const attempts = new Map();
  pi.api.exec = async (_cmd, args) => {
    const path = args[args.indexOf("--session") + 1];
    attempts.set(path, args.at(-1));
    if (args.at(-1).includes("do beta work") || path.includes(".attempt-")) return childReply(args, "done");
    const result = await childEnded(args, assistant([], "aborted"));
    SessionManager.open(path).appendCustomEntry("spine.archive.v1", {});
    return { ...result, stderr: "late process failure", code: 1 };
  };
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => pi.sent.length === 2);
  assert.equal(questions.length, 1);
  assert.deepEqual(questions[0].choices, ["Retry", "Abandon"]);
  assert.match(questions[0].title, /late process failure/);
  assert.match(questions[0].title, /archive/i);
  assert.equal(attempts.size, 3);
  const retry = [...attempts.values()].find(prompt => prompt.includes("try a different approach"));
  assert.match(retry, /do alpha work/);
  assert.match(retry, /- beta/);
  assert.ok(retry.includes(guidance));
  assert.ok(pi.sent.every(([m]) => m.details.arrival.memory === "done"));
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

for (const saved of [true, false]) test(
  `Retry can rediscover the right session after a failed write and lookup (new file saved: ${saved})`,
  async t => {
    const dir = await mkdtemp(join(tmpdir(), "pi-spine-blocked-"));
    const pi = mockPi();
    const branch = recordBranch(pi);
    const offered = [];
    const ctx = extensionContext("blocked", {
      sessionFile: join(dir, "parent.jsonl"), branch,
      select: async (_title, choices) => {
        offered.push(choices);
        return ["Retry", "Retry", "Continue"][offered.length - 1] ?? "Abandon";
      },
      input: async () => "",
    });

    // Both retries report write failures. Only the first lookup fails.
    const { writeFile, readdir } = fs;
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    t.mock.method(fs, "writeFile", async (path, ...args) => {
      if (typeof path !== "string" || !path.startsWith(dir) || !path.includes(".attempt-")) return writeFile(path, ...args);
      if (saved && offered.length === 1) await writeFile(path, ...args);
      throw new Error("write failed");
    });
    t.mock.method(fs, "readdir", async (path, ...args) => {
      if (typeof path === "string" && path.startsWith(dir) && offered.length === 1) throw new Error("listing failed");
      return readdir(path, ...args);
    });
    syncBuiltinESMExports();

    const launches = [];
    createPiExtension({
      childInvocation: child => {
        if (child.producer === "1.1") launches.push([child.mode, child.attempt]);
        return { command: "fixture" };
      },
    })(pi.api);
    pi.api.exec = async (_cmd, args) => !offered.length && args.at(-1).includes("do alpha work")
      ? childEnded(args, assistant([], "aborted")) : childReply(args, "done");
    await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
    await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
    await sample(pi, ctx, [{ id: "spawn", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
    await until(() => pi.sent.length === 2);
    const choices = ["Continue", "Retry", "Abandon"];
    assert.deepEqual(offered, [choices, ["Retry", "Abandon"], choices]);
    assert.deepEqual(launches, [["initial", 0], ["continue", saved ? 1 : 0]]);
    assert.ok(pi.sent.every(([m, opts]) => m.details.arrival.memory === "done" && opts.triggerTurn));
    await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
  },
);

for (const abort of ["resolve", "reject"]) test(`Stop during a dialog cancels queued choices (${abort} on abort)`, async () => {
  const sessionFile = join(await mkdtemp(join(tmpdir(), "pi-spine-stop-dialog-")), "parent.jsonl");
  const pi = mockPi();
  const branch = recordBranch(pi);
  let questions = 0;
  const ctx = extensionContext("pending-dialog", {
    sessionFile, branch,
    select: (_title, _choices, { signal }) => new Promise((resolve, reject) => {
      questions++;
      signal.addEventListener("abort", () => abort === "resolve" ? resolve() : reject(signal.reason), { once: true });
    }),
  });
  // Fail both synchronously so the second decision is queued behind the first.
  ctx.context.sessionManager.getBranch = id => id === undefined ? branch : [];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("agent_start", { type: "agent_start" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => questions > 0);
  await pi.emit("agent_settled", { type: "agent_settled", aborted: true }, ctx.context);
  await until(() => pi.sent.length === 2);
  assert.equal(questions, 1);
  for (const [message, options] of pi.sent) {
    assert.equal(message.details.arrival.outcome, "aborted");
    assert.match(message.details.arrival.diagnostic, /birth context/);
    assert.equal(options.triggerTurn, false);
  }
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

test("Stop cancels running children; their aborted arrivals do not wake the agent", async () => {
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext("pi-stop", { sessionFile: join(await mkdtemp(join(tmpdir(), "pi-spine-stop-")), "parent.jsonl"), branch });
  // Like pi.exec, an already-aborted signal kills at once.
  pi.api.exec = (_command, _args, options) => new Promise((resolve) => {
    const killed = () => resolve({ stdout: "", stderr: "terminated", code: 143, killed: true });
    if (options.signal.aborted) killed();
    else options.signal.addEventListener("abort", killed, { once: true });
  });
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn-1", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  assert.equal(pi.sent.length, 0);
  await pi.emit("agent_settled", { type: "agent_settled", aborted: true }, ctx.context);
  await until(() => pi.sent.length === 2);
  for (const [message, options] of pi.sent) {
    assert.equal(message.details.arrival.outcome, "aborted");
    assert.deepEqual(options, { triggerTurn: false });
  }
});

for (const beside of ["alone", "beside a refused call"]) test(`a rewritten Spawn call neither cancels the children nor repeats their tasks (${beside})`, async () => {
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext(`pi-rewritten-spawn-${beside.length}`, { sessionFile: join(await mkdtemp(join(tmpdir(), "pi-rewritten-spawn-")), "parent.jsonl"), branch });
  const children = [];
  pi.api.exec = (_command, args, { signal }) => new Promise((resolve) => {
    children.push({ signal, reply: async (text) => resolve(await childReply(args, text)) });
  });
  let rewrite = null;
  pi.api.on("context", (event) => void (event.messages = event.messages.map((message) => {
    if (rewrite === null || !JSON.stringify(message).includes('"spawn-1"')) return message;
    const { spineMessageId, ...rest } = JSON.parse(JSON.stringify(message)
      .replaceAll(/alpha|beta/g, "MASKED").replaceAll('"spawn-1"', rewrite === "rebuild" ? '"other"' : '"spawn-1"'));
    return rewrite === "mask" ? { ...rest, spineMessageId } : { ...rest, timestamp: 9_000_000_000_000 };
  })));
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  const refused = beside === "alone" ? [] : [{ id: "refused", name: "spine_close", input: { memory: "WRONG" } }];
  const { admissions } = await sample(pi, ctx, [...refused, { id: "spawn-1", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  assert.deepEqual(admissions.map((admission) => admission?.block === true), [...refused.map(() => true), false]);
  await until(() => children.length === 2);
  let written = [];
  const births = async (how) => {
    rewrite = how;
    const { messages } = await requestContext(pi, ctx.context);
    const reply = assistant([{ type: "text", text: "ok" }], "stop");
    await pi.emit("message_end", { type: "message_end", message: reply }, ctx.context);
    await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message: reply, toolResults: [] }, ctx.context);
    written = messages.filter((message) => message.customType === "spine.birth").map((message) => message.content);
    return JSON.stringify(messages);
  };
  const plain = await births(null);
  for (const [task, { summary }] of SPAWN_TASKS.entries()) {
    assert.ok(plain.includes(summary));
    assert.ok(written[task]?.includes(summary), written[task]);
  }
  for (const how of ["mask", "rebuild"]) {
    const sent = await births(how);
    for (const { summary } of SPAWN_TASKS) assert.equal(sent.includes(summary), false, `${how}: ${summary}`);
    assert.match(sent, /MASKED/);
  }
  assert.equal(ctx.aborts, 0);
  assert.deepEqual(children.map((child) => child.signal.aborted), [false, false]);
  for (const [index, child] of children.entries()) {
    await child.reply(`memory ${index}`);
    await until(() => pi.sent.length === index + 1);
    assert.deepEqual(pi.sent[index][1], { triggerTurn: true });
  }
});

test("the same birth id on two Pi tree branches names two children", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spine-spawn-branches-"));
  const sessionFile = join(dir, "parent.jsonl");
  const tasks = (tag) => [{ summary: `${tag}1`, prompt: `${tag} first` }, { summary: `${tag}2`, prompt: `${tag} second` }];
  const exec = async (_command, args) => childReply(args, args.at(-1).includes("You are: A") ? "A result" : "B result");
  async function open(prefix) {
    const pi = mockPi();
    const branch = recordBranch(pi);
    branch.push(...structuredClone(prefix));
    const ctx = extensionContext("pi-branches", { sessionFile, branch });
    pi.api.exec = exec;
    createPiExtension()(pi.api);
    await pi.emit("session_start", { type: "session_start", reason: "resume" }, ctx.context);
    return { pi, ctx, branch };
  }
  const a = await open([]);
  await a.pi.emit("message_end", { type: "message_end", message: user("base") }, a.ctx.context);
  const base = structuredClone(a.branch);
  await sample(a.pi, a.ctx, [{ id: "spawn-A", name: "spine_spawn", input: { tasks: tasks("A") } }]);
  await until(() => a.pi.sent.length === 2);
  const branchA = structuredClone(a.branch);
  await a.pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, a.ctx.context);

  // Branch B continues the same session from before A's Spawn; its births are 1.1 and 1.2 too.
  const b = await open(base);
  await sample(b.pi, b.ctx, [{ id: "spawn-B", name: "spine_spawn", input: { tasks: tasks("B") } }]);
  await until(() => b.pi.sent.length === 2);
  await b.pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, b.ctx.context);

  // Back on A, recovery reads A's children, not B's.
  const resumed = await open(branchA);
  await until(() => resumed.pi.sent.length === 2);
  assert.deepEqual(resumed.pi.sent.map(([message]) => message.details.arrival.memory), ["A result", "A result"]);
});

test("a spawned child inherits its parent's unarrived births as context, not as its own children", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spine-spawn-inherit-"));
  const parent = mockPi();
  const parentBranch = recordBranch(parent);
  const parentCtx = extensionContext("pi-inherit", { sessionFile: join(dir, "parent.jsonl"), branch: parentBranch });
  const runs = [];
  parent.api.exec = (_command, args) => new Promise((resolve) => runs.push({ resolve, args }));
  createPiExtension()(parent.api);
  await parent.emit("session_start", { type: "session_start", reason: "new" }, parentCtx.context);
  await parent.emit("message_end", { type: "message_end", message: user("request") }, parentCtx.context);
  await sample(parent, parentCtx, [{ id: "spawn-1", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => runs.length === 2);
  // A second Spawn while the first two children run: its children see 1.1 and 1.2 unarrived.
  await sample(parent, parentCtx, [{ id: "spawn-2", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => runs.length === 4);

  const childPath = runs[2].args[runs[2].args.indexOf("--session") + 1];
  const entries = (await readFile(childPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const child = mockPi();
  child.setChildFlag(true);
  child.api.exec = async () => {
    throw new Error("a child must not run its parent's children");
  };
  const childBranch = recordBranch(child);
  childBranch.push(...entries.slice(1));
  const childCtx = extensionContext(entries[0].id, { sessionFile: childPath, branch: childBranch });
  childCtx.context.hasUI = false;
  createPiExtension()(child.api);
  await child.emit("session_start", { type: "session_start", reason: "new" }, childCtx.context);
  await child.emit("message_end", { type: "message_end", message: user("child assignment") }, childCtx.context);
  // Its settled run does not wait: 1.1 and 1.2 are its parent's to join.
  await sample(child, childCtx, [], "child memory");
  await child.emit("agent_settled", { type: "agent_settled", aborted: false }, childCtx.context);
  assert.equal(child.sent.length, 0);
  // The same child can spawn and join its own children; replay must still exclude 1.1 and 1.2.
  child.api.exec = async (_command, args) => childReply(args, "grandchild");
  await child.emit("message_end", { type: "message_end", message: user("more work") }, childCtx.context);
  await sample(child, childCtx, [{ id: "nested", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => child.sent.length === 2);
  for (const [message] of child.sent) {
    await child.emit("message_end", { type: "message_end", message }, childCtx.context);
  }
  await sample(child, childCtx, [], "joined both");
  await appendFile(childPath, childBranch.slice(entries[0].inheritedEntryCount).map(e => JSON.stringify(e) + "\n").join(""));
  assert.deepEqual((await readChildHistory(childPath)).end, {
    open: 0, terminal: { outcome: "completed", memory: "joined both" },
  });
  assert.equal(childCtx.aborts, 0);
  await child.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, childCtx.context);
  const closing = parent.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, parentCtx.context);
  for (const run of runs) run.resolve({ stdout: "", stderr: "stopped", code: 143, killed: true });
  await closing;
});

test("a child's end comes from its session; Pi's exit status only adds a diagnostic", async () => {
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext("pi-child-error", { sessionFile: join(await mkdtemp(join(tmpdir(), "pi-spine-error-")), "parent.jsonl"), branch });
  const forbidden = '403 {"error":{"message":"insufficient balance"}}';
  const tasks = [...SPAWN_TASKS, { summary: "gamma", prompt: "send a large reply" }];
  pi.api.exec = async (_command, args) => {
    const prompt = args.at(-1);
    if (prompt.includes("You are: alpha")) return childEnded(args, { ...assistant([], "error"), errorMessage: forbidden });
    const text = prompt.includes("You are: beta") ? "beta memory" : "x".repeat(32769);
    return childEnded(args, assistant([{ type: "text", text }], "stop"), { stderr: "late crash", code: 1 });
  };
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn-1", name: "spine_spawn", input: { tasks } }]);
  await until(() => pi.sent.length === 3);
  const arrivals = pi.sent.map(([message]) => message.details.arrival).sort((a, b) => a.producer.join(".").localeCompare(b.producer.join(".")));
  assert.deepEqual(arrivals.slice(0, 2).map(({ outcome, memory, diagnostic }) => [outcome, memory, diagnostic]), [
    ["errored", undefined, forbidden],
    ["completed", "beta memory", "late crash"],
  ]);
  assert.equal(arrivals[2].outcome, "errored");
  assert.equal(arrivals[2].memory, undefined);
  assert.match(arrivals[2].diagnostic, /exceeds/);
  assert.match(arrivals[2].diagnostic, /late crash/);
});

async function runningChildren(hasUI, { child = false } = {}) {
  const pi = mockPi();
  pi.setChildFlag(child);
  const branch = recordBranch(pi);
  const ctx = extensionContext("pi-stop-boundary", { sessionFile: join(await mkdtemp(join(tmpdir(), "pi-spine-stop-")), "parent.jsonl"), branch });
  const gates = [];
  ctx.context.hasUI = hasUI;
  ctx.context.isIdle = () => false;
  pi.api.exec = (_command, args, { signal }) => new Promise(resolve => gates.push({ resolve, args, signal }));
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("agent_start", { type: "agent_start" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => gates.length === 2);
  const beforeSettle = () => pi.emit("agent_before_settle", { type: "agent_before_settle", entries: [] }, ctx.context);
  const commitDrafts = entries => {
    for (const entry of entries) {
      branch.push({ ...entry, id: `e${recordedEntries++}`, parentId: branch.at(-1).id });
    }
  };
  return { pi, ctx, gates, beforeSettle, commitDrafts };
}

for (const { name, reason, child = false, hasUI = false, navigate = false } of [
  { name: "a quitting Spawn child", reason: "quit", child: true },
  { name: "a quitting parent", reason: "quit" },
  { name: "a quitting child after tree navigation", reason: "quit", child: true, navigate: true },
  { name: "a parent switching sessions in the UI", reason: "resume", hasUI: true },
]) {
  test(`${name} waits for cancelled writers`, async () => {
    const { pi, ctx, gates } = await runningChildren(hasUI, { child });
    if (navigate) await pi.emit("session_tree", { type: "session_tree" }, ctx.context);
    let exited = false;
    const closing = pi.emit("session_shutdown", { type: "session_shutdown", reason }, ctx.context)
      .then(() => { exited = true; });
    await until(() => gates.every(gate => gate.signal.aborted));
    gates[0].resolve(await childReply(gates[0].args, "saved"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(exited, false);
    gates[1].resolve(await childReply(gates[1].args, "last"));
    await closing;
    assert.deepEqual(pi.sent, []);
  });
}

test("an inactive extension drains writers left by the previous SDK instance without aborting its host", async () => {
  const { pi, ctx, gates } = await runningChildren(true);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx.context);
  const reloaded = mockPi();
  reloaded.api.events.on("spinetree:mode", query => { query.mode = "st"; });
  createPiExtension()(reloaded.api);
  await reloaded.emit("session_start", { type: "session_start", reason: "reload" }, ctx.context);

  const aborts = ctx.aborts;
  let exited = false;
  const closing = reloaded.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context)
    .then(() => { exited = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(exited, false);
  for (const gate of gates) gate.resolve(await childReply(gate.args, "saved"));
  await closing;
  assert.equal(ctx.aborts, aborts);
  assert.deepEqual(reloaded.sent, []);
});

test("a continued child recovers its own results before its first request, without starting another turn", async () => {
  const { pi, ctx, gates } = await runningChildren(false);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx.context);
  const child = mockPi();
  child.setChildFlag(true);
  createPiExtension()(child.api);
  ctx.context.isIdle = () => true;
  const atStartup = child.emit("session_start", { type: "session_start", reason: "startup" }, ctx.context)
    .then(() => child.sent.slice());

  // One writer finishes while the other is still saving its reply.
  gates[0].resolve(await childReply(gates[0].args, "early"));
  await until(() => child.sent.length === 1);
  gates[1].resolve(await childReply(gates[1].args, "late"));
  assert.deepEqual((await atStartup).map(([m, options]) => [m.details.arrival.memory, options.triggerTurn]),
    [["early", false], ["late", false]]);
  await child.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

/** Synchronize at the SDK handoff, not an assumed number of turns of the filesystem event loop. */
async function boundaryChildren(t, hasUI) {
  const starts = t.mock.method(SpawnChildren.prototype, "start");
  const fixture = await runningChildren(hasUI);
  const children = starts.mock.calls[0].this;
  return {
    ...fixture,
    async finish(gate, text) {
      const handed = children.next();
      gate.resolve(await childReply(gate.args, text));
      await handed;
    },
  };
}

test("replacing drafts and cancelling continuation leaves both results for the next request", async (t) => {
  const { pi, ctx, gates, beforeSettle, commitDrafts, finish } = await boundaryChildren(t, false);
  await requestContext(pi, ctx.context);
  for (const gate of gates) await finish(gate, "finished");
  const reply = assistant([{ type: "text", text: "waiting" }]);
  await pi.emit("message_end", { type: "message_end", message: reply }, ctx.context);
  const drafts = await pi.emit("turn_end", { type: "turn_end", message: reply, entries: [] }, ctx.context);
  assert.equal(drafts.entries.length, 2);
  // A later handler replaced the turn_end drafts with its own message.
  commitDrafts([{ type: "custom_message", customType: "other", content: "replacement", display: false }]);
  assert.deepEqual(await beforeSettle(), { continue: true });
  assert.deepEqual(pi.sent.map(([, options]) => options.triggerTurn), [false, false]);
  // Pi commits pending messages even if a later handler returns continue: false.
  commitDrafts(pi.sent.map(([message]) => ({ type: "custom_message", ...message })));
  ctx.context.isIdle = () => true;
  await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx.context);
  assert.equal(pi.sent.length, 2);
  const next = await requestContext(pi, ctx.context);
  assert.equal(contents(next.messages).filter(text => text.includes("<spine_arrival ")).length, 2);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

test("a headless run waits only after Pi has processed all other continuations", async () => {
  const { pi, ctx, gates, beforeSettle } = await runningChildren(false);
  // A later boundary handler can still request work. No child has finished.
  let phase = "before_settle";
  const waiting = beforeSettle().then(async result => {
    assert.equal(result, undefined);
    phase = "settling";
    ctx.context.isIdle = () => true;
    await pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx.context);
    phase = "settled";
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(phase, "settling");
  gates[0].resolve(await childReply(gates[0].args, "first"));
  await waiting;
  assert.equal(pi.sent.length, 1);
  assert.equal(pi.sent[0][1].triggerTurn, true);
  const closing = pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
  await until(() => gates[1].signal.aborted);
  gates[1].resolve({ stdout: "", stderr: "stopped", code: 143, killed: true });
  await closing;
  assert.equal(pi.sent.length, 1);
});

test("Stop saves only missing boundary results without waking the agent or steering the next run", async (t) => {
  const { pi, ctx, gates, beforeSettle, commitDrafts, finish } = await boundaryChildren(t, false);
  await finish(gates[0], "first");
  assert.deepEqual(await beforeSettle(), { continue: true });
  assert.equal(pi.sent.length, 1);
  commitDrafts([{ type: "custom_message", ...pi.sent[0][0] }]);
  await requestContext(pi, ctx.context);

  await finish(gates[1], "second");
  const reply = assistant([{ type: "text", text: "waiting" }]);
  await pi.emit("message_end", { type: "message_end", message: reply }, ctx.context);
  const dropped = await pi.emit("turn_end", { type: "turn_end", message: reply, entries: [] }, ctx.context);
  assert.equal(dropped.entries.length, 1);
  // Stop bypasses agent_before_settle and the second draft never reached the branch.
  ctx.context.isIdle = () => true;
  await pi.emit("agent_settled", { type: "agent_settled", aborted: true }, ctx.context);
  assert.equal(pi.sent.length, 2);
  assert.deepEqual(pi.sent[1][0].details.arrival, dropped.entries[0].details.arrival);
  assert.equal(pi.sent[1][1].triggerTurn, false);
  await pi.emit("message_end", { type: "message_end", message: pi.sent[1][0] }, ctx.context);
  const after = contents((await requestContext(pi, ctx.context)).messages);
  for (const id of ["1\\.1", "1\\.2"]) {
    const arrival = new RegExp(`<spine_arrival node_id="${id}" outcome="completed">`);
    assert.equal(after.filter(text => arrival.test(text)).length, 1);
  }
  assert.equal(ctx.aborts, 0);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

test("turn_end appends results beside other drafts, and only an unsampled result requests a continuation", async (t) => {
  const { pi, ctx, gates, beforeSettle, commitDrafts, finish } = await boundaryChildren(t, true);
  await requestContext(pi, ctx.context);
  for (const gate of gates) await finish(gate, "finished");
  const reply = assistant([{ type: "text", text: "waiting" }]);
  await pi.emit("message_end", { type: "message_end", message: reply }, ctx.context);
  const other = { type: "custom", customType: "other", data: {} };
  const result = await pi.emit("turn_end", { type: "turn_end", message: reply, entries: [other] }, ctx.context);
  assert.deepEqual(pi.sent, []);
  assert.deepEqual(result.entries[0], other);
  assert.equal(result.entries.length, 3);
  assert.ok(!result.continue);
  commitDrafts(result.entries);
  assert.deepEqual(await beforeSettle(), { continue: true });
  const next = await sample(pi, ctx, [], "done");
  assert.equal(contents(next.context).filter(text => text.includes("<spine_arrival ")).length, 2);
  assert.equal(await beforeSettle(), undefined);
  assert.equal(ctx.aborts, 0);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});

for (const failure of ["prefix", "transport"]) test(`fresh ${failure} failure wakes the parent and blocks compaction until receipt`, async () => {
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext("pi-reject", { sessionFile: join(await mkdtemp(join(tmpdir(), "pi-spine-reject-")), "parent.jsonl"), branch });
  if (failure === "prefix") ctx.context.sessionManager.getBranch = id => id === undefined ? branch : [];
  pi.api.exec = async () => {
    throw new Error("host transport failure");
  };
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "spawn-1", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }]);
  await until(() => pi.sent.length === 2);
  for (const [message, opts] of pi.sent) {
    assert.equal(message.details.arrival.outcome, "errored");
    assert.match(message.details.arrival.diagnostic, failure === "prefix" ? /birth context/ : /host transport failure/);
    assert.equal(opts.triggerTurn, true);
  }
  assert.equal(ctx.aborts, 0);

  const compact = await pi.emit("session_before_compact", { type: "session_before_compact" }, ctx.context);
  assert.deepEqual(compact, { cancel: true });
  assert.match(ctx.notifications.at(-1)[0], /compaction waits for spawned children 1\.1 \(alpha\), 1\.2 \(beta\)/);
});

test("Open and Next results carry the node they open, numbered as the core numbers it; a transition appends, the next completed sampling folds", async () => {
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext("pi-opened", { sessionFile: join(await mkdtemp(join(tmpdir(), "pi-spine-opened-")), "parent.jsonl"), branch });
  pi.api.exec = async () => {
    throw new Error("no children in this test");
  };
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  const descriptor = (id, summary, status = "opened") => `<spine_node id="${id}" summary="${summary}" status="${status}">\n</spine_node>`;
  const steps = [
    [{ id: "open-a", name: "spine_open", input: { goal: "A" } }],
    [{ id: "spawn-1", name: "spine_spawn", input: { tasks: SPAWN_TASKS } }],
    [{ id: "open-b", name: "spine_open", input: { goal: "B" } }],
    [{ id: "open-c", name: "spine_open", input: { goal: "C" } }],
    [{ id: "next-d", name: "spine_next", input: { memory: "memC", goal: "D" } }],
    [],
    [{ id: "close-d", name: "spine_close", input: { memory: "memD" } }],
    [],
    [],
  ];
  // contexts[i] is what sampling i was made after.
  const contexts = [];
  for (const calls of steps) contexts.push((await sample(pi, ctx, calls, calls.length === 0 ? "work" : undefined)).context);
  const texts = contexts.map(contents);
  // 1.1 holds the births 1.1.1 and 1.1.2, so B is 1.1.3; C, opened in B, is 1.1.3.1; D, after C, 1.1.3.2.
  assert.equal(texts[1].at(-1), `The node is open.\n\n${descriptor("1.1", "A")}`);
  assert.equal(texts[3].at(-1), `The node is open.\n\n${descriptor("1.1.3", "B")}`);
  assert.equal(texts[4].at(-1), `The node is open.\n\n${descriptor("1.1.3.1", "C")}`);
  assert.equal(texts[5].at(-1), `Node 1.1.3.1 is closed and its memory is recorded. The next node is open.\n\n${descriptor("1.1.3.2", "D")}`);
  // Only results carry an opened descriptor; no message of its own does.
  for (const context of contexts) {
    assert.deepEqual(context.filter((message) => message.role !== "toolResult" && contents([message])[0].includes('status="opened"')), []);
  }
  // Next and Close only append to the request before them.
  assert.deepEqual(contexts[5].slice(0, contexts[4].length), contexts[4]);
  assert.deepEqual(contexts[7].slice(0, contexts[6].length), contexts[6]);
  // The sampling after each folds the closed node: the requests agree up to
  // the node's start, where the core's closed descriptor, under the same id, begins.
  for (const [before, after, call, id, summary] of [[5, 6, "open-c", "1.1.3.1", "C"], [7, 8, "next-d", "1.1.3.2", "D"]]) {
    const start = contexts[before].findIndex((message) => message.role === "assistant" && message.content.some((part) => part.id === call));
    assert.ok(start > 0);
    assert.deepEqual(contexts[after].slice(0, start), contexts[before].slice(0, start));
    assert.equal(texts[after][start], descriptor(id, summary, "closed"));
  }
  assert.equal(ctx.aborts, 0);
});

test("a request that fails after a close is no answer: its retry still has the node as it was, the next completed one folds it, and a resume agrees", async () => {
  const sessionFile = join(await mkdtemp(join(tmpdir(), "pi-spine-retry-fold-")), "parent.jsonl");
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext("pi-retry-fold", { sessionFile, branch });
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "open-a", name: "spine_open", input: { goal: "A" } }]);
  await sample(pi, ctx, [], "a work");
  await sample(pi, ctx, [{ id: "close-a", name: "spine_close", input: { memory: "memA" } }]);
  // The request after the close fails in transport. Pi records an empty error
  // reply and ends the turn, then omits that reply and retries.
  const failed = await requestContext(pi, ctx.context);
  const error = { ...assistant([], "error"), errorMessage: "fetch failed" };
  await pi.emit("message_end", { type: "message_end", message: error }, ctx.context);
  await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message: error, toolResults: [] }, ctx.context);
  const errorEntry = branch.find((entry) => entry.message === undefined ? false : entry.message.stopReason === "error");
  branch.push({ type: "context_edit", id: "omit-error", parentId: branch.at(-1).id, timestamp: "9", targetId: errorEntry.id, replacement: null });
  const closed = `<spine_node id="1.1" summary="A" status="closed">\n</spine_node>`;
  // The retry is the failed request again: node 1.1 as it was, its close result last.
  const retry = await sample(pi, ctx, [], "done");
  assert.deepEqual(retry.context, failed.messages);
  assert.equal(contents(retry.context).includes(closed), false);
  assert.match(contents(retry.context).at(-1), /Node 1\.1 is closed/);
  // The retry completed, so the request after it has 1.1 folded.
  const after = await requestContext(pi, ctx.context);
  assert.equal(contents(after.messages).includes(closed), true);
  assert.equal(contents(after.messages).some((text) => text.includes("Node 1.1 is closed")), false);
  assert.equal(ctx.aborts, 0);
  await cancelTurn(pi, ctx);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);

  const resumed = mockPi();
  const resumedCtx = extensionContext("pi-retry-fold", { sessionFile, branch });
  createPiExtension()(resumed.api);
  await resumed.emit("session_start", { type: "session_start", reason: "resume" }, resumedCtx.context);
  const replayed = await requestContext(resumed, resumedCtx.context);
  assert.deepEqual(replayed.messages, after.messages);
  assert.equal(resumedCtx.aborts, 0);
});

test("a response whose tool the user stopped after a close keeps its reasoning while the node shows as it was, and loses it at the fold", async () => {
  const pi = mockPi();
  const branch = recordBranch(pi);
  const ctx = extensionContext("pi-stop-fold", { sessionFile: join(await mkdtemp(join(tmpdir(), "pi-spine-stop-fold-")), "parent.jsonl"), branch });
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "open-a", name: "spine_open", input: { goal: "A" } }]);
  await sample(pi, ctx, [{ id: "close-a", name: "spine_close", input: { memory: "memA" } }]);
  // The response after the close streams to its end (toolUse); the user stops
  // its bash call while it runs, so the sampling is cancelled. Pi keeps the
  // response and sends it in the next request.
  await requestContext(pi, ctx.context);
  const call = assistant([
    { type: "thinking", thinking: "check the listing", thinkingSignature: "sig" },
    { type: "toolCall", id: "bash-1", name: "bash", arguments: { command: "ls" } },
  ], "toolUse");
  await pi.emit("message_end", { type: "message_end", message: call }, ctx.context);
  await pi.emit("tool_call", { type: "tool_call", toolCallId: "bash-1", toolName: "bash", input: { command: "ls" } }, ctx.context);
  const stop = new AbortController();
  stop.abort();
  ctx.context.signal = stop.signal;
  const stopped = { content: [{ type: "text", text: "Command aborted" }], details: {}, isError: true };
  await pi.emit("tool_result", { type: "tool_result", toolCallId: "bash-1", toolName: "bash", input: { command: "ls" }, ...stopped }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: { role: "toolResult", toolCallId: "bash-1", toolName: "bash", ...stopped, timestamp: 3 } }, ctx.context);
  await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message: call, toolResults: [] }, ctx.context);
  ctx.context.signal = new AbortController().signal;
  await pi.emit("message_end", { type: "message_end", message: user("go on") }, ctx.context);
  const closed = `<spine_node id="1.1" summary="A" status="closed">\n</spine_node>`;
  const sent = (messages) => messages.find((message) => message.role === "assistant" && message.content.some((part) => part.id === "bash-1"));
  // Nothing folded yet: the stopped response goes out as it was, reasoning and all.
  const unfolded = await sample(pi, ctx, [], "done");
  assert.equal(contents(unfolded.context).includes(closed), false);
  assert.deepEqual(sent(unfolded.context), call);
  // That request completed and folded 1.1, so the stopped response now
  // follows 1.1's memory and loses its reasoning.
  const folded = await requestContext(pi, ctx.context);
  assert.equal(contents(folded.messages).includes(closed), true);
  assert.deepEqual(sent(folded.messages).content, [call.content[1]]);
  assert.equal(ctx.aborts, 0);
});

test("a Spawn child cannot close or leave the node it was spawned in, only nodes it opened", async () => {
  const pi = mockPi();
  // The child of birth 1.1.2 starts in 1.1, which its parent opened.
  const ctx = extensionContext("pi-child", { header: { birth: [1, 1, 2] } });
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "open-1", name: "spine_open", input: { goal: "parent scope" } }]);
  for (const [id, name, input] of [["close-1", "spine_close", { memory: "x" }], ["next-1", "spine_next", { goal: "y", memory: "x" }]]) {
    const refused = await sample(pi, ctx, [{ id, name, input }]);
    assert.equal(refused.admissions[0].block, true);
    assert.match(refused.admissions[0].reason, /1\.1 belongs to the session that spawned you/);
  }
  await sample(pi, ctx, [{ id: "open-2", name: "spine_open", input: { goal: "own step" } }]);
  const own = await sample(pi, ctx, [{ id: "close-2", name: "spine_close", input: { memory: "own step done" } }]);
  assert.equal(own.admissions[0], undefined);
  assert.equal(ctx.aborts, 0);
});

test("root close and next return to the model without aborting", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  createPiExtension()(pi.api);

  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await requestContext(pi, ctx.context);
  const closeAdmission = await pi.emit(
    "tool_call",
    { type: "tool_call", toolCallId: "close-1", toolName: "spine_close", input: { memory: "done" } },
    ctx.context,
  );
  const nextAdmission = await pi.emit(
    "tool_call",
    {
      type: "tool_call",
      toolCallId: "next-1",
      toolName: "spine_next",
      input: { goal: "continue", memory: "done" },
    },
    ctx.context,
  );
  assert.deepEqual(closeAdmission, {
    block: true,
    reason: "You are at the root: no Spine node is open, so there is none to close.",
  });
  assert.deepEqual(nextAdmission, {
    block: true,
    reason: "You are at the root: no Spine node is open, so there is none to close.",
  });
  assert.equal(ctx.aborts, 0);

  const openAdmission = await pi.emit(
    "tool_call",
    { type: "tool_call", toolCallId: "open-1", toolName: "spine_open", input: { goal: "inspect" } },
    ctx.context,
  );
  assert.equal(openAdmission, undefined);
  assert.equal(ctx.aborts, 0);
});

test("WASM-backed extension completes one Pi Open sampling transaction", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  createPiExtension()(pi.api);

  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  const before = await requestContext(pi, ctx.context);
  assert.deepEqual(before.messages, [user("[U1]\nrequest")]);

  const callMessage = assistant([
    { type: "toolCall", id: "open-1", name: "spine_open", arguments: { goal: "inspect" } },
  ]);
  await pi.emit("message_end", { type: "message_end", message: callMessage }, ctx.context);
  await pi.emit(
    "tool_call",
    { type: "tool_call", toolCallId: "open-1", toolName: "spine_open", input: { goal: "inspect" } },
    ctx.context,
  );
  const openResult = await pi.tools.get("spine_open").execute(
    "open-1",
    { goal: "inspect" },
    undefined,
    undefined,
    ctx.context,
  );
  assert.equal(openResult.details.staged, true);
  // The result carries the opened node's descriptor: the core numbers it 1.1 at the commit.
  assert.equal(openResult.content[0].text, 'The node is open.\n\n<spine_node id="1.1" summary="inspect" status="opened">\n</spine_node>');
  await pi.emit(
    "tool_result",
    {
      type: "tool_result",
      toolCallId: "open-1",
      toolName: "spine_open",
      input: { goal: "inspect" },
      content: openResult.content,
      details: openResult.details,
      isError: false,
    },
    ctx.context,
  );
  const resultMessage = {
    role: "toolResult",
    toolCallId: "open-1",
    toolName: "spine_open",
    content: openResult.content,
    details: openResult.details,
    isError: false,
    timestamp: 3,
  };
  await pi.emit("message_end", { type: "message_end", message: resultMessage }, ctx.context);
  await pi.emit(
    "turn_end",
    { type: "turn_end", turnIndex: 0, message: callMessage, toolResults: [resultMessage] },
    ctx.context,
  );

  const widget = ctx.widgets.at(-1);
  assert.equal(widget[0], "spine-tree");
  assert.deepEqual(widget[2], { placement: "aboveEditor" });
  assert.deepEqual(pi.entries.map((entry) => entry.customType), [
    "spine.archive.v1",
    "spine.archive.v1",
  ]);
  assert.equal(pi.entries[0].data.record.type, "sampling_started");
  assert.equal(pi.entries[1].data.record.type, "sampling_commit");
  await pi.commands.get("spine-tree").handler("toggle", ctx.context);
  const tree = widgetLines(widget).join("\n");
  assert.match(tree, /Spine Tree/);
  assert.match(tree, /◉/);
  assert.match(tree, /inspect/);
  assert.equal(tree.includes("1.1"), false);

  const after = await requestContext(pi, ctx.context);
  // The descriptor is in the call's result; nothing follows the sampling that opened the node.
  assert.deepEqual(after.messages.slice(1).map((message) => message.role), ["assistant", "toolResult"]);
  assert.equal(after.messages[2].content[0].text, openResult.content[0].text);
  assert.equal(ctx.aborts, 0);
  // A close's result names the node it closed and where the model is then, from the tree the model saw.
  const closeResult = await pi.tools.get("spine_close").execute("close-1", { memory: "m" }, undefined, undefined, ctx.context);
  assert.equal(closeResult.content[0].text, "Node 1.1 is closed and its memory is recorded. You are back at the root.");

  const compact = await pi.emit(
    "session_before_compact",
    { type: "session_before_compact" },
    ctx.context,
  );
  assert.deepEqual(compact, { cancel: true });
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
  assert.deepEqual(ctx.widgets.at(-1), ["spine-tree", undefined, undefined]);
});

test("WASM-backed extension blocks spawn mixed with open without aborting the session", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  createPiExtension()(pi.api);

  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: user("request") }, ctx.context);
  await requestContext(pi, ctx.context);
  const spawnInput = {
    tasks: [
      { summary: "child", prompt: "do child work" },
      { summary: "peer", prompt: "do peer work" },
    ],
  };
  const callMessage = assistant([
    { type: "toolCall", id: "open-1", name: "spine_open", arguments: { goal: "inspect" } },
    { type: "toolCall", id: "spawn-1", name: "spine_spawn", arguments: spawnInput },
  ], "toolUse");
  await pi.emit("message_end", { type: "message_end", message: callMessage }, ctx.context);

  const openAdmission = await pi.emit(
    "tool_call",
    { type: "tool_call", toolCallId: "open-1", toolName: "spine_open", input: { goal: "inspect" } },
    ctx.context,
  );
  const spawnAdmission = await pi.emit(
    "tool_call",
    { type: "tool_call", toolCallId: "spawn-1", toolName: "spine_spawn", input: spawnInput },
    ctx.context,
  );
  assert.equal(openAdmission, undefined);
  assert.deepEqual(spawnAdmission, {
    block: true,
    reason: "only one Spine tool call is allowed per model response; spine_open already ran in this one",
  });
  assert.equal(ctx.aborts, 0);

  const openResult = await pi.tools.get("spine_open").execute(
    "open-1",
    { goal: "inspect" },
    undefined,
    undefined,
    ctx.context,
  );
  await pi.emit(
    "tool_result",
    {
      type: "tool_result",
      toolCallId: "open-1",
      toolName: "spine_open",
      input: { goal: "inspect" },
      content: openResult.content,
      details: openResult.details,
      isError: false,
    },
    ctx.context,
  );
  const resultMessage = {
    role: "toolResult",
    toolCallId: "open-1",
    toolName: "spine_open",
    content: openResult.content,
    details: openResult.details,
    isError: false,
    timestamp: 3,
  };
  await pi.emit("message_end", { type: "message_end", message: resultMessage }, ctx.context);
  await pi.emit(
    "turn_end",
    { type: "turn_end", turnIndex: 0, message: callMessage, toolResults: [resultMessage] },
    ctx.context,
  );

  assert.equal(ctx.aborts, 0);
  assert.equal(
    pi.entries.filter((entry) => entry.customType === "spine.archive.v1").at(-1).data.record.type,
    "sampling_commit",
  );

  const continued = {
    type: "before_agent_start",
    prompt: "continue",
    systemPrompt: "base system prompt",
    systemPromptOptions: {},
  };
  await pi.emit("before_agent_start", continued, ctx.context);
  assert.match(continued.systemPromptOptions.appendSystemPrompt, /spine_open/);
  assert.equal(ctx.aborts, 0);
});

test("Pi overflow retry keeps an earlier error assistant after the null edit", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const earlierError = assistant([{ type: "text", text: "keep earlier" }], "error");
  const retryTarget = assistant([{ type: "text", text: "drop final" }], "length");
  const entries = [
    { type: "message", id: "earlier", parentId: null, timestamp: "1", message: earlierError },
    { type: "message", id: "final", parentId: "earlier", timestamp: "2", message: retryTarget },
    {
      type: "context_edit",
      id: "edit-final",
      parentId: "final",
      timestamp: "3",
      targetId: "final",
      replacement: null,
    },
  ];
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      return { content: [{ type: "text", text: "retry summary" }] };
    },
  };
  ctx.context.sessionManager.getBranch = () => entries;
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: "earlier",
        messagesToSummarize: [earlierError, retryTarget],
        turnPrefixMessages: [],
        tokensBefore: 12,
        settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
      },
      branchEntries: entries,
      signal: new AbortController().signal,
      reason: "overflow",
      willRetry: true,
    },
    ctx.context,
  );
  assert.equal(result.compaction.summary, "retry summary");
  const compact = pi.entries.find((entry) => entry.customType === "spine.compact.v1");
  assert.equal(compact.data.replacementMessages.length, 2);
  assert.deepEqual(compact.data.replacementMessages[1].content, [{ type: "text", text: "keep earlier" }]);
  assert.equal(JSON.stringify(compact.data.replacementMessages).includes("drop final"), false);
  assert.deepEqual(compact.data.replacementEntryIds, [null, "earlier"]);
});

test("Pi compaction summarizes the published model context plus one request", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const visible = user("model-visible-turn");
  const rawOnly = user("RAW-TRANSCRIPT-NOT-MODEL-CONTEXT");
  const entry = { type: "message", id: "visible", parentId: null, timestamp: "1", message: visible };
  let requestMessages;
  let requestOptions;
  ctx.context.model = { provider: "test", id: "test-model", maxTokens: 131072 };
  ctx.context.modelRegistry = {
    async complete(_model, context, options) {
      requestMessages = context.messages;
      requestOptions = options;
      return { content: [{ type: "text", text: "context summary" }] };
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: "visible",
        messagesToSummarize: [rawOnly],
        turnPrefixMessages: [],
        tokensBefore: 12,
        settings: { enabled: true, reserveTokens: 52429, keepRecentTokens: 20000 },
        previousSummary: "earlier summary",
      },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "threshold",
      willRetry: false,
    },
    ctx.context,
  );
  assert.equal(result.compaction.summary, "context summary");
  const rendered = JSON.stringify(requestMessages);
  assert.equal(rendered.includes("model-visible-turn"), true);
  assert.equal(rendered.includes("RAW-TRANSCRIPT-NOT-MODEL-CONTEXT"), false);
  assert.equal(rendered.includes("Conversation:"), false);
  assert.ok(requestMessages.length > 1);
  const instruction = requestMessages.at(-1);
  assert.equal(instruction.role, "user");
  assert.match(instruction.content[0].text, /^Create a concise structured continuation summary/);
  assert.match(instruction.content[0].text, /earlier summary/);
  assert.equal(requestOptions.maxTokens, 131072);
  assert.equal(requestMessages.some((message) => message.role === "system"), false);
  assert.equal(ctx.aborts, 0);
});

test("Pi compaction passes the current tool declarations with the model context", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const bash = { name: "bash", description: "run", parameters: { type: "object" } };
  const gone = { name: "old", description: "gone", parameters: { type: "object" } };
  const declared = {
    role: "system",
    content: "",
    toolsAdded: [bash, gone],
    timestamp: 1,
  };
  const removed = {
    role: "system",
    content: "",
    toolsRemoved: [{ name: "old" }],
    timestamp: 2,
  };
  const visible = user("model-visible-turn");
  const entries = [
    { type: "message", id: "tools", parentId: null, timestamp: "1", message: declared },
    { type: "message", id: "remove", parentId: "tools", timestamp: "2", message: removed },
    { type: "message", id: "visible", parentId: "remove", timestamp: "3", message: visible },
  ];
  let requestContext;
  ctx.context.model = { provider: "test", id: "test-model", maxTokens: 131072 };
  ctx.context.modelRegistry = {
    async complete(_model, context) {
      requestContext = context;
      return { content: [{ type: "text", text: "context summary" }] };
    },
  };
  ctx.context.sessionManager.getBranch = () => entries;
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: "visible",
        messagesToSummarize: [],
        turnPrefixMessages: [],
        tokensBefore: 12,
        settings: { enabled: true, reserveTokens: 52429, keepRecentTokens: 20000 },
      },
      branchEntries: entries,
      signal: new AbortController().signal,
      reason: "threshold",
      willRetry: false,
    },
    ctx.context,
  );
  assert.equal(result.compaction.summary, "context summary");
  assert.deepEqual(requestContext.tools, [bash]);
  assert.equal(JSON.stringify(requestContext.messages).includes("model-visible-turn"), true);
  assert.equal(requestContext.messages.some((message) => message.role === "system"), false);
  assert.equal(ctx.aborts, 0);
});

test("Pi compaction summary output cap follows the model output limit", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const visible = user("visible");
  const entry = { type: "message", id: "visible", parentId: null, timestamp: "1", message: visible };
  let requestOptions;
  ctx.context.model = { provider: "test", id: "test-model", maxTokens: 100 };
  ctx.context.modelRegistry = {
    async complete(_model, _context, options) {
      requestOptions = options;
      return { content: [{ type: "text", text: "capped summary" }] };
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: "visible",
        messagesToSummarize: [],
        turnPrefixMessages: [],
        tokensBefore: 12,
        settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
      },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "threshold",
      willRetry: false,
    },
    ctx.context,
  );
  assert.equal(result.compaction.summary, "capped summary");
  assert.equal(requestOptions.maxTokens, 100);
  assert.equal(ctx.aborts, 0);
});

test("Pi compaction previews the current model context before summarizing", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const arrived = user("just-arrived");
  const entry = { type: "message", id: "arrived", parentId: null, timestamp: "1", message: arrived };
  let requestMessages;
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete(_model, context) {
      requestMessages = context.messages;
      return { content: [{ type: "text", text: "fresh summary" }] };
    },
  };
  ctx.context.sessionManager.getBranch = () => [];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: arrived }, ctx.context);
  // Pi persists message_end before constructing the compaction snapshot.
  ctx.context.sessionManager.getBranch = () => [entry];
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: "arrived",
        messagesToSummarize: [user("RAW-ONLY")],
        turnPrefixMessages: [],
        tokensBefore: 12,
        settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
      },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "threshold",
      willRetry: false,
    },
    ctx.context,
  );
  assert.equal(result.compaction.summary, "fresh summary");
  const rendered = JSON.stringify(requestMessages);
  assert.equal(rendered.includes("just-arrived"), true);
  assert.equal(rendered.includes("RAW-ONLY"), false);
  assert.equal(ctx.aborts, 0);
});

test("Pi context applies null and non-null context edits by entry id", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const kept = user("keep-user");
  const omitted = user("OMITTED");
  const entries = [];
  ctx.context.sessionManager.getBranch = () => entries;
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);

  await pi.emit("message_end", { type: "message_end", message: kept }, ctx.context);
  entries.push({ type: "message", id: "keep", parentId: null, timestamp: "1", message: kept });
  await pi.emit("message_end", { type: "message_end", message: omitted }, ctx.context);
  entries.push({
    type: "message",
    id: "omit",
    parentId: "keep",
    timestamp: "2",
    message: omitted,
  });
  const original = await requestContext(pi, ctx.context);
  assert.deepEqual(original.messages, [{ ...kept, content: "[U1]\nkeep-user" }, { ...omitted, content: "[U2]\nOMITTED" }]);
  await cancelTurn(pi, ctx);
  const commitsBeforeEdits = structuredClone(pi.entries);
  entries.push({
    type: "context_edit",
    id: "edit-omit",
    parentId: "omit",
    timestamp: "3",
    targetId: "omit",
    replacement: null,
  });
  entries.push({
    type: "context_edit",
    id: "edit-keep",
    parentId: "edit-omit",
    timestamp: "4",
    targetId: "keep",
    replacement: { content: "rewritten-user" },
  });

  const context = await requestContext(pi, ctx.context);
  const text = JSON.stringify(context.messages);
  assert.equal(text.includes("OMITTED"), false);
  assert.equal(text.includes("keep-user"), false);
  assert.equal(text.includes("rewritten-user"), true);
  assert.deepEqual(context.messages, [{ ...kept, content: "[U1]\nrewritten-user" }]);
  // The second request only starts its sampling; the edits themselves record nothing.
  assert.deepEqual(pi.entries.slice(0, commitsBeforeEdits.length), commitsBeforeEdits);
  assert.deepEqual(pi.entries.slice(commitsBeforeEdits.length).map(entry => entry.data.record.type),
    ["sampling_started"], "host edits do not create commits");
  assert.equal(ctx.aborts, 0);
});

test("Pi compact tail uses the host projection for omissions and rewrites", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const omitted = assistant([{ type: "text", text: "OMITTED" }], "error");
  const kept = user("keep-user");
  const rewritten = user("old-text");
  const entries = [
    { type: "message", id: "omit", parentId: null, timestamp: "1", message: omitted },
    { type: "message", id: "keep", parentId: "omit", timestamp: "2", message: kept },
    {
      type: "context_edit",
      id: "edit-omit",
      parentId: "keep",
      timestamp: "3",
      targetId: "omit",
      replacement: null,
    },
    { type: "message", id: "rewrite", parentId: "edit-omit", timestamp: "4", message: rewritten },
    {
      type: "context_edit",
      id: "edit-text",
      parentId: "rewrite",
      timestamp: "5",
      targetId: "rewrite",
      replacement: { content: "new-text" },
    },
  ];
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      return { content: [{ type: "text", text: "projected summary" }] };
    },
  };
  ctx.context.sessionManager.getBranch = () => entries;
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: "omit",
        messagesToSummarize: [omitted, kept, rewritten],
        turnPrefixMessages: [],
        tokensBefore: 12,
        settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
      },
      branchEntries: entries,
      signal: new AbortController().signal,
      reason: "overflow",
      willRetry: false,
    },
    ctx.context,
  );
  assert.equal(result.compaction.summary, "projected summary");
  const compact = pi.entries.find((entry) => entry.customType === "spine.compact.v1");
  const rendered = JSON.stringify(compact.data.replacementMessages);
  assert.equal(rendered.includes("OMITTED"), false);
  assert.equal(rendered.includes("old-text"), false);
  assert.equal(rendered.includes("new-text"), true);
  assert.deepEqual(compact.data.replacementEntryIds, [null, "rewrite"]);
});

async function compactAfter(entries, firstKeptEntryId, extra = {}) {
  const pi = mockPi();
  const ctx = extensionContext();
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      return { content: [{ type: "text", text: "whole summary" }] };
    },
  };
  ctx.context.sessionManager.getBranch = () => entries;
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId,
        messagesToSummarize: [],
        turnPrefixMessages: [],
        tokensBefore: 12,
        settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
      },
      branchEntries: entries,
      signal: new AbortController().signal,
      reason: "manual",
      willRetry: false,
      ...extra,
    },
    ctx.context,
  );
  const compact = pi.entries.find((entry) => entry.customType === "spine.compact.v1");
  return { result, compact, rendered: JSON.stringify(compact.data.replacementMessages) };
}

function chain(...messages) {
  return messages.map(([id, message], index) => ({
    type: "message",
    id,
    parentId: index === 0 ? null : messages[index - 1][0],
    timestamp: String(index + 1),
    message,
  }));
}

test("Spine compaction after a finished turn keeps only its summary", async () => {
  const entries = chain(
    ["u1", user("first task")],
    ["a1", assistant([{ type: "text", text: "RAW-EARLIER answer" }])],
    ["u2", user("second task")],
    ["a2", assistant([{ type: "text", text: "RAW-LAST answer" }])],
  );
  const { result, compact, rendered } = await compactAfter(entries, "a1");
  assert.equal(result.compaction.summary, "whole summary");
  assert.equal(result.compaction.firstKeptEntryId, undefined);
  assert.equal(compact.data.replacementMessages.length, 1);
  assert.equal(rendered.includes("RAW-"), false);
  assert.deepEqual(compact.data.replacementEntryIds, [null]);
});

test("Spine compaction inside an unfinished turn keeps that turn and nothing earlier", async () => {
  const entries = chain(
    ["u1", user("first task")],
    ["a1", assistant([{ type: "text", text: "RAW-EARLIER answer" }])],
    ["u2", user("second task")],
    ["a2", assistant([{ type: "toolCall", id: "c1", name: "read", arguments: { path: "x" } }], "toolUse")],
    ["r2", { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "file x" }], isError: false, timestamp: 1 }],
  );
  const { result, compact, rendered } = await compactAfter(entries, "u1", { reason: "threshold" });
  assert.equal(result.compaction.firstKeptEntryId, "u2");
  assert.equal(rendered.includes("RAW-EARLIER"), false);
  assert.equal(rendered.includes("second task"), true);
  assert.deepEqual(compact.data.replacementEntryIds, [null, "u2", "a2", "r2"]);
});

test("Spine compaction before a retried response keeps the turn being retried", async () => {
  const entries = chain(
    ["u1", user("first task")],
    ["a1", assistant([{ type: "text", text: "RAW-EARLIER answer" }])],
    ["u2", user("second task")],
  );
  const { result, compact } = await compactAfter(entries, "a1", { reason: "overflow", willRetry: true });
  assert.equal(result.compaction.firstKeptEntryId, "u2");
  assert.deepEqual(compact.data.replacementEntryIds, [null, "u2"]);
});

test("Pi compact abort after Spine completion faults the live session", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const kept = user("keep this recent request");
  const entry = { type: "message", id: "kept-1", parentId: null, timestamp: "1", message: kept };
  const signal = new AbortController();
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() { return { content: [{ type: "text", text: "summary" }] }; },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: { firstKeptEntryId: "kept-1", messagesToSummarize: [kept], turnPrefixMessages: [], tokensBefore: 1, settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
      branchEntries: [entry],
      signal: signal.signal,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  signal.abort();
  assert.equal(ctx.aborts, 1);
  await pi.emit("session_compact", { type: "session_compact", compactionEntry: {}, fromExtension: true, reason: "manual", willRetry: false }, ctx.context);
  assert.equal(ctx.aborts, 1);
});

test("Pi compact abort before Spine compact cancels without latching a fault", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const kept = user("keep this recent request");
  const entry = { type: "message", id: "kept-1", parentId: null, timestamp: "1", message: kept };
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      return { content: [{ type: "text", text: "partial summary" }], stopReason: "aborted" };
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: { firstKeptEntryId: "kept-1", messagesToSummarize: [kept], turnPrefixMessages: [], tokensBefore: 1, settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  assert.deepEqual(result, { cancel: true });
  await pi.emit("session_compact_failed", {
    type: "session_compact_failed", reason: "manual", aborted: true, willRetry: false, fromExtension: false,
  }, ctx.context);
  assert.equal(ctx.aborts, 0);
  assert.deepEqual(ctx.notifications, []);
  assert.equal(pi.entries.filter((item) => item.customType === "spine.compact.v1").length, 0);
  const continued = {
    type: "before_agent_start",
    prompt: "continue",
    systemPrompt: "base system prompt",
    systemPromptOptions: {},
  };
  await pi.emit("before_agent_start", continued, ctx.context);
  assert.match(continued.systemPromptOptions.appendSystemPrompt, /spine_open/);
});

test("Pi compact summarization AbortError cancels without latching a fault", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const kept = user("keep this recent request");
  const entry = { type: "message", id: "kept-1", parentId: null, timestamp: "1", message: kept };
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: { firstKeptEntryId: "kept-1", messagesToSummarize: [kept], turnPrefixMessages: [], tokensBefore: 1, settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  assert.deepEqual(result, { cancel: true });
  assert.equal(ctx.aborts, 0);
  assert.deepEqual(ctx.notifications, []);
  assert.equal(pi.entries.filter((item) => item.customType === "spine.compact.v1").length, 0);
  const continued = {
    type: "before_agent_start",
    prompt: "continue",
    systemPrompt: "base system prompt",
    systemPromptOptions: {},
  };
  await pi.emit("before_agent_start", continued, ctx.context);
  assert.match(continued.systemPromptOptions.appendSystemPrompt, /spine_open/);
});

async function continueAfterSoftCancel(pi, ctx) {
  assert.equal(ctx.aborts, 0);
  assert.equal(pi.entries.filter((item) => item.customType === "spine.compact.v1").length, 0);
  const continued = {
    type: "before_agent_start",
    prompt: "continue",
    systemPrompt: "base system prompt",
    systemPromptOptions: {},
  };
  await pi.emit("before_agent_start", continued, ctx.context);
  assert.match(continued.systemPromptOptions.appendSystemPrompt, /spine_open/);
}

function compactFixture() {
  const kept = user("keep this recent request");
  const entry = { type: "message", id: "kept-1", parentId: null, timestamp: "1", message: kept };
  return { kept, entry };
}

test("Pi compact model error notifies the provider reason and does not use the error body", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const { kept, entry } = compactFixture();
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      return {
        content: [{ type: "text", text: "## Goal\nDo not keep this error body." }],
        stopReason: "error",
        errorMessage: "provider overloaded",
      };
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: { firstKeptEntryId: "kept-1", messagesToSummarize: [kept], turnPrefixMessages: [], tokensBefore: 1, settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  assert.deepEqual(result, { cancel: true });
  assert.deepEqual(ctx.notifications, [["provider overloaded", "error"]]);
  await continueAfterSoftCancel(pi, ctx);
});

test("Pi compact model error without errorMessage uses the stopReason fallback", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const { kept, entry } = compactFixture();
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      return {
        content: [{ type: "text", text: "looks like a summary" }],
        stopReason: "error",
        errorMessage: "   ",
      };
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: { firstKeptEntryId: "kept-1", messagesToSummarize: [kept], turnPrefixMessages: [], tokensBefore: 1, settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  assert.deepEqual(result, { cancel: true });
  assert.deepEqual(ctx.notifications, [["Pi compaction model returned stopReason=error", "error"]]);
  await continueAfterSoftCancel(pi, ctx);
});

test("Pi compact empty summary cancels without latching a fault", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const { kept, entry } = compactFixture();
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      return { content: [{ type: "text", text: "   " }], stopReason: "stop" };
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: { firstKeptEntryId: "kept-1", messagesToSummarize: [kept], turnPrefixMessages: [], tokensBefore: 1, settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  assert.deepEqual(result, { cancel: true });
  assert.deepEqual(ctx.notifications, [["Pi compaction model returned an empty summary", "error"]]);
  await continueAfterSoftCancel(pi, ctx);
});

test("Pi compact missing first-kept entry cancels without latching a fault", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const { kept, entry } = compactFixture();
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      return { content: [{ type: "text", text: "summary" }], stopReason: "stop" };
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: { firstKeptEntryId: "missing", messagesToSummarize: [kept], turnPrefixMessages: [], tokensBefore: 1, settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  assert.deepEqual(result, { cancel: true });
  assert.deepEqual(ctx.notifications, [["Pi compaction first-kept entry is missing from the active branch", "error"]]);
  await continueAfterSoftCancel(pi, ctx);
});

test("Pi compact complete failure cancels without latching a fault", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const { kept, entry } = compactFixture();
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      throw new Error("summary model unavailable");
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: { firstKeptEntryId: "kept-1", messagesToSummarize: [kept], turnPrefixMessages: [], tokensBefore: 1, settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  assert.deepEqual(result, { cancel: true });
  assert.deepEqual(ctx.notifications, [["summary model unavailable", "error"]]);
  await continueAfterSoftCancel(pi, ctx);
});

test("Pi compact commit failure still faults the live session", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const { kept, entry } = compactFixture();
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      return { content: [{ type: "text", text: "summary" }], stopReason: "stop" };
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await requestContext(pi, ctx.context);
  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: { firstKeptEntryId: "kept-1", messagesToSummarize: [kept], turnPrefixMessages: [], tokensBefore: 1, settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  assert.deepEqual(result, { cancel: true });
  assert.equal(ctx.aborts, 1);
  assert.deepEqual(ctx.notifications, [["Spine faulted; current Pi operation aborted", "error"]]);
  await assert.rejects(
    () => pi.emit(
      "before_agent_start",
      {
        type: "before_agent_start",
        prompt: "continue",
        systemPrompt: "base system prompt",
        systemPromptOptions: {},
      },
      ctx.context,
    ),
    /Pi Spine extension is faulted/,
  );
});

test("user abort after Spine tool register drains leftover execution without latching", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await requestContext(pi, ctx.context);
  await pi.emit(
    "tool_call",
    {
      type: "tool_call",
      toolCallId: "open-1",
      toolName: "spine_open",
      input: { goal: "inspect" },
    },
    ctx.context,
  );
  assert.equal(ctx.aborts, 0);

  const aborted = new AbortController();
  aborted.abort();
  ctx.context.signal = aborted.signal;
  await pi.emit(
    "turn_end",
    { type: "turn_end", turnIndex: 0, message: assistant([], "error") },
    ctx.context,
  );
  assert.equal(ctx.aborts, 0);

  ctx.context.signal = new AbortController().signal;
  const continued = {
    type: "before_agent_start",
    prompt: "continue",
    systemPrompt: "base system prompt",
    systemPromptOptions: {},
  };
  await pi.emit("before_agent_start", continued, ctx.context);
  assert.match(continued.systemPromptOptions.appendSystemPrompt, /spine_open/);
});

test("Pi custom compaction summarizes, durably barriers, and publishes replacement context", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const kept = user("keep this recent request");
  const entry = {
    type: "message",
    id: "kept-1",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: kept,
  };
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = {
    async complete() {
      return {
        content: [{ type: "text", text: "## Goal\nPreserve the active work." }],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };
  ctx.context.sessionManager.getBranch = () => [entry];
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.emit("message_end", { type: "message_end", message: kept }, ctx.context);

  const result = await pi.emit(
    "session_before_compact",
    {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: "kept-1",
        messagesToSummarize: [kept],
        turnPrefixMessages: [],
        tokensBefore: 12,
        settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
        previousSummary: undefined,
      },
      branchEntries: [entry],
      signal: new AbortController().signal,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  assert.equal(result.compaction.summary, "## Goal\nPreserve the active work.");
  assert.equal(pi.entries.filter((entry) => entry.customType === "spine.compact.v1").length, 1);

  await pi.emit(
    "session_compact",
    {
      type: "session_compact",
      compactionEntry: {
        type: "compaction",
        id: "compact-1",
        summary: result.compaction.summary,
        firstKeptEntryId: result.compaction.firstKeptEntryId ?? "compact-1",
        tokensBefore: result.compaction.tokensBefore,
        fromHook: true,
      },
      fromExtension: true,
      reason: "manual",
      willRetry: false,
    },
    ctx.context,
  );
  const context = await requestContext(pi, ctx.context);
  assert.equal(ctx.aborts, 0);
  assert.match(context.messages[0].summary, /Preserve the active work/);
  assert.deepEqual(context.messages[1], kept);
});



test("the live tree follows the Pi session across branches and reloads, not a forked copy", async (t) => {
  const pi = mockPi();
  const entries = recordBranch(pi);
  const ctx = extensionContext("original", { branch: entries });
  createPiExtension()(pi.api);
  t.after(() => pi.emit("session_shutdown", { reason: "quit" }, ctx.context));
  await pi.emit("session_start", { reason: "new" }, ctx.context);
  await pi.emit("message_end", { message: user("request") }, ctx.context);
  await sample(pi, ctx, [{ id: "open", name: "spine_open", input: { goal: "inspect" } }]);
  const beforeToggle = entries.slice();
  const toggle = () => pi.commands.get("spine-tree").handler("toggle", ctx.context);
  const lines = () => widgetLines(ctx.widgets.at(-1));
  assert.deepEqual(lines(), []);
  await toggle();
  const shown = lines();
  assert.match(shown.join(""), /inspect/);

  async function resume(sessionId, branch) {
    const resumed = mockPi();
    const saved = extensionContext(sessionId, { branch, entries });
    createPiExtension()(resumed.api);
    await resumed.emit("session_start", { reason: "resume" }, saved.context);
    const rows = widgetLines(saved.widgets.at(-1));
    await resumed.emit("session_shutdown", { reason: "quit" }, saved.context);
    assert.equal(saved.aborts, 0);
    return rows;
  }

  assert.deepEqual(await resume("original", beforeToggle), shown);
  assert.deepEqual(await resume("fork", entries), []);

  const append = pi.api.appendEntry;
  pi.api.appendEntry = () => { throw new Error("write failed"); };
  await toggle();
  assert.equal(ctx.notifications.at(-1)[1], "error");
  assert.deepEqual(lines(), shown);
  pi.api.appendEntry = append;

  await toggle();
  assert.deepEqual(lines(), []);
  assert.deepEqual(await resume("original", entries), []);
});

test("optional browser connects synchronously and core invalidates it on session shutdown", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  createPiExtension()(pi.api);
  const connections = [];
  const request = { version: 1, sessionId: "pi-session", accept: value => connections.push(value) };
  pi.api.events.emit(SPINE_TREE_VIEW_REQUEST, request);
  assert.equal(connections.length, 0);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  pi.api.events.emit(SPINE_TREE_VIEW_REQUEST, request);
  assert.equal(connections.length, 1);
  assert.equal(connections[0].snapshot.sessionId, "pi-session");
  const ended = [];
  connections[0].attach({ render: () => ["browser"], invalidate() {} }, reason => ended.push(reason));
  assert.deepEqual(widgetLines(ctx.widgets.at(-1)), ["browser"]);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
  assert.deepEqual(ended, ["invalidated"]);
  pi.api.events.emit(SPINE_TREE_VIEW_REQUEST, request);
  assert.equal(connections.length, 1);
  assert.equal(ctx.aborts, 0);
});

test("widget registration failure does not poison canonical session initialization", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  ctx.context.ui.setWidget = () => { throw new Error("UI unavailable"); };
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  assert.equal(ctx.aborts, 0);
  const event = { systemPrompt: "base", systemPromptOptions: {} };
  await pi.emit("before_agent_start", event, ctx.context);
  assert.ok(event.systemPromptOptions.appendSystemPrompt.length > 0);
  let offered = false;
  pi.api.events.emit(SPINE_TREE_VIEW_REQUEST, { version: 1, sessionId: "pi-session", accept() { offered = true; } });
  assert.equal(offered, false);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
  assert.equal(ctx.aborts, 0);
});


test("Pi compact rematerializes an edited cached view and admits silent durable messages", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const original = user("original evidence");
  const branch = [{ type: "message", id: "user", parentId: null, timestamp: "1", message: original }];
  ctx.context.sessionManager.getBranch = () => branch;
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  assert.deepEqual((await requestContext(pi, ctx.context)).messages, [{ ...original, content: "[U1]\noriginal evidence" }]);
  await cancelTurn(pi, ctx);
  branch.push({ type: "context_edit", id: "edit", parentId: "user", timestamp: "2", targetId: "user", replacement: { content: [{ type: "text", text: "revised evidence" }] } });
  branch.push({ type: "custom_message", id: "silent", parentId: "edit", timestamp: "2026-01-01T00:00:00Z", customType: "test.silent", content: "durable tail", display: false });
  let requested;
  ctx.context.modelRegistry = { async complete(_model, request) {
    requested = request;
    return { content: [{ type: "text", text: "summary" }] };
  } };
  const result = await pi.emit("session_before_compact", {
    type: "session_before_compact", branchEntries: [...branch], reason: "manual", signal: new AbortController().signal,
    preparation: { firstKeptEntryId: "user", tokensBefore: 12, settings: { reserveTokens: 1000 }, messagesToSummarize: [original], turnPrefixMessages: [] },
  }, ctx.context);
  assert.equal(result.compaction.summary, "summary");
  assert.deepEqual(requested.messages.slice(0, -1), [
    { ...original, content: [{ type: "text", text: "[U1]\nrevised evidence" }] },
    { role: "user", content: [{ type: "text", text: "durable tail" }], timestamp: Date.parse("2026-01-01T00:00:00Z") },
  ]);
  assert.equal(ctx.aborts, 0);
});

test("Pi compact cancels before its barrier when a message arrives during summary", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  const { entry } = compactFixture();
  const branch = [entry];
  ctx.context.sessionManager.getBranch = () => branch;
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const snapshot = [...branch];
  ctx.context.modelRegistry = { async complete() {
    branch.push({ type: "custom_message", id: "late", parentId: entry.id, timestamp: "2026-01-01T00:00:00Z", customType: "test.silent", content: "late evidence", display: false });
    return { content: [{ type: "text", text: "stale summary" }] };
  } };
  const result = await pi.emit("session_before_compact", {
    type: "session_before_compact", branchEntries: snapshot, reason: "manual", signal: new AbortController().signal,
    preparation: { firstKeptEntryId: entry.id, tokensBefore: 12, settings: { reserveTokens: 1000 }, messagesToSummarize: [], turnPrefixMessages: [] },
  }, ctx.context);
  assert.deepEqual(result, { cancel: true });
  assert.equal(pi.entries.some(entry => ["spine.compact.v1", "spine.fault.v1"].includes(entry.customType)), false);
  const context = await requestContext(pi, ctx.context);
  assert.deepEqual(context.messages.map(message => message.role), ["user", "custom"]);
  assert.equal(context.messages[1].content, "late evidence");
  assert.equal(ctx.aborts, 0);
});


test("Pi shutdown cancels an active operation before disposing its runtime", async () => {
  const pi = mockPi();
  const ctx = extensionContext();
  let runtime;
  createPiExtension({ onSessionReady(info) { runtime = info.runtime; } })(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const events = [];
  const dispose = runtime.dispose.bind(runtime);
  runtime.dispose = () => { events.push("dispose"); dispose(); };
  ctx.context.isIdle = () => false;
  ctx.context.abort = () => { events.push("abort"); };
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx.context);
  assert.deepEqual(events, ["abort", "dispose"]);
});

test("Pi request materialization failure aborts instead of returning the last published messages", async () => {
  const pi = mockPi();
  const original = user("evidence before failure");
  const ctx = extensionContext("materialization-fault", {
    branch: [{ type: "message", id: "user", message: original }],
  });
  createPiExtension()(pi.api);
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  const cached = await requestContext(pi, ctx.context);
  assert.deepEqual(cached.messages, [user("[U1]\nevidence before failure")]);
  await cancelTurn(pi, ctx);
  const entriesBefore = structuredClone(pi.entries);
  ctx.context.sessionManager.getBranch = () => { throw new Error("materialization unavailable"); };
  const failed = await pi.emit("context", { type: "context", messages: cached.messages }, ctx.context);
  assert.deepEqual(failed, { messages: [] });
  assert.equal(ctx.aborts, 1);
  const faults = pi.entries.filter(entry => entry.customType === "spine.fault.v1");
  assert.equal(faults.length, 1);
  assert.equal(faults[0].data.hook, "context");
  assert.deepEqual(faults[0].data.errors, [{ name: "Error", message: "materialization unavailable" }]);
  await assert.rejects(pi.emit("before_agent_start", { type: "before_agent_start", systemPromptOptions: {} }, ctx.context), /faulted/);
  assert.deepEqual(pi.entries.filter(entry => entry.customType !== "spine.fault.v1"), entriesBefore);
  await pi.emit("session_shutdown", { type: "session_shutdown" }, ctx.context);
});

test("after a compaction the tree widget says the earlier branches were compacted and where to look back", async () => {
  const branch = [];
  const pi = mockPi();
  const ctx = extensionContext("compact-tree", { branch });
  ctx.context.model = { provider: "test", id: "test-model" };
  ctx.context.modelRegistry = { async complete() { return { content: [{ type: "text", text: "summary" }] }; } };
  const append = pi.api.appendEntry.bind(pi.api);
  pi.api.appendEntry = (customType, data) => {
    append(customType, data);
    branch.push({ type: "custom", id: `custom-${branch.length}`, customType, data });
  };
  createPiExtension()(pi.api);
  const record = async (message) => {
    await pi.emit("message_end", { type: "message_end", message }, ctx.context);
    branch.push({ type: "message", id: `m-${branch.length}`, message });
  };
  const toolTurn = async (id, name, input) => {
    await requestContext(pi, ctx.context);
    const call = assistant([{ type: "toolCall", id, name, arguments: input }]);
    await record(call);
    await pi.emit("tool_call", { type: "tool_call", toolCallId: id, toolName: name, input }, ctx.context);
    const out = await pi.tools.get(name).execute(id, input, undefined, undefined, ctx.context);
    const result = { role: "toolResult", toolCallId: id, toolName: name, content: out.content, details: out.details, isError: false, timestamp: 3 };
    await pi.emit("tool_result", { type: "tool_result", toolCallId: id, toolName: name, input, content: out.content, details: out.details, isError: false }, ctx.context);
    await record(result);
    await pi.emit("turn_end", { type: "turn_end", turnIndex: 0, message: call, toolResults: [result] }, ctx.context);
  };
  await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx.context);
  await pi.commands.get("spine-tree").handler("toggle", ctx.context);
  await record(user("request"));
  await toolTurn("open-1", "spine_open", { goal: "inspect" });
  await toolTurn("close-1", "spine_close", { memory: "inspected" });
  await toolTurn("open-2", "spine_open", { goal: "fix" });
  const rows = () => widgetLines(ctx.widgets.at(-1)).slice(1).map((row) => row.replace(/\x1b\[\d+m/g, ""));
  assert.deepEqual(rows(), ["  ├ ✓ inspect", "  └ ◉ fix", ""]);

  const result = await pi.emit("session_before_compact", {
    type: "session_before_compact",
    preparation: { firstKeptEntryId: branch.at(-1).id, messagesToSummarize: [], turnPrefixMessages: [], tokensBefore: 12,
      settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
    branchEntries: [...branch], signal: new AbortController().signal, reason: "manual", willRetry: false,
  }, ctx.context);
  assert.equal(result.compaction.summary, "summary");
  const pending = branch.at(-1);
  await pi.commands.get("spine-tree").handler("toggle", ctx.context);
  assert.equal(branch.at(-1), pending, "a toggle must not separate the Spine and Pi compaction entries");
  // The new epoch is empty; the earlier one stays in the tree, compacted.
  assert.deepEqual(rows(), [
    "  └ ◌ compacted · 2 earlier branches · /spine-tree to look back",
    "",
  ]);
  assert.equal(ctx.aborts, 0);
  await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx.context);
});
