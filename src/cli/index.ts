#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installWorkerSdkHooks } from "../durable/sdk-hooks.js";

/**
 * `pi-fabric` out-of-process CLI. A standalone entry: it never statically imports
 * the extension graph or Pi SDK, and each command or mode module loads lazily:
 *
 * - Bare TTY invocation launches Pi's native `InteractiveMode` with `pi-fabric`
 *   and all user extensions enabled, while routing spawned agents and persistent
 *   actors through the shared sharded `pi-durable` daemon.
 * - `-p` / `--mode text|json|rpc` / piped stdin runs headlessly directly over the
 *   shared daemon socket without importing `@earendil-works/pi-coding-agent`.
 * - `daemon`, `attach`, `--thin-tui`, `mesh`, `decisions`, `doctor`, `status`,
 *   `programs`, and `memory` dispatch to dedicated lightweight modules.
 */
type FabricCliCommand = (argv: string[]) => Promise<number>;

const commands: Record<string, () => Promise<FabricCliCommand>> = {
  mesh: async () => (await import("./mesh.js")).runMeshCli,
  decisions: async () => (await import("./decisions.js")).runDecisionsCli,
  daemon: async () => (await import("./daemon.js")).runDaemonCli,
  doctor: async () => (await import("./inspect.js")).runDoctorCli,
  status: async () => (await import("./inspect.js")).runStatusCli,
  programs: async () => (await import("./inspect.js")).runProgramsCli,
  memory: async () => (await import("./inspect.js")).runMemoryCli,
};

const PI_PASSTHROUGH_COMMANDS = new Set(["auth", "config", "install", "remove", "update", "list", "mcp"]);

function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function hasFlag(argv: readonly string[], names: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") break;
    for (const name of names) {
      if (arg === name || arg.startsWith(`${name}=`)) return true;
    }
  }
  return false;
}

const LEADING_GLOBAL_VALUE_FLAGS = new Set(["--cwd", "--agent-dir", "--state-dir", "--runtime-dir", "--socket"]);
const LEADING_GLOBAL_BOOLEAN_FLAGS = new Set(["--json", "--quiet", "--verbose"]);

function extractLeadingCommand(argv: readonly string[]): {
  command?: string;
  commandIndex: number;
  leadingFlags: string[];
  afterCommand: string[];
} {
  const leadingFlags: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-")) {
      return {
        command: arg,
        commandIndex: i,
        leadingFlags,
        afterCommand: argv.slice(i + 1),
      };
    }
    const eqIndex = arg.indexOf("=");
    const flagName = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    if (LEADING_GLOBAL_BOOLEAN_FLAGS.has(flagName)) {
      leadingFlags.push(arg);
      continue;
    }
    if (LEADING_GLOBAL_VALUE_FLAGS.has(flagName)) {
      leadingFlags.push(arg);
      if (eqIndex < 0 && i + 1 < argv.length) {
        leadingFlags.push(argv[i + 1]!);
        i += 1;
      }
      continue;
    }
    break;
  }
  return { commandIndex: -1, leadingFlags: [], afterCommand: [] };
}

export async function runFabricCli(argv: string[]): Promise<number> {
  const first = argv[0];

  // Fast-path standalone subcommands & metadata (zero Pi SDK import).
  if (first === "-v" || first === "--version") {
    process.stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }
  if (first === "-h" || first === "--help" || first === "help") {
    const { formatCliUsage } = await import("./args.js");
    process.stdout.write(`${formatCliUsage()}\n`);
    return 0;
  }
  const leading = extractLeadingCommand(argv);
  const resolvedCommand = leading.command;
  if (resolvedCommand === "help" && leading.leadingFlags.length === 0) {
    const { formatCliUsage } = await import("./args.js");
    process.stdout.write(`${formatCliUsage()}\n`);
    return 0;
  }
  if (resolvedCommand && Object.hasOwn(commands, resolvedCommand)) {
    const load = commands[resolvedCommand]!;
    return (await load())([...leading.afterCommand, ...leading.leadingFlags]);
  }
  if (resolvedCommand === "attach") {
    const targetId = leading.afterCommand[0];
    if (!targetId) {
      process.stderr.write("Usage: pi-fabric attach <conversation-id>\n");
      return 2;
    }
    const { parseFabricCliArgs } = await import("./args.js");
    let extraParsed;
    try {
      extraParsed = parseFabricCliArgs([...leading.leadingFlags, ...leading.afterCommand.slice(1)]);
    } catch (error) {
      process.stderr.write(`pi-fabric: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
    installWorkerSdkHooks(import.meta.url);
    process.title = "pi";
    const { runDurableTui } = await import("./tui.js");
    return runDurableTui(extraParsed, targetId);
  }

  // Opt-in lightweight zero-SDK daemon socket TUI.
  if (hasFlag(argv, ["--thin-tui"])) {
    const { parseFabricCliArgs } = await import("./args.js");
    let parsed;
    try {
      parsed = parseFabricCliArgs(argv);
    } catch (error) {
      process.stderr.write(`pi-fabric: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
    installWorkerSdkHooks(import.meta.url);
    process.title = "pi";
    const { runDurableTui } = await import("./tui.js");
    return runDurableTui(parsed);
  }

  // Pi CLI subcommands (`auth`, `config`, `install`, `mcp`, `--list-models`, `--compat-pi`)
  // always delegate straight to Pi's native `main()`.
  const explicitCompatPi = hasFlag(argv, ["--compat-pi"]);
  const piPassthrough =
    explicitCompatPi ||
    (first !== undefined && PI_PASSTHROUGH_COMMANDS.has(first)) ||
    hasFlag(argv, ["--list-models", "--export"]);

  if (piPassthrough) {
    const { runCompatPiCli } = await import("./compat-pi.js");
    return runCompatPiCli(argv);
  }

  const explicitHeadless = hasFlag(argv, ["-p", "--print", "--mode"]);
  const nonInteractiveStdio = !process.stdin.isTTY || !process.stdout.isTTY;

  if (explicitHeadless || nonInteractiveStdio) {
    const { parseFabricCliArgs, formatCliUsage } = await import("./args.js");
    let parsed;
    try {
      parsed = parseFabricCliArgs(argv);
    } catch (error) {
      process.stderr.write(`pi-fabric: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
    if (parsed.subcommand === "help") {
      process.stdout.write(`${formatCliUsage()}\n`);
      return 0;
    }
    if (parsed.subcommand === "version") {
      process.stdout.write(`${readPackageVersion()}\n`);
      return 0;
    }
    const hasPromptOrFiles = parsed.promptParts.length > 0 || parsed.fileAttachments.length > 0;
    if (!explicitHeadless && hasPromptOrFiles) {
      const unknown = parsed.promptParts[0] ?? parsed.fileAttachments[0] ?? "";
      process.stderr.write(
        `pi-fabric: unknown command ${JSON.stringify(unknown)} (pass -p/--print to run a headless prompt)\n${formatCliUsage()}\n`,
      );
      return 2;
    }
    const { runHeadlessCli } = await import("./headless.js");
    return runHeadlessCli(parsed);
  }

  // Default interactive TTY mode: full native Pi InteractiveMode backed by
  // per-session pi-durable SQLite storage, hosted in the shared warm Pi-Fabric
  // UI host daemon so additional windows launch in ~100ms with minimal RSS.
  // Pass --isolated to force an in-process standalone Pi host instead.
  // Name the terminal's process as Pi's own CLI does (`setupCli`: process.title = APP_NAME),
  // so tools that identify agents by the foreground process name see "pi", not "node".
  process.title = "pi";
  if (hasFlag(argv, ["--isolated"])) {
    const { runInteractivePiCli } = await import("./compat-pi.js");
    return runInteractivePiCli(argv);
  }
  const { runSharedInteractiveClient } = await import("./host/client.js");
  return runSharedInteractiveClient(argv);
}

const invokedPath = process.argv[1];
const isMain = (() => {
  if (!invokedPath) return false;
  try {
    // npm links bins through symlinks; compare canonical paths.
    return fs.realpathSync(path.resolve(invokedPath)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
    throw err;
  });
  try {
    process.exitCode = await runFabricCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`pi-fabric: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
