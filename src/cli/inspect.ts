import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAgentDir } from "../core/agent-dir.js";
import { FabricDaemonClient } from "../daemon/client.js";
import { resolveDaemonPaths } from "../daemon/protocol.js";
import {
  listObservations,
  type MemoryObservationKind,
  type MemoryObservationScope,
} from "../memory/observations.js";
import {
  globalProgramsDirectory,
  programsDirectory,
  ProgramStore,
  type FabricProgramRecord,
  type FabricProgramStatus,
  type FabricProgramSummary,
} from "../programs/store.js";

interface CliIo {
  stdout: Pick<NodeJS.WritableStream, "write">;
  stderr: Pick<NodeJS.WritableStream, "write">;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

class UsageError extends Error {}

type ConfigInspectStatus = "ok" | "missing" | "invalid";

interface ConfigInspectResult {
  path: string;
  status: ConfigInspectStatus;
  ok: boolean;
  error?: string;
  memoryIndexDir?: string;
  legacyPiRunner?: boolean;
}

interface ParsedFlagsResult {
  positionals: string[];
  flags: Map<string, string | true>;
}

const DEFAULT_IO = (): CliIo => ({ stdout: process.stdout, stderr: process.stderr });

const parseCliFlags = (
  argv: readonly string[],
  options: {
    booleanFlags: ReadonlySet<string>;
    valueFlags: ReadonlySet<string>;
  },
): ParsedFlagsResult => {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      flags.set("help", true);
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const rawName = arg.slice(2);
    const eqIndex = rawName.indexOf("=");
    const name = eqIndex >= 0 ? rawName.slice(0, eqIndex) : rawName;
    if (options.booleanFlags.has(name) && eqIndex < 0) {
      flags.set(name, true);
      continue;
    }
    if (!options.valueFlags.has(name)) {
      throw new UsageError(`Unknown option: ${arg}`);
    }
    const value = eqIndex >= 0 ? rawName.slice(eqIndex + 1) : argv[i + 1];
    if (value === undefined) throw new UsageError(`Missing value for ${arg}`);
    flags.set(name, value);
    if (eqIndex < 0) i += 1;
  }
  return { positionals, flags };
};

const stringFlag = (flags: Map<string, string | true>, key: string): string | undefined => {
  const value = flags.get(key);
  return typeof value === "string" ? value : undefined;
};

const resolveWorkspacePaths = (flags: Map<string, string | true>, io: CliIo) => {
  const explicitCwd = stringFlag(flags, "cwd");
  const cwd = path.resolve(explicitCwd ?? io.cwd ?? process.cwd());
  const explicitAgentDir = stringFlag(flags, "agent-dir");
  const agentDir = path.resolve(explicitAgentDir ?? resolveAgentDir());
  const runtimeDir = stringFlag(flags, "runtime-dir");
  const stateDir = stringFlag(flags, "state-dir");
  return { explicitCwd, cwd, agentDir, runtimeDir, stateDir };
};

const inspectConfigFile = (filePath: string): ConfigInspectResult => {
  if (!fs.existsSync(filePath)) {
    return { path: filePath, status: "missing", ok: true };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { path: filePath, status: "invalid", ok: false, error: "Config root must be a JSON object" };
    }
    const memory = (parsed as { memory?: unknown }).memory;
    const rawIndexDir =
      typeof memory === "object" && memory !== null && !Array.isArray(memory)
        ? (memory as { indexDir?: unknown }).indexDir
        : undefined;
    const memoryIndexDir = typeof rawIndexDir === "string" && rawIndexDir.trim() ? rawIndexDir.trim() : undefined;
    const agents = (parsed as { agents?: unknown }).agents;
    const legacyPiRunner =
      typeof agents === "object" && agents !== null && !Array.isArray(agents)
        ? (agents as { runner?: unknown }).runner === "pi"
        : false;
    return {
      path: filePath,
      status: "ok",
      ok: true,
      ...(memoryIndexDir ? { memoryIndexDir } : {}),
      ...(legacyPiRunner ? { legacyPiRunner: true } : {}),
    };
  } catch (error) {
    return {
      path: filePath,
      status: "invalid",
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

const expandHomePath = (rawPath: string): string => {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
};

const resolveMemoryIndexDir = (
  agentDir: string,
  cwd: string,
  globalConfig: ConfigInspectResult,
  projectConfig: ConfigInspectResult,
): string => {
  if (projectConfig.memoryIndexDir) {
    return path.resolve(cwd, expandHomePath(projectConfig.memoryIndexDir));
  }
  if (globalConfig.memoryIndexDir) {
    return path.resolve(agentDir, expandHomePath(globalConfig.memoryIndexDir));
  }
  return path.join(agentDir, "fabric", "memory-index");
};

const inspectFtsFile = (indexDir: string): { dbPath: string; exists: boolean; bytes: number } => {
  const dbPath = path.join(indexDir, "fts", "index.sqlite");
  try {
    const stat = fs.statSync(dbPath);
    return { dbPath, exists: stat.isFile(), bytes: stat.isFile() ? stat.size : 0 };
  } catch {
    return { dbPath, exists: false, bytes: 0 };
  }
};

const checkSqliteAndFts5 = async (): Promise<{ ok: boolean; fts5: boolean; error?: string }> => {
  let db: { exec(sql: string): unknown; close(): void } | undefined;
  try {
    const sqlite = await import("node:sqlite");
    db = new sqlite.DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE _doctor_fts USING fts5(content)");
    return { ok: true, fts5: true };
  } catch (error) {
    return {
      ok: false,
      fts5: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore cleanup errors during diagnostic close.
    }
  }
};

const connectDaemonStatus = async (options: {
  agentDir: string;
  runtimeDir?: string;
  stateDir?: string;
}) => {
  const paths = resolveDaemonPaths(options);
  const client = await FabricDaemonClient.connectExisting(options);
  if (!client) {
    return {
      running: false as const,
      socketPath: paths.socketPath,
      runtimeDir: paths.runtimeDir,
      stateDir: paths.stateDir,
    };
  }
  try {
    const snapshot = await client.status();
    return {
      running: true as const,
      socketPath: paths.socketPath,
      runtimeDir: paths.runtimeDir,
      stateDir: paths.stateDir,
      snapshot,
    };
  } finally {
    client.close();
  }
};

const countJsonlRecursive = (dir: string): number => {
  let count = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countJsonlRecursive(full);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) count += 1;
  }
  return count;
};

const encodeProjectSessionsDir = (cwd: string): string =>
  `--${path.resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;

const resolveProjectProgramsDir = (cwd: string, explicitCwd: string | undefined): string =>
  explicitCwd !== undefined
    ? path.join(cwd, ".pi", "fabric", "programs")
    : programsDirectory(cwd);

const DOCTOR_USAGE = [
  "Usage: pi-fabric doctor [--cwd <dir>] [--agent-dir <dir>] [--runtime-dir <dir>] [--state-dir <dir>] [--json]",
].join("\n");

export async function runDoctorCli(argv: string[], io: CliIo = DEFAULT_IO()): Promise<number> {
  try {
    const { positionals, flags } = parseCliFlags(argv, {
      booleanFlags: new Set(["json"]),
      valueFlags: new Set(["cwd", "agent-dir", "runtime-dir", "state-dir"]),
    });
    if (flags.has("help")) {
      io.stdout.write(`${DOCTOR_USAGE}\n`);
      return 0;
    }
    if (positionals.length > 0) {
      throw new UsageError(`Unexpected argument: ${positionals[0]}`);
    }

    const { cwd, agentDir, runtimeDir, stateDir } = resolveWorkspacePaths(flags, io);
    const json = flags.get("json") === true;

    const majorNode = Number(process.versions.node.split(".")[0]);
    const nodeCheck = {
      name: "node",
      ok: Number.isFinite(majorNode) && majorNode >= 22,
      version: process.version,
    };
    const sqliteResult = await checkSqliteAndFts5();
    const sqliteCheck = {
      name: "sqlite",
      ok: sqliteResult.ok && sqliteResult.fts5,
      fts5: sqliteResult.fts5,
      ...(sqliteResult.error ? { error: sqliteResult.error } : {}),
    };
    const globalConfig = inspectConfigFile(path.join(agentDir, "fabric.json"));
    const projectConfig = inspectConfigFile(path.join(cwd, ".pi", "fabric.json"));
    const daemonInfo = await connectDaemonStatus({
      agentDir,
      ...(runtimeDir ? { runtimeDir } : {}),
      ...(stateDir ? { stateDir } : {}),
    });
    const indexDir = resolveMemoryIndexDir(agentDir, cwd, globalConfig, projectConfig);
    const fts = inspectFtsFile(indexDir);

    let observationsTotal = 0;
    let observationsOk = true;
    let observationsError: string | undefined;
    try {
      observationsTotal = listObservations({ agentDir, cwd, scope: "all", limit: 200 }).total;
    } catch (error) {
      observationsOk = false;
      observationsError = error instanceof Error ? error.message : String(error);
    }

    const checks: Array<{ name: string; ok: boolean } & Record<string, unknown>> = [
      nodeCheck,
      sqliteCheck,
      { name: "globalConfig", ...globalConfig },
      { name: "projectConfig", ...projectConfig },
      {
        name: "daemon",
        ok: true,
        running: daemonInfo.running,
        socketPath: daemonInfo.socketPath,
        ...(daemonInfo.running
          ? {
              pid: daemonInfo.snapshot.pid,
              shards: daemonInfo.snapshot.shards.length,
              conversations: daemonInfo.snapshot.totalConversations,
            }
          : {}),
      },
      {
        name: "memory",
        ok: observationsOk,
        indexDir,
        ftsDbPath: fts.dbPath,
        ftsExists: fts.exists,
        ftsBytes: fts.bytes,
        observationsTotal,
        ...(observationsError ? { error: observationsError } : {}),
      },
    ];

    let linuxHostSummary:
      | {
          osId: string;
          isArchLike: boolean;
          isOmarchy: boolean;
          wayland: boolean;
          hyprland: boolean;
          hasSystemctl: boolean;
          hasOmarchyNotify: boolean;
          hasBwrap: boolean;
          systemdServiceInstalled: boolean;
          systemdServiceActive?: string;
          omarchyPluginInstalled: boolean;
        }
      | undefined;
    if (process.platform === "linux") {
      try {
        const omarchy = await import("../linux/omarchy.js");
        const envOpt = io.env ? { env: io.env } : {};
        const host = omarchy.detectLinuxHost(envOpt);
        const service = omarchy.getSystemdUserServiceStatus(envOpt);
        const plugin = omarchy.getOmarchyShellPluginStatus(envOpt);
        linuxHostSummary = {
          osId: host.osRelease.id || "linux",
          isArchLike: host.isArchLike,
          isOmarchy: host.isOmarchy,
          wayland: host.wayland,
          hyprland: host.hyprland,
          hasSystemctl: host.hasSystemctl,
          hasOmarchyNotify: host.hasOmarchyNotify,
          hasBwrap: host.hasBwrap,
          systemdServiceInstalled: service.installed,
          ...(service.activeState ? { systemdServiceActive: service.activeState } : {}),
          omarchyPluginInstalled: plugin.installed,
        };
        checks.push({
          name: "linuxHost",
          ok: true,
          ...host,
          systemdServiceInstalled: service.installed,
          ...(service.activeState ? { systemdServiceActive: service.activeState } : {}),
          omarchyPluginInstalled: plugin.installed,
        });
      } catch {
        // Non-fatal informational check.
      }
    }

    const warnings: string[] = [];
    if (globalConfig.legacyPiRunner) {
      warnings.push(`Global config (${globalConfig.path}) sets agents.runner: "pi"; consider migrating to "pi-durable"`);
    }
    if (projectConfig.legacyPiRunner) {
      warnings.push(`Project config (${projectConfig.path}) sets agents.runner: "pi"; consider migrating to "pi-durable"`);
    }
    const daemonBaseDir = path.dirname(daemonInfo.stateDir);
    const activeStateName = path.basename(daemonInfo.stateDir);
    try {
      const legacyDaemonDirs = fs
        .readdirSync(daemonBaseDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== activeStateName && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .sort();
      if (legacyDaemonDirs.length > 0) {
        warnings.push(
          `Legacy daemon state directories in ${daemonBaseDir}: ${legacyDaemonDirs.join(", ")} (run "pi-fabric daemon gc --prune-legacy-dirs")`,
        );
      }
    } catch {
      // Missing daemon base directory is normal before first daemon start.
    }

    const ok = checks.every((check) => check.ok);
    const report = { ok, cwd, agentDir, checks, ...(warnings.length > 0 ? { warnings } : {}) };
    if (json) {
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      io.stdout.write(`pi-fabric doctor: ${ok ? "OK" : "FAIL"}\n`);
      io.stdout.write(`  node:          ${nodeCheck.ok ? "ok" : "fail"} (${nodeCheck.version})\n`);
      io.stdout.write(`  sqlite/fts5:   ${sqliteCheck.ok ? "ok" : `fail (${sqliteCheck.error ?? "unavailable"})`}\n`);
      io.stdout.write(`  global config: ${globalConfig.status} (${globalConfig.path})${globalConfig.error ? ` [${globalConfig.error}]` : ""}\n`);
      io.stdout.write(`  project config:${projectConfig.status} (${projectConfig.path})${projectConfig.error ? ` [${projectConfig.error}]` : ""}\n`);
      io.stdout.write(
        daemonInfo.running
          ? `  daemon:        running pid=${daemonInfo.snapshot.pid} shards=${daemonInfo.snapshot.shards.length} conversations=${daemonInfo.snapshot.totalConversations}\n`
          : `  daemon:        stopped (${daemonInfo.socketPath})\n`,
      );
      io.stdout.write(`  memory:        observations=${observationsTotal} fts=${fts.exists ? `${fts.bytes}B` : "none"}\n`);
      if (linuxHostSummary) {
        io.stdout.write(
          `  linux/omarchy: os=${linuxHostSummary.osId} omarchy=${linuxHostSummary.isOmarchy} wayland=${linuxHostSummary.wayland} hyprland=${linuxHostSummary.hyprland} service=${linuxHostSummary.systemdServiceInstalled ? (linuxHostSummary.systemdServiceActive ?? "installed") : "none"} widget=${linuxHostSummary.omarchyPluginInstalled ? "installed" : "none"}\n`,
        );
      }
      for (const warning of warnings) {
        io.stdout.write(`  warning:       ${warning}\n`);
      }
    }
    return ok ? 0 : 1;
  } catch (error) {
    io.stderr.write(`pi-fabric doctor: ${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof UsageError) {
      io.stderr.write(`${DOCTOR_USAGE}\n`);
      return 2;
    }
    return 1;
  }
}

const STATUS_USAGE = [
  "Usage: pi-fabric status [--cwd <dir>] [--agent-dir <dir>] [--runtime-dir <dir>] [--state-dir <dir>] [--json]",
].join("\n");

export async function runStatusCli(argv: string[], io: CliIo = DEFAULT_IO()): Promise<number> {
  try {
    const { positionals, flags } = parseCliFlags(argv, {
      booleanFlags: new Set(["json"]),
      valueFlags: new Set(["cwd", "agent-dir", "runtime-dir", "state-dir"]),
    });
    if (flags.has("help")) {
      io.stdout.write(`${STATUS_USAGE}\n`);
      return 0;
    }
    if (positionals.length > 0) {
      throw new UsageError(`Unexpected argument: ${positionals[0]}`);
    }

    const { explicitCwd, cwd, agentDir, runtimeDir, stateDir } = resolveWorkspacePaths(flags, io);
    const json = flags.get("json") === true;

    const daemonInfo = await connectDaemonStatus({
      agentDir,
      ...(runtimeDir ? { runtimeDir } : {}),
      ...(stateDir ? { stateDir } : {}),
    });
    const globalConfig = inspectConfigFile(path.join(agentDir, "fabric.json"));
    const projectConfig = inspectConfigFile(path.join(cwd, ".pi", "fabric.json"));
    const indexDir = resolveMemoryIndexDir(agentDir, cwd, globalConfig, projectConfig);
    const fts = inspectFtsFile(indexDir);

    const safeProgramCount = async (directory: string): Promise<number> => {
      try {
        return (await new ProgramStore(directory).list()).length;
      } catch {
        return 0;
      }
    };

    const projectPrograms = await safeProgramCount(resolveProjectProgramsDir(cwd, explicitCwd));
    const globalPrograms = await safeProgramCount(globalProgramsDirectory(agentDir));
    let observationsTotal = 0;
    try {
      observationsTotal = listObservations({ agentDir, cwd, scope: "all", limit: 200 }).total;
    } catch {
      observationsTotal = 0;
    }

    const report = {
      cwd,
      agentDir,
      daemon: daemonInfo.running
        ? {
            running: true,
            runtimeDir: daemonInfo.runtimeDir,
            ...daemonInfo.snapshot,
          }
        : daemonInfo,
      programs: {
        project: projectPrograms,
        global: globalPrograms,
        total: projectPrograms + globalPrograms,
      },
      observations: {
        total: observationsTotal,
      },
      memoryFts: {
        exists: fts.exists,
        dbPath: fts.dbPath,
        bytes: fts.bytes,
      },
    };

    if (json) {
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      io.stdout.write(
        daemonInfo.running
          ? `Daemon: running (pid ${daemonInfo.snapshot.pid}, shards=${daemonInfo.snapshot.shards.length}, active=${daemonInfo.snapshot.activeConversations}, total=${daemonInfo.snapshot.totalConversations})\n`
          : `Daemon: stopped (${daemonInfo.socketPath})\n`,
      );
      io.stdout.write(`Programs: ${projectPrograms + globalPrograms} (project=${projectPrograms}, global=${globalPrograms})\n`);
      io.stdout.write(`Memory observations: ${observationsTotal}\n`);
      io.stdout.write(`Memory FTS index: ${fts.exists ? `${fts.bytes}B (${fts.dbPath})` : `not built (${fts.dbPath})`}\n`);
    }
    return 0;
  } catch (error) {
    io.stderr.write(`pi-fabric status: ${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof UsageError) {
      io.stderr.write(`${STATUS_USAGE}\n`);
      return 2;
    }
    return 1;
  }
}

const PROGRAMS_USAGE = [
  "Usage:",
  "  pi-fabric programs list [--scope project|global|all] [--status candidate|promoted|retired] [--name <name>] [--cwd <dir>] [--agent-dir <dir>] [--json]",
  "  pi-fabric programs show <ref> [--scope project|global|all] [--cwd <dir>] [--agent-dir <dir>] [--json]",
].join("\n");

const PROGRAM_SCOPES = new Set(["project", "global", "all"]);
const PROGRAM_STATUSES = new Set<FabricProgramStatus>(["candidate", "promoted", "retired"]);

export async function runProgramsCli(argv: string[], io: CliIo = DEFAULT_IO()): Promise<number> {
  try {
    const [subcommand, ...rest] = argv;
    if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
      io.stdout.write(`${PROGRAMS_USAGE}\n`);
      return subcommand ? 0 : 2;
    }
    if (subcommand !== "list" && subcommand !== "show") {
      throw new UsageError(`Unknown programs subcommand: ${subcommand}`);
    }

    const { positionals, flags } = parseCliFlags(rest, {
      booleanFlags: new Set(["json"]),
      valueFlags: new Set(["scope", "status", "name", "cwd", "agent-dir"]),
    });
    if (flags.has("help")) {
      io.stdout.write(`${PROGRAMS_USAGE}\n`);
      return 0;
    }

    const scope = stringFlag(flags, "scope") ?? "all";
    if (!PROGRAM_SCOPES.has(scope)) {
      throw new UsageError(`Invalid --scope: ${scope}`);
    }
    const json = flags.get("json") === true;
    const { explicitCwd, cwd, agentDir } = resolveWorkspacePaths(flags, io);
    const projectDir = resolveProjectProgramsDir(cwd, explicitCwd);
    const globalDir = globalProgramsDirectory(agentDir);

    if (subcommand === "list") {
      if (positionals.length > 0) throw new UsageError(`Unexpected argument: ${positionals[0]}`);
      const status = stringFlag(flags, "status");
      if (status !== undefined && !PROGRAM_STATUSES.has(status as FabricProgramStatus)) {
        throw new UsageError(`Invalid --status: ${status}`);
      }
      const name = stringFlag(flags, "name");
      const filter = {
        ...(status ? { status: status as FabricProgramStatus } : {}),
        ...(name ? { name } : {}),
      };
      const items: Array<FabricProgramSummary & { scope: "project" | "global" }> = [];
      if (scope === "project" || scope === "all") {
        for (const summary of await new ProgramStore(projectDir).list(filter)) {
          items.push({ ...summary, scope: "project" });
        }
      }
      if (scope === "global" || scope === "all") {
        for (const summary of await new ProgramStore(globalDir).list(filter)) {
          items.push({ ...summary, scope: "global" });
        }
      }
      items.sort((left, right) => left.name.localeCompare(right.name) || right.createdAt - left.createdAt);
      if (json) {
        io.stdout.write(`${JSON.stringify({ count: items.length, programs: items }, null, 2)}\n`);
      } else if (items.length === 0) {
        io.stdout.write("No saved programs\n");
      } else {
        for (const item of items) {
          const runtime = item.kernel ? `${item.kind}/${item.kernel}` : item.kind;
          const desc = item.description ? `  ${item.description}` : "";
          io.stdout.write(`${item.scope}  ${item.status}  ${runtime}  ${item.ref}${desc}\n`);
        }
      }
      return 0;
    }

    if (flags.has("status") || flags.has("name")) {
      throw new UsageError("programs show takes no --status or --name");
    }
    const [ref, extra] = positionals;
    if (!ref || extra !== undefined) {
      throw new UsageError("programs show requires exactly one <ref>");
    }

    const candidates: Array<{ scope: "project" | "global"; dir: string }> = [];
    if (scope === "project" || scope === "all") candidates.push({ scope: "project", dir: projectDir });
    if (scope === "global" || scope === "all") candidates.push({ scope: "global", dir: globalDir });

    let found: { scope: "project" | "global"; record: FabricProgramRecord } | undefined;
    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        const record = await new ProgramStore(candidate.dir).resolve(ref);
        found = { scope: candidate.scope, record };
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!found) {
      throw lastError instanceof Error ? lastError : new Error(`Unknown program: ${ref}`);
    }

    if (json) {
      io.stdout.write(`${JSON.stringify({ scope: found.scope, ...found.record }, null, 2)}\n`);
    } else {
      const { record } = found;
      io.stdout.write(`name: ${record.name}\n`);
      io.stdout.write(`scope: ${found.scope}\n`);
      io.stdout.write(`status: ${record.status}\n`);
      io.stdout.write(`kind: ${record.kind}${record.kernel ? ` (${record.kernel})` : ""}\n`);
      io.stdout.write(`digest: ${record.digest}\n`);
      if (record.description) io.stdout.write(`description: ${record.description}\n`);
      if (record.code !== undefined) io.stdout.write(`\n${record.code.trimEnd()}\n`);
      else if (record.jevProgram !== undefined) {
        io.stdout.write(`\n${JSON.stringify(record.jevProgram, null, 2)}\n`);
      }
    }
    return 0;
  } catch (error) {
    io.stderr.write(`pi-fabric programs: ${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof UsageError) {
      io.stderr.write(`${PROGRAMS_USAGE}\n`);
      return 2;
    }
    return 1;
  }
}

const MEMORY_USAGE = [
  "Usage:",
  "  pi-fabric memory status [--cwd <dir>] [--agent-dir <dir>] [--json]",
  "  pi-fabric memory observations [--scope project|global|all] [--kind correction|preference|fact|pattern] [--query <text>] [--limit <n>] [--include-superseded] [--cwd <dir>] [--agent-dir <dir>] [--json]",
].join("\n");

const OBSERVATION_SCOPES = new Set(["project", "global", "all"]);
const OBSERVATION_KINDS = new Set<MemoryObservationKind>(["correction", "preference", "fact", "pattern"]);

const readFtsDbStats = async (dbPath: string): Promise<{ sessions: number; entries: number } | undefined> => {
  let db: { prepare(sql: string): { get(): unknown }; close(): void } | undefined;
  try {
    const sqlite = await import("node:sqlite");
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const sessionsRow = db.prepare("SELECT COUNT(*) AS count FROM fts_sessions").get() as { count?: unknown } | undefined;
    const entriesRow = db.prepare("SELECT COUNT(*) AS count FROM fts_entries").get() as { count?: unknown } | undefined;
    return {
      sessions: Number(sessionsRow?.count ?? 0),
      entries: Number(entriesRow?.count ?? 0),
    };
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore cleanup errors during read-only close.
    }
  }
};

export async function runMemoryCli(argv: string[], io: CliIo = DEFAULT_IO()): Promise<number> {
  try {
    const [subcommand, ...rest] = argv;
    if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
      io.stdout.write(`${MEMORY_USAGE}\n`);
      return subcommand ? 0 : 2;
    }
    if (subcommand !== "status" && subcommand !== "observations") {
      throw new UsageError(`Unknown memory subcommand: ${subcommand}`);
    }

    const { positionals, flags } = parseCliFlags(rest, {
      booleanFlags: new Set(["json", "include-superseded"]),
      valueFlags: new Set(["cwd", "agent-dir", "scope", "kind", "query", "limit"]),
    });
    if (flags.has("help")) {
      io.stdout.write(`${MEMORY_USAGE}\n`);
      return 0;
    }
    if (positionals.length > 0) {
      throw new UsageError(`Unexpected argument: ${positionals[0]}`);
    }

    const { cwd, agentDir } = resolveWorkspacePaths(flags, io);
    const json = flags.get("json") === true;

    if (subcommand === "status") {
      if (
        flags.has("scope") ||
        flags.has("kind") ||
        flags.has("query") ||
        flags.has("limit") ||
        flags.has("include-superseded")
      ) {
        throw new UsageError("memory status accepts only --cwd, --agent-dir, and --json");
      }
      const sessionsDir = path.join(agentDir, "sessions");
      const projectSessionsDir = path.join(sessionsDir, encodeProjectSessionsDir(cwd));
      const projectSessions = countJsonlRecursive(projectSessionsDir);
      const totalSessions = countJsonlRecursive(sessionsDir);
      const globalConfig = inspectConfigFile(path.join(agentDir, "fabric.json"));
      const projectConfig = inspectConfigFile(path.join(cwd, ".pi", "fabric.json"));
      const indexDir = resolveMemoryIndexDir(agentDir, cwd, globalConfig, projectConfig);
      const fts = inspectFtsFile(indexDir);
      const ftsCounts = fts.exists ? await readFtsDbStats(fts.dbPath) : undefined;
      const projectObservations = listObservations({ agentDir, cwd, scope: "project", limit: 200 }).total;
      const globalObservations = listObservations({ agentDir, cwd, scope: "global", limit: 200 }).total;
      const report = {
        agentDir,
        cwd,
        sessionsDir,
        sessions: {
          project: projectSessions,
          total: totalSessions,
        },
        indexDir,
        fts: {
          dbPath: fts.dbPath,
          exists: fts.exists,
          bytes: fts.bytes,
          ...(ftsCounts ? { sessions: ftsCounts.sessions, entries: ftsCounts.entries } : {}),
        },
        observations: {
          project: projectObservations,
          global: globalObservations,
          total: projectObservations + globalObservations,
        },
      };
      if (json) {
        io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        io.stdout.write(`Sessions: project=${projectSessions} total=${totalSessions} (${sessionsDir})\n`);
        io.stdout.write(
          fts.exists
            ? `FTS index: ${fts.bytes}B (${fts.dbPath})${ftsCounts ? ` sessions=${ftsCounts.sessions} entries=${ftsCounts.entries}` : ""}\n`
            : `FTS index: not built (${fts.dbPath})\n`,
        );
        io.stdout.write(`Observations: total=${projectObservations + globalObservations} (project=${projectObservations}, global=${globalObservations})\n`);
      }
      return 0;
    }

    const scope = (stringFlag(flags, "scope") ?? "all") as MemoryObservationScope | "all";
    if (!OBSERVATION_SCOPES.has(scope)) {
      throw new UsageError(`Invalid --scope: ${String(scope)}`);
    }
    const kind = stringFlag(flags, "kind") as MemoryObservationKind | undefined;
    if (kind !== undefined && !OBSERVATION_KINDS.has(kind)) {
      throw new UsageError(`Invalid --kind: ${String(kind)}`);
    }
    const query = stringFlag(flags, "query");
    const limitFlag = stringFlag(flags, "limit");
    let limit: number | undefined;
    if (limitFlag !== undefined) {
      limit = Number(limitFlag);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new UsageError("--limit must be 1..200");
      }
    }
    const result = listObservations({
      agentDir,
      cwd,
      scope,
      ...(kind ? { kind } : {}),
      ...(query ? { query } : {}),
      ...(limit !== undefined ? { limit } : {}),
      includeSuperseded: flags.get("include-superseded") === true,
    });
    if (json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.observations.length === 0) {
      io.stdout.write("No observations\n");
    } else {
      for (const item of result.observations) {
        const tags = item.tags?.length ? ` [${item.tags.join(", ")}]` : "";
        io.stdout.write(`${item.scope}  ${item.kind}  ${item.id}  ${item.content}${tags}\n`);
      }
    }
    return 0;
  } catch (error) {
    io.stderr.write(`pi-fabric memory: ${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof UsageError) {
      io.stderr.write(`${MEMORY_USAGE}\n`);
      return 2;
    }
    return 1;
  }
}
