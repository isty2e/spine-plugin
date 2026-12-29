import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import { parseArgs } from "@earendil-works/pi-coding-agent";

import {
  canonicalizeExtensionPath,
  extractCliExtensionPaths,
  filterChildExtensionPaths,
  resolvePiInvocation,
  withPromptArgs,
} from "../dist/pi/invocation.js";

const exists = (path) => path === "/abs/cli.js" || path === "/abs/cli.ts";

test("npm dist/cli.js keeps an empty execArgv image", () => {
  assert.deepEqual(
    resolvePiInvocation(
      {
        execPath: "/usr/bin/node",
        execArgv: [],
        argv: ["/usr/bin/node", "/abs/cli.js", "--mode", "json"],
      },
      exists,
    ),
    { command: "/usr/bin/node", args: ["/abs/cli.js"] },
  );
});

test("tsx CLI plus cli.ts keeps the tsx prefix in front of the Pi entry", () => {
  assert.deepEqual(
    resolvePiInvocation(
      {
        execPath: "/usr/bin/node",
        execArgv: [],
        argv: [
          "/usr/bin/node",
          "/abs/tsx",
          "--tsconfig",
          "/abs/tsconfig.json",
          "/abs/cli.ts",
          "--print",
        ],
      },
      exists,
    ),
    {
      command: "/usr/bin/node",
      args: ["/abs/tsx", "--tsconfig", "/abs/tsconfig.json", "/abs/cli.ts"],
    },
  );
});

test("a prompt named cli.ts after a tsx entry cannot pull parent arguments into the launcher", () => {
  const { args } = resolvePiInvocation({
    execPath: "/usr/bin/node",
    execArgv: [],
    argv: ["node", "/abs/tsx", "/abs/app.ts", "--session", "parent", "--system-prompt", "/abs/cli.ts"],
  }, (path) => exists(path) || path === "/abs/app.ts");
  assert.deepEqual(args, ["/abs/tsx", "/abs/app.ts"]);
});

test("the parent's load flags go to the child, a relative -e resolved where the parent started; flags after -- are messages", () => {
  assert.deepEqual(
    resolvePiInvocation(
      {
        execPath: "/usr/bin/node",
        execArgv: [],
        argv: [
          "/usr/bin/node",
          "/abs/cli.js",
          "-ne",
          "-e",
          "/abs/dev/extension.js",
          "--model",
          "google/gemini",
          "--extension",
          "timeout.ts",
          "-e",
          "npm:@x/y",
          "--no-mcp",
          "-a",
          "--",
          "-e",
          "/abs/message",
        ],
      },
      exists,
    ),
    {
      command: "/usr/bin/node",
      args: [
        "/abs/cli.js",
        "--no-extensions",
        "--extension",
        "/abs/dev/extension.js",
        "--extension",
        join(process.cwd(), "timeout.ts"),
        "--extension",
        "npm:@x/y",
        "--no-mcp",
        "--approve",
      ],
    },
  );
});

function effectiveOptions(args) {
  // Recent Pi versions also keep the original flag spellings for --resume.
  const { resumeFlags, ...options } = parseArgs(args);
  return options;
}

test("the running Node CLI decides whether --agent-dir consumes an option-shaped value", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spine-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, "cli.js");
  await writeFile(cli, "");
  const install = (version) => writeFile(join(dir, "package.json"), JSON.stringify({
    name: "@earendil-works/pi-coding-agent", version,
  }));
  const launch = (...args) => resolvePiInvocation({
    execPath: process.execPath, argv: [process.execPath, cli, ...args], execArgv: [],
  });
  await install("1.11.0");
  const current = launch("--agent-dir", "--", "-nc", "--agent-dir", "--no-skills");
  assert.deepEqual(current.args, [cli, "--no-context-files"]);
  await install("1.1.0");
  const legacy = launch("--system-prompt", "--agent-dir", "-nc");
  assert.deepEqual(legacy.args, [cli, "--no-context-files"]);
  await withPromptArgs(legacy.prompts, async (flags) => {
    assert.equal(await readFile(effectiveOptions(flags).systemPrompt, "utf8"), "--agent-dir");
  });

  // Same wrapper, argv and environment, but only newer Pi consumes
  // --agent-dir before --system-prompt can use it as a literal.
  const wrapper = fileURLToPath(import.meta.url);
  const loader = join(dir, "loader.mjs");
  await writeFile(loader, "export const dispatch = (callback, image) => callback(image);");
  const { dispatch } = await import(pathToFileURL(loader).href);
  const wrapped = () => dispatch(resolvePiInvocation, {
    execPath: process.execPath,
    argv: [process.execPath, wrapper, "--system-prompt", "--agent-dir", dir, "-nc"],
    execArgv: [],
    env: { PI_CODING_AGENT_DIR: dir },
  });
  assert.deepEqual(wrapped().args, [wrapper, "--no-context-files"]);
  await install("1.11.0");
  const modern = wrapped();
  assert.deepEqual(modern.args, [wrapper]);
  await withPromptArgs(modern.prompts, async (flags) => {
    assert.equal(await readFile(effectiveOptions(flags).systemPrompt, "utf8"), "-nc");
  });
});

const bolt = process.env.SPINE_TEST_PI_BOLT;
test("Pi-Bolt keeps literal --agent-dir and -- values separate from child restrictions", {
  skip: bolt === undefined && "set SPINE_TEST_PI_BOLT to the Pi-Bolt executable",
}, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-spine-bolt-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const agentDir = join(cwd, "agent");
  const plugin = fileURLToPath(new URL("../dist/pi/invocation.js", import.meta.url));
  await writeFile(join(cwd, "probe.ts"), `
    import { writeFileSync } from "node:fs";
    import { resolvePiInvocation } from ${JSON.stringify(plugin)};
    export default function (pi) {
      pi.on("session_start", (_, ctx) => {
        writeFileSync("report.json", JSON.stringify({ prompt: ctx.getSystemPrompt(), child: resolvePiInvocation(process) }));
      });
    }
  `);
  const executable = basename(bolt) === bolt ? bolt : resolve(bolt);
  const result = spawnSync(executable, [
    "--mode", "rpc", "--no-session", "-ne", "-e", "./probe.ts",
    "--system-prompt", "--agent-dir", agentDir, "-nc", "--append-system-prompt", "--",
    "--agent-dir", "--no-skills", "--agent-dir", agentDir,
  ], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agentDir },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);

  const { prompt, child } = JSON.parse(await readFile(join(cwd, "report.json"), "utf8"));
  assert.ok(prompt.includes("--agent-dir"));
  await withPromptArgs(child.prompts, async (flags) => {
    const options = effectiveOptions([...child.args, ...flags]);
    assert.equal(options.noContextFiles, true);
    assert.ok(!options.noSkills);
    assert.equal(await readFile(options.systemPrompt, "utf8"), "--agent-dir");
    assert.equal(await readFile(options.appendSystemPrompt[0], "utf8"), "--");
  });
});

test("a child inherits resource selection and prompts, not parent session, runtime or message arguments", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spine-invocation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rules = join(dir, "rules.md");
  const inline = join(dir, "inline");
  await writeFile(rules, "original rules");
  const { args, prompts } = resolvePiInvocation({
    execPath: "/usr/bin/node",
    execArgv: [],
    argv: [
      "node", "/abs/cli.js", "--session", "parent.jsonl", "--api-key", "parent-only",
      "-ns", "--skill", "./skills", "--skill", "~/other", "--skill", "team:review", "-np", "--prompt-template", "review.md",
      "--no-themes", "--theme", "custom.json", "-nc", "-a", "-na",
      "--model", "old-model", "--tools", "read", "--thinking", "low", "--mode", "rpc",
      "--system-prompt", rules, "--append-system-prompt", inline,
      "--append-system-prompt", "/abs/cli.ts", "@file", "--", "--no-mcp", "message",
    ],
  }, exists);
  await writeFile(rules, "changed rules");
  await writeFile(inline, "not the inline prompt");

  assert.equal(args[0], "/abs/cli.js");
  const options = await withPromptArgs(prompts, async (flags) => {
    const parsed = effectiveOptions([...args.slice(1), ...flags]);
    assert.equal(await readFile(parsed.systemPrompt, "utf8"), "original rules");
    assert.deepEqual(await Promise.all(parsed.appendSystemPrompt.map(path => readFile(path, "utf8"))), [inline, "/abs/cli.ts"]);
    return parsed;
  });
  for (const path of [options.systemPrompt, ...options.appendSystemPrompt]) assert.equal(existsSync(path), false);
  assert.deepEqual(effectiveOptions(args.slice(1)), {
    ...effectiveOptions([]),
    noSkills: true,
    skills: [join(process.cwd(), "skills"), join(homedir(), "other"), join(process.cwd(), "team:review")],
    noPromptTemplates: true,
    promptTemplates: [join(process.cwd(), "review.md")],
    noThemes: true,
    themes: [join(process.cwd(), "custom.json")],
    noContextFiles: true,
    projectTrustOverride: false,
  });
});

test("flag-shaped prompt text is neither a resource option nor an already loaded extension", async () => {
  const { command, args, prompts } = resolvePiInvocation({
    execPath: "/abs/pi-binary",
    execArgv: [],
    argv: ["/abs/pi-binary", "/$bunfs/root/cli", "--system-prompt", "--no-mcp",
      "--append-system-prompt", "--extension=/wrapper.js", "--append-system-prompt", "--", "-nc"],
  }, exists);

  assert.equal(command, "/abs/pi-binary");
  let promptPath;
  const failure = new Error("failed launch");
  await assert.rejects(withPromptArgs(prompts, async (flags) => {
    const options = effectiveOptions([...args, ...flags]);
    promptPath = options.systemPrompt;
    assert.equal(await readFile(promptPath, "utf8"), "--no-mcp");
    assert.deepEqual(await Promise.all(options.appendSystemPrompt.map(path => readFile(path, "utf8"))), ["--extension=/wrapper.js", "--"]);
    assert.deepEqual(effectiveOptions(args), { ...effectiveOptions([]), noContextFiles: true });
    assert.deepEqual(filterChildExtensionPaths(["/wrapper.js"], args), ["/wrapper.js"]);
    throw failure;
  }), failure);
  assert.equal(existsSync(promptPath), false);
});

test("tsx loaders stay in front of cli.ts", () => {
  assert.deepEqual(
    resolvePiInvocation(
      {
        execPath: "/usr/bin/node",
        execArgv: [
          "--require",
          "/abs/tsx/preflight.cjs",
          "--import",
          "file:///abs/tsx/loader.mjs",
        ],
        argv: ["/usr/bin/node", "/abs/cli.ts", "--print"],
      },
      exists,
    ),
    {
      command: "/usr/bin/node",
      args: [
        "--require",
        "/abs/tsx/preflight.cjs",
        "--import",
        "file:///abs/tsx/loader.mjs",
        "/abs/cli.ts",
      ],
    },
  );
});

test("experimental strip-types is copied", () => {
  assert.deepEqual(
    resolvePiInvocation(
      {
        execPath: "/usr/bin/node",
        execArgv: ["--experimental-strip-types"],
        argv: ["/usr/bin/node", "/abs/cli.ts"],
      },
      exists,
    ),
    {
      command: "/usr/bin/node",
      args: ["--experimental-strip-types", "/abs/cli.ts"],
    },
  );
});

test("inspector flags are dropped including a separate --inspect-port value", () => {
  assert.deepEqual(
    resolvePiInvocation(
      {
        execPath: "/usr/bin/node",
        execArgv: [
          "--inspect-brk=127.0.0.1:9229",
          "--inspect-port",
          "9230",
          "--require",
          "/abs/tsx/preflight.cjs",
        ],
        argv: ["/usr/bin/node", "/abs/cli.ts"],
      },
      exists,
    ),
    {
      command: "/usr/bin/node",
      args: ["--require", "/abs/tsx/preflight.cjs", "/abs/cli.ts"],
    },
  );
});

test("bun compiled image falls back to execPath", () => {
  assert.deepEqual(
    resolvePiInvocation(
      {
        execPath: "/abs/pi-binary",
        execArgv: [],
        argv: ["/abs/pi-binary", "/$bunfs/root/cli"],
      },
      () => true,
    ),
    { command: "/abs/pi-binary", args: [] },
  );
});

test("node without a script falls back to pi on PATH", () => {
  assert.deepEqual(
    resolvePiInvocation(
      {
        execPath: "/usr/bin/node",
        execArgv: [],
        argv: ["/usr/bin/node"],
      },
      exists,
    ),
    { command: "pi", args: [] },
  );
});

const here = dirname(fileURLToPath(import.meta.url));
const piRoot = join(here, "../../../../pi-home/pi");
const preflight = join(piRoot, "node_modules/tsx/dist/preflight.cjs");
const loaderFile = join(piRoot, "node_modules/tsx/dist/loader.mjs");
const cli = join(piRoot, "packages/coding-agent/src/cli.ts");
const dump = join(here, "dump-invocation.mjs");
// These run against the Pi source checkout next to this workspace (scaffold/pi-home/pi);
// a clone without it, such as CI, skips them.
const localPi = existsSync(piRoot) ? {} : { skip: "no Pi source checkout at ../pi-home/pi" };

test("live tsx execArgv plus script reconstructs the parent image", localPi, () => {
  assert.equal(existsSync(preflight), true);
  assert.equal(existsSync(loaderFile), true);
  assert.equal(existsSync(dump), true);
  const loader = pathToFileURL(loaderFile).href;
  const result = spawnSync(
    process.execPath,
    ["--require", preflight, "--import", loader, dump],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    command: process.execPath,
    args: ["--require", preflight, "--import", loader, dump],
  });
});

test("PI cli.ts --help from a foreign cwd retains execArgv and TSX_TSCONFIG_PATH", localPi, () => {
  assert.equal(existsSync(cli), true);
  const env = { ...process.env, TSX_TSCONFIG_PATH: join(piRoot, "tsconfig.json") };
  // Recent Node versions can run this TypeScript entry without a loader.
  // Verify the inherited invocation actually works; bare-entry failure is not
  // part of the invocation contract.
  const loader = pathToFileURL(loaderFile).href;
  const invocation = resolvePiInvocation(
    {
      execPath: process.execPath,
      execArgv: ["--require", preflight, "--import", loader],
      argv: [process.execPath, cli],
    },
    existsSync,
  );
  const fixed = spawnSync(invocation.command, [...invocation.args, "--help"], {
    encoding: "utf8",
    cwd: here,
    env,
  });
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.match(fixed.stdout, /Usage|usage|Commands|Options/i);
});

test("canonicalizeExtensionPath expands ~, resolves relative/symlinks, and preserves schemes", () => {
  const realpaths = new Map([
    ["/home/u/ext/link.mjs", "/opt/real/ext-host.mjs"],
  ]);
  const opts = {
    cwd: "/work/app",
    home: "/home/u",
    realpath: (p) => realpaths.get(p) ?? p,
  };
  assert.equal(canonicalizeExtensionPath("npm:@spinejit/pi-spinejit", opts), "npm:@spinejit/pi-spinejit");
  assert.equal(canonicalizeExtensionPath("builtin:spine", opts), "builtin:spine");
  assert.equal(canonicalizeExtensionPath("~/ext/link.mjs", opts), "/opt/real/ext-host.mjs");
  assert.equal(canonicalizeExtensionPath("./local.mjs", opts), "/work/app/local.mjs");
});

test("extractCliExtensionPaths collects -e, --extension, --extension= and stops at --", () => {
  assert.deepEqual(
    extractCliExtensionPaths([
      "/abs/cli.js",
      "-e",
      "/a.mjs",
      "--extension",
      "/b.mjs",
      "--extension=/c.mjs",
      "--",
      "-e",
      "/ignored.mjs",
    ]),
    ["/a.mjs", "/b.mjs", "/c.mjs"],
  );
});

test("filterChildExtensionPaths omits extensions already in args across ~, relative, and symlink aliases", () => {
  const realpaths = new Map([
    ["/home/u/wrappers/link-host.mjs", "/real/ext-host.mjs"],
    ["/real/ext-host.mjs", "/real/ext-host.mjs"],
  ]);
  const opts = {
    cwd: "/work/app",
    home: "/home/u",
    realpath: (p) => realpaths.get(p) ?? p,
  };
  assert.deepEqual(
    filterChildExtensionPaths(
      ["/real/ext-host.mjs", "/other/ext.mjs", "/other/ext.mjs", "npm:@x/y"],
      ["/abs/cli.js", "--no-extensions", "--extension", "~/wrappers/link-host.mjs", "-e", "npm:@x/y"],
      opts,
    ),
    ["/other/ext.mjs"],
  );
});
