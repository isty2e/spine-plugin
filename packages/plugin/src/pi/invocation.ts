import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as util from "node:util";

import { parseArgs, VERSION } from "@earendil-works/pi-coding-agent";

export interface ProcessImage {
  execPath: string;
  execArgv: readonly string[];
  argv: readonly string[];
}

export interface PiInvocation {
  command: string;
  args: string[];
  prompts?: readonly PromptInput[];
}

/**
 * Reconstruct the running Node/Bun image so a Spawn child can load TypeScript
 * the same way the parent did. Copy execArgv (tsx loaders, strip-types, ...);
 * drop only inspector flags so a debug parent does not bind the same port.
 * Inherit the parent's resource, trust and prompt options for the child.
 */
export function resolvePiInvocation(
  image: ProcessImage,
  exists: (path: string) => boolean = existsSync,
): PiInvocation {
  const cliIndex = findPiCliIndex(image.argv, exists);
  const raw = image.argv.slice(cliIndex + 1);
  const parsed = parseArgs(piOptions(raw, cliIndex ? image.argv[cliIndex] : undefined));
  const args = loadFlags(parsed);
  const prompts: PromptInput[] = [];
  if (parsed.systemPrompt !== undefined) prompts.push(promptInput("--system-prompt", parsed.systemPrompt));
  for (const value of parsed.appendSystemPrompt ?? []) prompts.push(promptInput("--append-system-prompt", value));

  let command = image.execPath;
  if (cliIndex > 0) {
    args.unshift(...childExecArgv(image.execArgv), ...image.argv.slice(1, cliIndex + 1));
  } else if (/^(node|bun)(\.exe)?$/.test(basename(command).toLowerCase())) {
    command = "pi";
  }
  return prompts.length ? { command, args, prompts } : { command, args };
}

// Pi can load the plugin with a different copy of the peer dependency.
// A Node wrapper has no Pi manifest of its own; in that case look up
// the package dispatching session_start, not the wrapper's dependencies.
function piVersion(script: string | undefined): string {
  if (!script || !("findPackageJSON" in nodeModule) || typeof nodeModule.findPackageJSON !== "function") {
    return VERSION;
  }
  const find = nodeModule.findPackageJSON;
  function versionAt(url: string): string | undefined {
    try {
      const path = find(url);
      if (path) {
        const pkg = JSON.parse(readFileSync(path, "utf8"));
        if (pkg.name === "@earendil-works/pi-coding-agent" && typeof pkg.version === "string") return pkg.version;
      }
    } catch {
      // No readable package manifest (for example a virtual module).
    }
    return undefined;
  }
  const version = versionAt(pathToFileURL(script).href);
  if (version) return version;
  if ("getCallSites" in util && typeof util.getCallSites === "function") {
    let frames: { scriptName: string }[];
    try {
      frames = util.getCallSites();
    } catch {
      return VERSION;
    }
    for (const { scriptName } of frames) {
      if (!scriptName.startsWith("file:")) continue;
      const host = versionAt(scriptName);
      if (host) return host;
    }
  }
  return VERSION;
}

// Pi 1.7+ consumes --agent-dir before parseArgs. The directory is already
// inherited via PI_CODING_AGENT_DIR, which earlier hosts also support.
function piOptions(args: string[], script: string | undefined): string[] {
  if (!args.includes("--agent-dir")) return args;
  const [major = 0, minor = 0] = piVersion(script).split(".").map(Number);
  if (major < 1 || (major === 1 && minor < 7)) return args;

  // Pi-Bolt uses the same literal-value options for missing-value errors
  // and for shielding option values from --agent-dir preprocessing.
  // Ask the embedded parser rather than duplicating its list of options.
  const protectValues = script === undefined &&
    parseArgs(["--system-prompt"]).diagnostics.some((item) => item.type === "error");

  const options: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      options.push(...args.slice(i));
      break;
    }
    if (arg === "--agent-dir") {
      i++;
      continue;
    }
    options.push(arg);
    if (
      protectValues &&
      arg.startsWith("-") &&
      args[i + 1]?.startsWith("-") &&
      !parseArgs([arg, "--agent-dir"]).unknownFlags.has("agent-dir")
    ) {
      options.push(args[++i]!);
    }
  }
  return options;
}

interface PromptInput {
  flag: "--system-prompt" | "--append-system-prompt";
  text: string | null;
}

// Resolve explicit inputs once at session start. Like Pi's resource loader,
// use the literal argument if the file cannot be read.
function promptInput(flag: PromptInput["flag"], value: string): PromptInput {
  if (!value) return { flag, text: null };
  try {
    if (statSync(value, { throwIfNoEntry: false })?.isFile()) {
      return { flag, text: readFileSync(value, "utf8") };
    }
  } catch {
    // Fall through to the same literal as Pi's resource loader.
  }
  // Pi strips one BOM from file contents, but not from an inline argument.
  return { flag, text: value.startsWith("\uFEFF") ? "\uFEFF" + value : value };
}

/**
 * Pi reinterprets any argument naming an existing file in the child's cwd.
 * Give it private snapshots instead, keeping file contents out of argv.
 */
export async function withPromptArgs<T>(
  prompts: PiInvocation["prompts"],
  run: (args: string[]) => Promise<T>,
): Promise<T> {
  if (!prompts?.length) return run([]);
  const dir = await mkdtemp(join(tmpdir(), "pi-spine-prompts-"));
  try {
    const args: string[] = [];
    for (const [i, { flag, text }] of prompts.entries()) {
      if (text === null) {
        args.push(flag, "");
        continue;
      }
      const path = join(dir, String(i));
      await writeFile(path, text, { mode: 0o600 });
      args.push(flag, path);
    }
    return await run(args);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Pi's CLI treats only its package sources as nonlocal; "team:review"
// is a relative filename. Resolve CLI paths before the child changes cwd.
function resolveCliPath(path: string): string {
  if (path.startsWith("file://")) return fileURLToPath(path);
  if (path === "~") return homedir();
  if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    return join(homedir(), path.slice(2));
  }
  if (process.platform === "win32") {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(path);
    if (drive && !path.includes("\\")) return resolve(drive[1]!.toUpperCase() + ":/", drive[2] ?? "");
  }
  return resolve(path);
}

/**
 * Pi owns option spelling, aliases, value consumption and the end of options.
 * Only inherit resource and instruction choices. The child gets its own
 * session, assignment and runtime flags, not the parent's original request.
 */
function loadFlags(parsed: ReturnType<typeof parseArgs>): string[] {
  const out: string[] = [];
  if (parsed.noExtensions) out.push("--no-extensions");
  if (parsed.noSkills) out.push("--no-skills");
  if (parsed.noPromptTemplates) out.push("--no-prompt-templates");
  if (parsed.noThemes) out.push("--no-themes");
  if (parsed.noContextFiles) out.push("--no-context-files");
  for (const [flag, paths] of [
    ["--extension", parsed.extensions],
    ["--skill", parsed.skills],
    ["--prompt-template", parsed.promptTemplates],
    ["--theme", parsed.themes],
  ] as const) {
    for (const path of paths ?? []) {
      const source = /^(?:npm|git|github|http|https|ssh|builtin):/.test(path.trim());
      out.push(flag, source ? path : resolveCliPath(path));
    }
  }
  if (parsed.noMcp) out.push("--no-mcp");
  if (parsed.projectTrustOverride !== undefined) out.push(parsed.projectTrustOverride ? "--approve" : "--no-approve");
  return out;
}

// Zero means no script to replay. Stop at the entry point: a later cli.ts
// can be a resource or a prompt, with session-specific arguments before it.
function findPiCliIndex(argv: readonly string[], exists: (path: string) => boolean): number {
  const script = argv[1];
  if (!script || script.startsWith("-") || script.startsWith("/$bunfs/root/")) return 0;
  if (basename(script) === "tsx" || /[/\\]tsx[/\\]dist[/\\]cli\.mjs$/.test(script)) {
    let entry = 2;
    while (argv[entry]?.startsWith("-")) {
      entry += argv[entry] === "--tsconfig" ? 2 : 1;
    }
    const path = argv[entry];
    if (path && exists(path)) return entry;
  }
  return exists(script) ? 1 : 0;
}

function childExecArgv(execArgv: readonly string[]): string[] {
  const args: string[] = [];
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i]!;
    if (!isInspectorFlag(arg)) {
      args.push(arg);
      continue;
    }
    if (inspectorTakesSeparateValue(arg)) {
      const next = execArgv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        i += 1;
      }
    }
  }
  return args;
}

function isInspectorFlag(arg: string): boolean {
  return /^(?:--inspect(?:-brk|-port)?|--debug(?:-brk)?)(?:=.*)?$/.test(arg);
}

function inspectorTakesSeparateValue(arg: string): boolean {
  return arg === "--inspect-port";
}

export interface ExtensionPathCanonicalizeOptions {
  cwd?: string;
  home?: string;
  realpath?: (path: string) => string;
}

/**
 * Canonicalize an extension specifier for deduplication against CLI flags.
 * Scheme specifiers (`npm:`, `builtin:`, `file:`, ...) are compared verbatim;
 * local paths expand leading `~` and resolve symlinks when present on disk.
 */
export function canonicalizeExtensionPath(
  specifier: string,
  options: ExtensionPathCanonicalizeOptions = {},
): string {
  const trimmed = specifier.trim();
  if (/^[a-z][a-z0-9+.-]+:/i.test(trimmed)) {
    return trimmed;
  }
  const home = options.home ?? homedir();
  const expanded = trimmed === "~"
    ? home
    : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
      ? join(home, trimmed.slice(2))
      : trimmed;
  const absolute = options.cwd === undefined ? resolve(expanded) : resolve(options.cwd, expanded);
  const resolveReal = options.realpath ?? realpathSync;
  try {
    return resolveReal(absolute);
  } catch {
    return absolute;
  }
}

/**
 * Extract `--extension` / `-e` specifiers already present in a Pi CLI arg list
 * (stopping at `--`, where positional messages start).
 */
export function extractCliExtensionPaths(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length && args[i] !== "--"; i += 1) {
    const arg = args[i]!;
    if (arg === "--system-prompt" || arg === "--append-system-prompt") {
      i += 1;
    } else if ((arg === "--extension" || arg === "-e") && i + 1 < args.length) {
      out.push(args[++i]!);
    } else if (arg.startsWith("--extension=")) {
      out.push(arg.slice("--extension=".length));
    }
  }
  return out;
}

/**
 * Filter candidate extension paths for a Spawn child, omitting entries already
 * supplied via `--extension` / `-e` in `args` and deduplicating the remainder.
 */
export function filterChildExtensionPaths(
  extensionPaths: readonly string[],
  args: readonly string[],
  options: ExtensionPathCanonicalizeOptions = {},
): string[] {
  const seen = new Set(
    extractCliExtensionPaths(args).map((path) => canonicalizeExtensionPath(path, options)),
  );
  const out: string[] = [];
  for (const path of extensionPaths) {
    const key = canonicalizeExtensionPath(path, options);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}
