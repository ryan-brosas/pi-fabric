import fs from "node:fs";
import path from "node:path";
import { FabricDaemonClient } from "../daemon/client.js";
import { DecisionStore } from "../decisions/store.js";
import { MeshStore } from "../mesh/store.js";
import {
  resolveDaemonPaths,
  type DaemonConversationKind,
  type DaemonConversationStatus,
  type DaemonFactoryDependencyFailurePolicy,
  type DaemonFactoryJobStatus,
} from "../daemon/protocol.js";
import { InteractiveHostClient } from "./host/client.js";
import { type InteractiveHostStatusSnapshot } from "./host/protocol.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(1)} MiB`;
  return `${(mb / 1024).toFixed(2)} GiB`;
}

function formatDuration(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

interface PostMergeVerifySummary {
  command?: string;
  passed?: boolean;
  exitCode?: number;
  outputTail?: string;
}

function readPostMergeVerify(result: object): PostMergeVerifySummary | undefined {
  const raw: unknown = Reflect.get(result, "postMergeVerify");
  if (typeof raw !== "object" || raw === null) return undefined;
  const command = Reflect.get(raw, "command");
  const passed = Reflect.get(raw, "passed");
  let exitCode = Reflect.get(raw, "exitCode");
  let outputTail = Reflect.get(raw, "outputTail");
  const attempts = Reflect.get(raw, "attempts");
  if (Array.isArray(attempts) && attempts.length > 0) {
    const last: unknown = attempts[attempts.length - 1];
    if (typeof last === "object" && last !== null) {
      if (typeof exitCode !== "number") exitCode = Reflect.get(last, "exitCode");
      if (typeof outputTail !== "string") outputTail = Reflect.get(last, "outputTail");
    }
  }
  return {
    ...(typeof command === "string" ? { command } : {}),
    ...(typeof passed === "boolean" ? { passed } : {}),
    ...(typeof exitCode === "number" ? { exitCode } : {}),
    ...(typeof outputTail === "string" ? { outputTail } : {}),
  };
}

function daemonUsage(): string {
  return [
    "Usage: pi-fabric daemon <start|stop|status|ls|logs|abort|gc|jobs|job-diff|job-merge|schedules|actors|breakers|service|omarchy|widget> [options]",
    "",
    "Subcommands:",
    "  start            Ensure the shared sharded pi-durable daemon is running",
    "  stop             Gracefully shut down the shared daemon and all shards",
    "  status           Show daemon PID, uptime, sockets, shards, RSS, and conversation counts",
    "  ls               List conversations across all shards",
    "  logs             Show recent daemon log output",
    "  abort <id|--all> Abort a running daemon conversation (or all active runs)",
    "  gc               Prune old terminal conversations, jobs, and legacy state dirs",
    "  jobs             List or enqueue daemon factory background jobs (jobs [enqueue <prompt>])",
    "  job-diff <id>    Show diff for a factory job worktree",
    "  job-merge <id>   Merge a completed factory job worktree",
    "  schedules        List daemon factory schedules",
    "  actors           List daemon factory durable actors",
    "  breakers         List or reset daemon factory circuit breakers (breakers [reset <scopeKey>])",
    "  service          Manage systemd --user unit (<install|uninstall|status>)",
    "  omarchy          Manage Omarchy integration & widget (<status|install-plugin|uninstall-plugin>)",
    "  widget           Emit a compact snapshot for bar widgets (daemon + factory + open decisions)",
    "",
    "Options:",
    "  --json                        Emit JSON output",
    "  --all                         Abort every active conversation (abort)",
    "  --dry-run                     Preview GC or service/plugin changes without writing",
    "  --older-than-days <n>         Prune terminal items older than N days (gc, default 30)",
    "  --prune-legacy-dirs           Remove non-v1 sibling directories in state parent (gc)",
    "  --prune-parked-worktrees      Remove parked worktrees on terminal conversations (gc)",
    "  --prune-closed-breakers       Remove stale closed non-global circuit breakers (gc)",
    "  --depends-on <ids>            Comma-separated or repeatable upstream job IDs (jobs enqueue)",
    "  --on-dep-failure <policy>     DAG failure policy: fail, block, or skip (jobs enqueue)",
    "  --parent-job-id <id>          Parent factory job ID for DAG lineage (jobs enqueue)",
    "  --pool <name>                 Target factory job pool (jobs enqueue)",
    "  --max-shards <n>              Max shard processes (start, service install)",
    "  --idle-exit-ms <ms>           Idle shutdown delay in ms, 0 disables (start, service install)",
    "  --context-retention-ms <ms>   Inactive conversation eviction window (start)",
    "  --document-retention-ms <ms>  Inactive document eviction window (start)",
    "  --bridge-pi-extensions <bool> Enable/disable Pi ExtensionAPI bridging (start)",
    "  --desktop-notifications [b]   Opt-in Linux desktop notifications on job settlement (start, service)",
    "  --no-enable                   Do not run systemctl --user enable/disable (service)",
    "  --no-reload                   Do not run omarchy-shell shell reloadPlugins (omarchy)",
    "  --put-bar                     Place widget on the Omarchy bar on install (omarchy install-plugin)",
    "  --section <left|center|right> Bar section when using --put-bar (default right)",
    "  --unit-dir <dir>              Override systemd --user unit directory (service)",
    "  --target-dir <dir>            Override Omarchy plugin target directory (omarchy)",
    "  --mesh-root <dir>             Override Fabric mesh root for open decision count (widget)",
    "  --cwd <dir>                   Filter conversations/actors by cwd (ls, actors, widget)",
    "  --kind <session|agent|actor>  Filter conversations by kind (ls)",
    "  --status <status>             Filter conversations or jobs by status (ls, jobs)",
    "  --strategy <mode>             Merge strategy for job-merge (ff-only, merge, squash)",
    "  --cleanup                     Remove worktree after successful job-merge",
    "  --max-chars <n>               Max diff patch chars for job-diff",
    "  --commit-message <msg>        Commit message override for job-merge",
    "  --verify <cmd>                Run post-merge verification command (job-merge)",
    "  --limit <n>                   Max rows to list (ls, jobs, default 50)",
    "  --lines <n>                   Log lines to print (logs, default 50)",
    "  --agent-dir <dir>             Override Pi agent directory",
    "  --state-dir <dir>             Override daemon state directory",
    "  --runtime-dir <dir>           Override daemon runtime directory",
  ].join("\n");
}

interface DaemonSubOptions {
  json: boolean;
  all: boolean;
  dryRun: boolean;
  olderThanDays?: number;
  pruneLegacyDirs: boolean;
  pruneParkedWorktrees: boolean;
  pruneClosedBreakers: boolean;
  dependsOn: string[];
  onDepFailure?: DaemonFactoryDependencyFailurePolicy;
  parentJobId?: string;
  pool?: string;
  targetId?: string;
  positionalArgs: string[];
  maxShards?: number;
  idleExitMs?: number;
  contextRetentionMs?: number;
  documentRetentionMs?: number;
  bridgePiExtensions?: boolean;
  desktopNotifications?: boolean;
  noEnable: boolean;
  noReload: boolean;
  putBar: boolean;
  section?: "left" | "center" | "right";
  unitDir?: string;
  targetDir?: string;
  meshRoot?: string;
  cwd?: string;
  kind?: DaemonConversationKind;
  status?: string;
  strategy?: "ff-only" | "merge" | "squash";
  cleanup: boolean;
  maxChars?: number;
  commitMessage?: string;
  verify?: string;
  limit: number;
  lines: number;
  agentDir?: string;
  stateDir?: string;
  runtimeDir?: string;
}

function parseDaemonOptions(argv: string[]): DaemonSubOptions {
  const opts: DaemonSubOptions = {
    json: false,
    all: false,
    dryRun: false,
    pruneLegacyDirs: false,
    pruneParkedWorktrees: false,
    pruneClosedBreakers: false,
    dependsOn: [],
    positionalArgs: [],
    noEnable: false,
    noReload: false,
    putBar: false,
    cleanup: false,
    limit: 50,
    lines: 50,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const take = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      return next;
    };
    switch (arg) {
      case "--json":
        opts.json = true;
        break;
      case "--all":
        opts.all = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--older-than-days":
        opts.olderThanDays = Number.parseFloat(take());
        break;
      case "--prune-legacy-dirs":
        opts.pruneLegacyDirs = true;
        break;
      case "--prune-parked-worktrees":
        opts.pruneParkedWorktrees = true;
        break;
      case "--prune-closed-breakers":
        opts.pruneClosedBreakers = true;
        break;
      case "--depends-on": {
        const raw = take();
        for (const item of raw.split(",")) {
          const id = item.trim();
          if (id) opts.dependsOn.push(id);
        }
        break;
      }
      case "--on-dep-failure": {
        const policy = take();
        if (policy !== "fail" && policy !== "block" && policy !== "skip") {
          throw new Error(`Invalid --on-dep-failure value: ${policy} (expected fail, block, or skip)`);
        }
        opts.onDepFailure = policy;
        break;
      }
      case "--parent-job-id": {
        const id = take().trim();
        if (!id) throw new Error("--parent-job-id must be non-empty");
        opts.parentJobId = id;
        break;
      }
      case "--pool": {
        const pool = take().trim();
        if (!pool) throw new Error("--pool must be non-empty");
        opts.pool = pool;
        break;
      }
      case "--max-shards":
        opts.maxShards = Number.parseInt(take(), 10);
        break;
      case "--idle-exit-ms":
        opts.idleExitMs = Number.parseInt(take(), 10);
        break;
      case "--context-retention-ms":
        opts.contextRetentionMs = Number.parseInt(take(), 10);
        break;
      case "--document-retention-ms":
        opts.documentRetentionMs = Number.parseInt(take(), 10);
        break;
      case "--bridge-pi-extensions": {
        const val = take();
        if (val !== "true" && val !== "false") {
          throw new Error(`Invalid --bridge-pi-extensions value: ${val} (expected true or false)`);
        }
        opts.bridgePiExtensions = val === "true";
        break;
      }
      case "--desktop-notifications": {
        const next = argv[i + 1];
        if (next === "true" || next === "false") {
          opts.desktopNotifications = next === "true";
          i += 1;
        } else if (!next || next.startsWith("-")) {
          opts.desktopNotifications = true;
        } else {
          throw new Error(`Invalid --desktop-notifications value: ${next} (expected true or false)`);
        }
        break;
      }
      case "--no-enable":
        opts.noEnable = true;
        break;
      case "--no-reload":
        opts.noReload = true;
        break;
      case "--put-bar":
        opts.putBar = true;
        break;
      case "--section": {
        const section = take();
        if (section !== "left" && section !== "center" && section !== "right") {
          throw new Error(`Invalid --section value: ${section} (expected left, center, or right)`);
        }
        opts.section = section;
        break;
      }
      case "--unit-dir":
        opts.unitDir = path.resolve(take());
        break;
      case "--target-dir":
        opts.targetDir = path.resolve(take());
        break;
      case "--mesh-root":
        opts.meshRoot = path.resolve(take());
        break;
      case "--cwd":
        opts.cwd = path.resolve(take());
        break;
      case "--kind":
        opts.kind = take() as DaemonConversationKind;
        break;
      case "--status":
        opts.status = take() as DaemonConversationStatus;
        break;
      case "--strategy": {
        const strategy = take();
        if (strategy !== "ff-only" && strategy !== "merge" && strategy !== "squash") {
          throw new Error("--strategy must be ff-only, merge, or squash");
        }
        opts.strategy = strategy;
        break;
      }
      case "--cleanup":
        opts.cleanup = true;
        break;
      case "--max-chars":
        opts.maxChars = Number.parseInt(take(), 10);
        break;
      case "--commit-message":
        opts.commitMessage = take();
        break;
      case "--verify": {
        const cmd = take().trim();
        if (!cmd) throw new Error("--verify must be a non-empty command");
        opts.verify = cmd;
        break;
      }
      case "--limit":
        opts.limit = Number.parseInt(take(), 10);
        break;
      case "--lines":
        opts.lines = Number.parseInt(take(), 10);
        break;
      case "--agent-dir":
        opts.agentDir = path.resolve(take());
        break;
      case "--state-dir":
        opts.stateDir = path.resolve(take());
        break;
      case "--runtime-dir":
        opts.runtimeDir = path.resolve(take());
        break;
      default:
        if (!arg.startsWith("-")) {
          if (opts.targetId === undefined) {
            opts.targetId = arg;
          }
          opts.positionalArgs.push(arg);
          break;
        }
        throw new Error(`Unknown daemon option: ${arg}`);
    }
  }
  return opts;
}

async function runDaemonBreakersCli(
  opts: { json: boolean; positionalArgs: string[] },
  pathOpts: { agentDir?: string; stateDir?: string; runtimeDir?: string },
): Promise<number> {
  const action = opts.positionalArgs[0];
  if (action === "reset") {
    const scopeKey = opts.positionalArgs[1]?.trim();
    if (!scopeKey || opts.positionalArgs.length > 2) {
      process.stderr.write("Usage: pi-fabric daemon breakers reset <scopeKey>\n");
      return 2;
    }
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ reset: false, running: false })}\n`);
      } else {
        process.stderr.write("pi-fabric daemon is not running.\n");
      }
      return 1;
    }
    try {
      const result = await client.factoryResetBreaker(scopeKey);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.reset) {
        process.stdout.write(`Circuit breaker ${scopeKey} reset.\n`);
      } else {
        process.stdout.write(`No circuit breaker found for ${scopeKey}.\n`);
      }
      return 0;
    } finally {
      client.close();
    }
  }
  if (action !== undefined) {
    process.stderr.write(`pi-fabric daemon breakers: unknown action ${JSON.stringify(action)} (expected reset <scopeKey>)\n`);
    return 2;
  }

  const client = await FabricDaemonClient.connectExisting(pathOpts);
  if (!client) {
    if (opts.json) process.stdout.write("[]\n");
    else process.stdout.write("pi-fabric daemon is not running.\n");
    return 0;
  }
  try {
    const breakers = await client.factoryListBreakers();
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(breakers, null, 2)}\n`);
      return 0;
    }
    if (breakers.length === 0) {
      process.stdout.write("No factory circuit breakers found.\n");
      return 0;
    }
    const header = `${"SCOPE".padEnd(28)} ${"STATE".padEnd(10)} ${"FAILS".padEnd(6)} ${"SPEND_USD".padEnd(10)} ${"TRIGGERS".padEnd(9)} ${"OPEN_UNTIL".padEnd(24)} REASON`;
    process.stdout.write(`${header}\n${"-".repeat(header.length + 12)}\n`);
    for (const breaker of breakers) {
      const openUntil = breaker.openUntil !== undefined ? new Date(breaker.openUntil).toISOString() : "-";
      const spend = `$${breaker.windowSpendUsd.toFixed(4)}`;
      const reason = breaker.trippedReason ?? "-";
      process.stdout.write(
        `${breaker.scopeKey.padEnd(28)} ${breaker.state.padEnd(10)} ${String(breaker.consecutiveFailures).padEnd(6)} ${spend.padEnd(10)} ${String(breaker.windowTriggers).padEnd(9)} ${openUntil.padEnd(24)} ${reason}\n`,
      );
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runDaemonJobsCli(
  opts: DaemonSubOptions,
  pathOpts: { agentDir?: string; stateDir?: string; runtimeDir?: string },
): Promise<number> {
  const action = opts.positionalArgs[0];
  if (action === "enqueue") {
    const prompt = opts.positionalArgs.slice(1).join(" ").trim();
    if (!prompt) {
      process.stderr.write(
        "Usage: pi-fabric daemon jobs enqueue <prompt> [--depends-on <id,...>] [--on-dep-failure <fail|block|skip>] [--parent-job-id <id>] [--pool <pool>] [--cwd <dir>] [--json]\n",
      );
      return 2;
    }
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      if (opts.json) process.stdout.write(`${JSON.stringify({ running: false })}\n`);
      else process.stderr.write("pi-fabric daemon is not running.\n");
      return 1;
    }
    try {
      const job = await client.factoryEnqueueJob({
        kind: "prompt",
        prompt,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.pool ? { pool: opts.pool } : {}),
        ...(opts.dependsOn.length > 0 ? { dependsOn: opts.dependsOn } : {}),
        ...(opts.onDepFailure ? { onDependencyFailure: opts.onDepFailure } : {}),
        ...(opts.parentJobId ? { parentJobId: opts.parentJobId } : {}),
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(job, null, 2)}\n`);
      } else {
        const depsPart = job.dependsOn?.length ? ` dependsOn=${job.dependsOn.join(",")}` : "";
        process.stdout.write(`Enqueued job ${job.id} (status=${job.status}, pool=${job.pool}${depsPart})\n`);
      }
      return 0;
    } finally {
      client.close();
    }
  }
  if (action !== undefined) {
    process.stderr.write(`pi-fabric daemon jobs: unknown action ${JSON.stringify(action)} (expected enqueue <prompt>)\n`);
    return 2;
  }

  const client = await FabricDaemonClient.connectExisting(pathOpts);
  if (!client) {
    if (opts.json) process.stdout.write("[]\n");
    else process.stdout.write("pi-fabric daemon is not running.\n");
    return 0;
  }
  try {
    const { jobs } = await client.factoryListJobs({
      ...(opts.status ? { status: opts.status as DaemonFactoryJobStatus } : {}),
      limit: opts.limit,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(jobs, null, 2)}\n`);
      return 0;
    }
    if (jobs.length === 0) {
      process.stdout.write("No factory jobs found.\n");
      return 0;
    }
    for (const job of jobs) {
      process.stdout.write(
        `${job.id.padEnd(22)} ${job.kind.padEnd(11)} ${job.status.padEnd(11)} pool=${job.pool} attempts=${job.attempts}/${job.maxAttempts} cwd=${job.cwd}\n`,
      );
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runDaemonWidgetCli(
  opts: DaemonSubOptions,
  pathOpts: { agentDir?: string; stateDir?: string; runtimeDir?: string },
): Promise<number> {
  const client = await FabricDaemonClient.connectExisting(pathOpts);
  let running = false;
  let pid: number | undefined;
  let uptimeMs = 0;
  let shards = 0;
  let maxShards = 0;
  let activeConversations = 0;
  let totalConversations = 0;
  let activeJobs = 0;
  let queuedJobs = 0;
  let waitingDepsJobs = 0;
  let retryWaitJobs = 0;
  let deadLetterJobs = 0;
  let enabledSchedules = 0;
  let enabledActors = 0;
  let openBreakers = 0;
  let rollingSpendUsd = 0;
  let parkedWorktrees = 0;
  if (client) {
    try {
      const status = await client.status();
      running = true;
      pid = status.pid;
      uptimeMs = status.uptimeMs;
      shards = status.shards.length;
      maxShards = status.maxShards;
      activeConversations = status.activeConversations;
      totalConversations = status.totalConversations;
      if (status.factory) {
        activeJobs = status.factory.activeJobs;
        queuedJobs = status.factory.jobs.Queued ?? 0;
        waitingDepsJobs = status.factory.jobs.WaitingDeps ?? 0;
        retryWaitJobs = status.factory.jobs.RetryWait ?? 0;
        deadLetterJobs = status.factory.jobs.DeadLetter ?? 0;
        enabledSchedules = status.factory.enabledSchedules;
        enabledActors = status.factory.enabledActors;
        openBreakers = status.factory.openBreakers ?? 0;
        rollingSpendUsd = status.factory.rollingSpendUsd ?? 0;
        parkedWorktrees = status.factory.parkedWorktrees ?? 0;
      }
    } finally {
      client.close();
    }
  }

  const meshRootCandidate =
    opts.meshRoot ??
    process.env.PI_FABRIC_MESH_ROOT ??
    path.join(opts.cwd ?? process.cwd(), ".pi", "fabric", "mesh");
  let openDecisions = 0;
  if (fs.statSync(meshRootCandidate, { throwIfNoEntry: false })?.isDirectory()) {
    try {
      const decisionStore = new DecisionStore(
        new MeshStore(path.resolve(meshRootCandidate), 256 * 1024, 500),
        { id: "widget:reader", name: "widget", kind: "main" },
      );
      const open = await decisionStore.list({ status: "open", limit: 200 });
      openDecisions = open.length;
    } catch {
      openDecisions = 0;
    }
  }

  let isOmarchy = false;
  if (process.platform === "linux") {
    try {
      const omarchy = await import("../linux/omarchy.js");
      isOmarchy = omarchy.detectLinuxHost().isOmarchy;
    } catch {
      isOmarchy = false;
    }
  }

  const snapshot = {
    running,
    ...(pid !== undefined ? { pid } : {}),
    uptimeMs,
    shards,
    maxShards,
    activeConversations,
    totalConversations,
    activeJobs,
    queuedJobs,
    waitingDepsJobs,
    retryWaitJobs,
    deadLetterJobs,
    enabledSchedules,
    enabledActors,
    openBreakers,
    rollingSpendUsd,
    parkedWorktrees,
    openDecisions,
    isOmarchy,
  };
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(snapshot)}\n`);
  } else {
    process.stdout.write(
      `${running ? `running(pid=${pid})` : "stopped"} jobs=${activeJobs} queued=${queuedJobs} waitingDeps=${waitingDepsJobs} deadLetter=${deadLetterJobs} breakers=${openBreakers} spend=$${rollingSpendUsd.toFixed(2)} parked=${parkedWorktrees} actors=${enabledActors} decisions=${openDecisions}\n`,
    );
  }
  return 0;
}

export async function runDaemonCli(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    process.stdout.write(`${daemonUsage()}\n`);
    return sub ? 0 : 2;
  }
  const opts = parseDaemonOptions(rest);
  const pathOpts = {
    ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
    ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
    ...(opts.runtimeDir ? { runtimeDir: opts.runtimeDir } : {}),
  };

  if (sub === "start") {
    const client = await FabricDaemonClient.ensureConnected({
      ...pathOpts,
      ...(opts.maxShards !== undefined ? { maxShards: opts.maxShards } : {}),
      ...(opts.idleExitMs !== undefined ? { idleExitMs: opts.idleExitMs } : {}),
      ...(opts.contextRetentionMs !== undefined ? { contextRetentionMs: opts.contextRetentionMs } : {}),
      ...(opts.documentRetentionMs !== undefined ? { documentRetentionMs: opts.documentRetentionMs } : {}),
      ...(opts.bridgePiExtensions !== undefined ? { bridgePiExtensions: opts.bridgePiExtensions } : {}),
      ...(opts.desktopNotifications !== undefined ? { desktopNotifications: opts.desktopNotifications } : {}),
    });
    try {
      const status = await client.status();
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ running: true, ...status }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `pi-fabric daemon running (pid ${status.pid}, ${status.shards.length}/${status.maxShards} shards, socket ${status.socketPath})\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "stop") {
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    const uiHostClients = await InteractiveHostClient.connectAllExisting(
      opts.agentDir ? { agentDir: opts.agentDir } : {},
    );
    const wasRunning = Boolean(client || uiHostClients.length > 0);
    if (client) {
      try {
        await client.shutdown();
      } catch {
        // Socket may close as server exits.
      } finally {
        client.close();
      }
    }
    await Promise.allSettled(
      uiHostClients.map(async (uiHostClient) => {
        try {
          await uiHostClient.shutdownHost();
        } catch {
          // Socket may close as server exits.
        } finally {
          uiHostClient.close();
        }
      }),
    );
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ stopped: true, wasRunning, daemonWasRunning: Boolean(client), interactiveHostWasRunning: uiHostClients.length > 0, interactiveHostShardsStopped: uiHostClients.length })}\n`,
      );
    } else if (!wasRunning) {
      process.stdout.write("pi-fabric daemon is not running.\n");
    } else {
      process.stdout.write("pi-fabric daemon stopped.\n");
    }
    return 0;
  }

  if (sub === "status") {
    const paths = resolveDaemonPaths(pathOpts);
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    const uiHostClients = await InteractiveHostClient.connectAllExisting(
      opts.agentDir ? { agentDir: opts.agentDir } : {},
    );
    const uiHostStatuses: InteractiveHostStatusSnapshot[] = [];
    for (const uiHostClient of uiHostClients) {
      try {
        uiHostStatuses.push(await uiHostClient.status());
      } catch {
        // Ignore transient status failure.
      } finally {
        uiHostClient.close();
      }
    }
    const uiHostStatus = uiHostStatuses[0];
    const formatUiHostLines = (): string[] => {
      if (uiHostStatuses.length === 0) return [];
      const totalActive = uiHostStatuses.reduce((sum, s) => sum + s.activeWindows, 0);
      const totalDetached = uiHostStatuses.reduce((sum, s) => sum + s.detachedWindows, 0);
      const totalRss = uiHostStatuses.reduce((sum, s) => sum + s.rssBytes, 0);
      const totalHeap = uiHostStatuses.reduce((sum, s) => sum + s.heapUsedBytes, 0);
      if (uiHostStatuses.length === 1 && uiHostStatus) {
        return [
          `pi-fabric interactive UI host`,
          `  PID:            ${uiHostStatus.pid}`,
          `  Uptime:         ${formatDuration(uiHostStatus.uptimeMs)}`,
          `  Socket:         ${uiHostStatus.socketPath}`,
          `  Windows:        ${uiHostStatus.activeWindows} attached / ${uiHostStatus.detachedWindows} detached`,
          `  RSS:            ${formatBytes(uiHostStatus.rssBytes)} (heap ${formatBytes(uiHostStatus.heapUsedBytes)})`,
        ];
      }
      return [
        `pi-fabric interactive UI host (${uiHostStatuses.length} shards)`,
        `  Windows:        ${totalActive} attached / ${totalDetached} detached`,
        `  Total RSS:      ${formatBytes(totalRss)} (heap ${formatBytes(totalHeap)})`,
        ...uiHostStatuses.map(
          (s) =>
            `    ui-shard-${s.shardIndex}: pid=${s.pid} windows=${s.activeWindows}/${s.maxWindows} rss=${formatBytes(s.rssBytes)} heap=${formatBytes(s.heapUsedBytes)}`,
        ),
      ];
    };
    if (!client) {
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify({ running: false, socketPath: paths.socketPath, stateDir: paths.stateDir, buildHash: paths.buildHash, ...(uiHostStatus ? { interactiveHost: uiHostStatus, interactiveHosts: uiHostStatuses } : {}) }, null, 2)}\n`,
        );
      } else {
        process.stdout.write(`pi-fabric daemon is not running (socket: ${paths.socketPath})\n`);
        const uiLines = formatUiHostLines();
        if (uiLines.length > 0) process.stdout.write(`${uiLines.join("\n")}\n`);
      }
      return 0;
    }
    try {
      const status = await client.status();
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify({ running: true, ...status, ...(uiHostStatus ? { interactiveHost: uiHostStatus, interactiveHosts: uiHostStatuses } : {}) }, null, 2)}\n`,
        );
        return 0;
      }
      const lines = [
        `pi-fabric daemon`,
        `  PID:            ${status.pid}`,
        `  Uptime:         ${formatDuration(status.uptimeMs)}`,
        `  Build Hash:     ${status.buildHash}`,
        `  Socket:         ${status.socketPath}`,
        `  State Dir:      ${status.stateDir}`,
        `  Clients:        ${status.connectedClients}`,
        `  Conversations:  ${status.activeConversations} active / ${status.totalConversations} total`,
        `  Total RSS:      ${formatBytes(status.totalRssBytes)}`,
        `  Shards:         ${status.shards.length} open / ${status.maxShards} max`,
      ];
      for (const shard of status.shards) {
        lines.push(
          `    shard-${shard.shardId}: pid=${shard.pid}${shard.inProcess ? " (in-process)" : ""} rss=${formatBytes(shard.rssBytes)} heap=${formatBytes(shard.heapUsedBytes)} convs=${shard.activeConversations}/${shard.totalConversations}`,
        );
      }
      if (status.factory) {
        const f = status.factory;
        const breakerPart = f.openBreakers !== undefined ? `, openBreakers=${f.openBreakers}` : "";
        const spendPart = f.rollingSpendUsd !== undefined ? `, rollingSpendUsd=$${f.rollingSpendUsd.toFixed(4)}` : "";
        const waitingDepsPart = f.jobs.WaitingDeps > 0 ? `, waitingDeps=${f.jobs.WaitingDeps}` : "";
        const parkedPart = f.parkedWorktrees !== undefined ? `, parkedWorktrees=${f.parkedWorktrees}` : "";
        lines.push(
          `  Factory:        jobs=${f.activeJobs}/${f.maxConcurrent} active (${f.totalJobs} total${waitingDepsPart}), schedules=${f.enabledSchedules}/${f.schedules}, actors=${f.enabledActors}/${f.actors}, pins=${f.pins}${breakerPart}${spendPart}${parkedPart}`,
        );
      }
      const uiLines = formatUiHostLines();
      if (uiLines.length > 0) {
        lines.push(``, ...uiLines);
      }
      process.stdout.write(`${lines.join("\n")}\n`);
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "ls") {
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      if (opts.json) {
        process.stdout.write("[]\n");
      } else {
        process.stdout.write("pi-fabric daemon is not running.\n");
      }
      return 0;
    }
    try {
      const { conversations: items } = await client.listConversations({
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.kind ? { kind: opts.kind } : {}),
        ...(opts.status ? { status: opts.status as DaemonConversationStatus } : {}),
        limit: opts.limit,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
        return 0;
      }
      if (items.length === 0) {
        process.stdout.write("No conversations found.\n");
        return 0;
      }
      const header = `${"ID".padEnd(14)} ${"KIND".padEnd(8)} ${"STATUS".padEnd(9)} ${"SHARD".padEnd(6)} ${"MODEL".padEnd(28)} ${"NAME".padEnd(20)} CWD`;
      process.stdout.write(`${header}\n${"-".repeat(header.length + 12)}\n`);
      for (const item of items) {
        process.stdout.write(
          `${item.id.slice(0, 12).padEnd(14)} ${item.kind.padEnd(8)} ${item.status.padEnd(9)} ${String(item.shardId).padEnd(6)} ${(item.model ?? "-").slice(0, 26).padEnd(28)} ${item.name.slice(0, 18).padEnd(20)} ${item.cwd}\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "logs") {
    const paths = resolveDaemonPaths(pathOpts);
    if (!fs.existsSync(paths.logPath)) {
      process.stdout.write(`No daemon log at ${paths.logPath}\n`);
      return 0;
    }
    const content = fs.readFileSync(paths.logPath, "utf8");
    const lines = content.split(/\r?\n/);
    const tail = lines.slice(-Math.max(1, opts.lines)).join("\n");
    process.stdout.write(`${tail}\n`);
    return 0;
  }

  if (sub === "abort") {
    const abortAll = opts.all || opts.targetId === "all";
    if (!abortAll && !opts.targetId) {
      process.stderr.write("Usage: pi-fabric daemon abort <conversation-id|--all>\n");
      return 2;
    }
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ aborted: [], running: false })}\n`);
      } else {
        process.stdout.write("pi-fabric daemon is not running.\n");
      }
      return 0;
    }
    try {
      const aborted: string[] = [];
      if (abortAll) {
        const { conversations } = await client.listConversations({ limit: 500 });
        const active = conversations.filter(
          (c) => c.status === "running" || c.status === "sleeping" || c.status === "waiting",
        );
        for (const c of active) {
          await client.abort(c.id).catch(() => undefined);
          aborted.push(c.id);
        }
      } else {
        await client.abort(opts.targetId!);
        aborted.push(opts.targetId!);
      }
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ aborted })}\n`);
      } else if (aborted.length === 0) {
        process.stdout.write("No active daemon conversations to abort.\n");
      } else {
        process.stdout.write(`Abort requested for ${aborted.length} conversation(s): ${aborted.map((id) => id.slice(0, 12)).join(", ")}\n`);
      }
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "gc") {
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify({ running: false, dryRun: opts.dryRun, prunedConversations: 0, prunedFactoryJobs: 0, prunedLegacyDirs: [], prunedParkedWorktrees: 0, prunedClosedBreakers: 0, freedBytes: 0 })}\n`,
        );
      } else {
        process.stdout.write("pi-fabric daemon is not running.\n");
      }
      return 0;
    }
    try {
      const result = await client.gc({
        dryRun: opts.dryRun,
        ...(opts.olderThanDays !== undefined ? { olderThanDays: opts.olderThanDays } : {}),
        pruneLegacyDirs: opts.pruneLegacyDirs,
        pruneParkedWorktrees: opts.pruneParkedWorktrees,
        pruneClosedBreakers: opts.pruneClosedBreakers,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const mode = result.dryRun ? " (dry-run)" : "";
        process.stdout.write(
          `Daemon GC${mode}: conversations=${result.prunedConversations}, factoryJobs=${result.prunedFactoryJobs}, legacyDirs=${result.prunedLegacyDirs.length}, parkedWorktrees=${result.prunedParkedWorktrees ?? 0}, closedBreakers=${result.prunedClosedBreakers ?? 0}, freed=${formatBytes(result.freedBytes)}\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "jobs") {
    return runDaemonJobsCli(opts, pathOpts);
  }

  if (sub === "job-diff") {
    if (!opts.targetId) throw new Error("daemon job-diff requires <jobId>");
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      process.stderr.write("pi-fabric daemon is not running.\n");
      return 1;
    }
    try {
      const result = await client.factoryDiffJob(
        opts.targetId,
        opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {},
      );
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return 0;
      }
      const files = result.changedFiles.length > 0 ? result.changedFiles.join(", ") : "none";
      process.stdout.write(
        `${result.branch ?? "(detached)"} (${result.baseRef ?? "HEAD"}): files=${files}` +
          (result.stat ? `\n${result.stat.trim()}` : "") +
          `\n${result.patch || "(no diff)"}\n`,
      );
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "job-merge") {
    if (!opts.targetId) throw new Error("daemon job-merge requires <jobId>");
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      process.stderr.write("pi-fabric daemon is not running.\n");
      return 1;
    }
    try {
      const result = await client.factoryMergeJob(opts.targetId, {
        autoCommit: true,
        parkOnDirtyParent: true,
        ...(opts.strategy ? { strategy: opts.strategy } : {}),
        ...(opts.cleanup ? { cleanup: true } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.commitMessage ? { commitMessage: opts.commitMessage } : {}),
        ...(opts.verify ? { verify: opts.verify } : {}),
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return result.merged ? 0 : 1;
      }
      const postVerify = readPostMergeVerify(result);
      if (result.merged) {
        const verifyNote = postVerify?.passed === true
          ? ` [verified: ${postVerify.command ?? "ok"}]`
          : "";
        process.stdout.write(`Merged ${result.branch} -> ${result.targetBranch} (${result.strategy})${verifyNote}\n`);
        return 0;
      }
      const parkReason: string | undefined = result.parkReason;
      const reason = result.parked ? `parked (${parkReason ?? "blocked"})` : "not merged";
      const conflicts = result.conflicts?.length ? `: ${result.conflicts.join(", ")}` : "";
      process.stdout.write(`${result.branch} -> ${result.targetBranch} ${reason}${conflicts}\n`);
      if (parkReason === "post_merge_verify_failed" || postVerify?.passed === false) {
        const cmd = postVerify?.command ?? opts.verify ?? "(unknown)";
        const exitPart = postVerify?.exitCode !== undefined ? ` (exit ${postVerify.exitCode})` : "";
        process.stdout.write(`post-merge verify failed: ${cmd}${exitPart}\n`);
        if (postVerify?.outputTail) {
          process.stdout.write(`${postVerify.outputTail.trimEnd()}\n`);
        }
      }
      return 1;
    } finally {
      client.close();
    }
  }

  if (sub === "schedules") {
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      if (opts.json) process.stdout.write("[]\n");
      else process.stdout.write("pi-fabric daemon is not running.\n");
      return 0;
    }
    try {
      const { schedules } = await client.factoryListSchedules();
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(schedules, null, 2)}\n`);
        return 0;
      }
      if (schedules.length === 0) {
        process.stdout.write("No factory schedules found.\n");
        return 0;
      }
      for (const sched of schedules) {
        const trigger = sched.cronExpr ?? (sched.intervalMs ? `${sched.intervalMs}ms` : String(sched.runAt ?? "-"));
        process.stdout.write(
          `${sched.id.padEnd(20)} ${sched.kind.padEnd(9)} ${sched.enabled ? "enabled " : "disabled"} trigger=${trigger} name=${sched.name}\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "actors") {
    const client = await FabricDaemonClient.connectExisting(pathOpts);
    if (!client) {
      if (opts.json) process.stdout.write("[]\n");
      else process.stdout.write("pi-fabric daemon is not running.\n");
      return 0;
    }
    try {
      const { actors } = await client.factoryListActors(opts.cwd);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(actors, null, 2)}\n`);
        return 0;
      }
      if (actors.length === 0) {
        process.stdout.write("No factory actors found.\n");
        return 0;
      }
      for (const actor of actors) {
        process.stdout.write(
          `${actor.id.padEnd(20)} ${actor.status.padEnd(8)} ${actor.enabled ? "enabled " : "disabled"} topics=${(actor.definition.topics ?? []).join(",") || "-"} name=${actor.name} cwd=${actor.cwd}\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "breakers") {
    return runDaemonBreakersCli(opts, pathOpts);
  }

  if (sub === "service") {
    const action = opts.targetId ?? "status";
    const omarchy = await import("../linux/omarchy.js");
    if (action === "status") {
      const host = omarchy.detectLinuxHost();
      const service = omarchy.getSystemdUserServiceStatus({ ...(opts.unitDir ? { unitDir: opts.unitDir } : {}) });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ ...service, isLinux: host.isLinux, isOmarchy: host.isOmarchy, hasSystemctl: host.hasSystemctl }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `pi-fabric systemd user service: ${service.installed ? "installed" : "not installed"} (${service.unitPath})` +
          `${service.enabledState ? ` enabled=${service.enabledState}` : ""}` +
          `${service.activeState ? ` active=${service.activeState}` : ""}\n`,
        );
      }
      return 0;
    }
    if (action === "install") {
      const res = omarchy.installSystemdUserService({
        ...(opts.unitDir ? { unitDir: opts.unitDir } : {}),
        ...pathOpts,
        ...(opts.maxShards !== undefined ? { maxShards: opts.maxShards } : {}),
        ...(opts.idleExitMs !== undefined ? { idleExitMs: opts.idleExitMs } : {}),
        ...(opts.desktopNotifications !== undefined ? { desktopNotifications: opts.desktopNotifications } : {}),
        enable: !opts.noEnable,
        dryRun: opts.dryRun,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(
          `pi-fabric systemd user service ${opts.dryRun ? "dry-run" : res.written ? "installed" : "unchanged"}: ${res.unitPath} (enabled=${res.enabled})\n`,
        );
        for (const w of res.warnings) process.stderr.write(`warning: ${w}\n`);
      }
      return 0;
    }
    if (action === "uninstall") {
      const res = omarchy.uninstallSystemdUserService({
        ...(opts.unitDir ? { unitDir: opts.unitDir } : {}),
        disable: !opts.noEnable,
        dryRun: opts.dryRun,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(
          `pi-fabric systemd user service ${opts.dryRun ? "dry-run" : res.removed ? "removed" : "not installed"}: ${res.unitPath}\n`,
        );
        for (const w of res.warnings) process.stderr.write(`warning: ${w}\n`);
      }
      return 0;
    }
    process.stderr.write(`pi-fabric daemon service: unknown action ${JSON.stringify(action)} (expected install|uninstall|status)\n`);
    return 2;
  }

  if (sub === "omarchy") {
    const action = opts.targetId ?? "status";
    const omarchy = await import("../linux/omarchy.js");
    if (action === "status") {
      const host = omarchy.detectLinuxHost();
      const plugin = omarchy.getOmarchyShellPluginStatus({ ...(opts.targetDir ? { targetDir: opts.targetDir } : {}) });
      const service = omarchy.getSystemdUserServiceStatus({ ...(opts.unitDir ? { unitDir: opts.unitDir } : {}) });
      const payload = { host, plugin, service };
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        process.stdout.write(
          [
            `pi-fabric Omarchy status:`,
            `  OS:             ${host.osRelease.prettyName ?? (host.osRelease.id || host.platform)} (omarchy=${host.isOmarchy}, archLike=${host.isArchLike})`,
            `  Session:        wayland=${host.wayland} hyprland=${host.hyprland} uwsm=${host.uwsm}`,
            `  Tools:          omarchy=${host.hasOmarchyCli} shell=${host.hasOmarchyShell} notify=${host.hasOmarchyNotify} systemctl=${host.hasSystemctl} bwrap=${host.hasBwrap}`,
            `  Service unit:   ${service.installed ? "installed" : "not installed"} (${service.unitPath})`,
            `  Bar plugin:     ${plugin.installed ? `installed (${plugin.targetDir})` : `not installed (${plugin.targetDir})`}`,
          ].join("\n") + "\n",
        );
      }
      return 0;
    }
    if (action === "install-plugin") {
      const res = omarchy.installOmarchyShellPlugin({
        ...(opts.targetDir ? { targetDir: opts.targetDir } : {}),
        reload: !opts.noReload,
        putOnBar: opts.putBar,
        ...(opts.section ? { section: opts.section } : {}),
        dryRun: opts.dryRun,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Omarchy plugin ${res.pluginId} ${opts.dryRun ? "dry-run" : "installed"} at ${res.targetDir} (reloaded=${res.reloaded}, bar=${res.addedToBar})\n`,
        );
        for (const w of res.warnings) process.stderr.write(`warning: ${w}\n`);
      }
      return 0;
    }
    if (action === "uninstall-plugin") {
      const res = omarchy.uninstallOmarchyShellPlugin({
        ...(opts.targetDir ? { targetDir: opts.targetDir } : {}),
        reload: !opts.noReload,
        dryRun: opts.dryRun,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Omarchy plugin ${res.pluginId} ${opts.dryRun ? "dry-run" : res.removed ? "removed" : "not installed"} (${res.targetDir})\n`,
        );
        for (const w of res.warnings) process.stderr.write(`warning: ${w}\n`);
      }
      return 0;
    }
    process.stderr.write(`pi-fabric daemon omarchy: unknown action ${JSON.stringify(action)} (expected status|install-plugin|uninstall-plugin)\n`);
    return 2;
  }

  if (sub === "widget") {
    return runDaemonWidgetCli(opts, pathOpts);
  }

  process.stderr.write(`pi-fabric daemon: unknown subcommand ${JSON.stringify(sub)}\n${daemonUsage()}\n`);
  return 2;
}
