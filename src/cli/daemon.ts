import fs from "node:fs";
import path from "node:path";
import { FabricDaemonClient } from "../daemon/client.js";
import { readLogTail } from "../daemon/log-rotation.js";
import { DecisionStore } from "../decisions/store.js";
import { MeshStore } from "../mesh/store.js";
import {
  resolveDaemonPaths,
  type DaemonConversationKind,
  type DaemonConversationStatus,
  type DaemonFactoryActorDefinition,
  type DaemonFactoryDependencyFailurePolicy,
  type DaemonFactoryEvent,
  type DaemonFactoryJob,
  type DaemonFactoryJobKind,
  type DaemonFactoryJobStatus,
  type DaemonFactoryScheduleKind,
} from "../daemon/protocol.js";
import type { AgentWorktreeDiffResult, AgentWorktreeMergeResult } from "../agents/worktree-manager.js";
import { SKILL_PACK_NAME_RE, type FabricSkillSelectionInput } from "../core/main-skills-config.js";
import { isFabricThinking, THINKING_LEVELS, type FabricThinking } from "../thinking.js";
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
    "Usage: pi-fabric daemon <start|stop|reload|restart|status|ls|logs|abort|drain|gc|jobs|job-diff|job-merge|parked|worktree|schedules|actors|breakers|events|decisions|repos|service|omarchy|widget> [options]",
    "",
    "Subcommands:",
    "  start            Ensure the shared sharded pi-durable daemon is running",
    "  stop             Gracefully shut down the shared daemon and all shards",
    "  reload           Drain and exit with code 75 for supervised systemd restart",
    "  restart          Gracefully stop and restart the shared daemon",
    "  status           Show daemon PID, uptime, sockets, shards, RSS, and conversation counts",
    "  ls               List conversations across all shards",
    "  logs             Show recent daemon log output",
    "  abort <id|--all> Abort a running daemon conversation (or all active runs)",
    "  drain [--now]    Move windows on older interactive hosts to this build as they go idle",
    "  gc               Prune old terminal conversations, jobs, and legacy state dirs",
    "  jobs             List, inspect, or manage factory jobs (jobs [enqueue|get|retry|cancel])",
    "  job-diff <id>    Show diff for a factory job worktree",
    "  job-merge <id>   Merge a completed factory job worktree",
    "  parked           List parked conversation/job worktrees (parked [--all])",
    "  worktree         Inspect, merge, or clean up a worktree (worktree <diff|merge|cleanup> <id>)",
    "  schedules        List, upsert, or delete factory schedules (schedules [upsert|delete])",
    "  actors           List, inspect, upsert, delete, toggle, or message actors (actors [get|upsert|delete|enable|disable|ask|tell])",
    "  breakers         List or reset daemon factory circuit breakers (breakers [reset <scopeKey>])",
    "  events           List or follow factory events (events [--topic <pattern>] [--after <seq>] [--limit <n>] [--follow])",
    "  decisions        List, answer, or cancel factory decisions (decisions [list|answer|cancel])",
    "  repos            Watch, unwatch, list, or sync repo .pi/factory.json manifests (repos [list|watch|unwatch|sync])",
    "  service          Manage systemd --user unit (<install|uninstall|status>)",
    "  omarchy          Manage Omarchy integration & widget (<status|install-plugin|uninstall-plugin>)",
    "  widget           Emit a compact snapshot for bar widgets (daemon + factory + open decisions)",
    "",
    "Options:",
    "  --now                         Migrate without waiting for idle; interrupts running turns (drain)",
    "  --json                        Emit JSON output",
    "  --all                         Abort every active run (abort), include unparked worktrees (parked), or list decisions across all repos (decisions)",
    "  --dry-run                     Preview GC, worktree merge, or service/plugin changes without writing",
    "  --older-than-days <n>         Prune terminal items older than N days (gc, default 30)",
    "  --prune-legacy-dirs           Remove non-v1 sibling directories in state parent (gc)",
    "  --prune-parked-worktrees      Remove parked worktrees on terminal conversations (gc)",
    "  --prune-closed-breakers       Remove stale closed non-global circuit breakers (gc)",
    "  --prune-sessions              Also prune aged terminal user session rows (gc)",
    "  --checkpoint-wal              Checkpoint SQLite WAL files with TRUNCATE (gc)",
    "  --rotate-log                  Rotate oversized daemon.log in place if over limit (gc)",
    "  --depends-on <ids>            Comma-separated or repeatable upstream job IDs (jobs enqueue)",
    "  --on-dep-failure <policy>     DAG failure policy: fail, block, or skip (jobs enqueue)",
    "  --parent-job-id <id>          Parent factory job ID for DAG lineage (jobs enqueue)",
    "  --cascade                     Retry failed/cancelled downstream dependents too (jobs retry)",
    "  --pool <name>                 Target factory job pool (jobs enqueue, schedules upsert)",
    "  --cron <expr>                 Cron trigger expression (schedules upsert)",
    "  --every <ms>                  Interval trigger in ms (schedules upsert)",
    "  --at <iso-or-ms>              One-shot trigger ISO timestamp or epoch ms (schedules upsert)",
    "  --prompt <text>               Prompt payload text (schedules upsert)",
    "  --task <text>                 Agent task payload text (schedules upsert)",
    "  --model <spec>                Model spec for actor or job (actors upsert, jobs enqueue)",
    "  --thinking <level>            Thinking level for actor or job (actors upsert, jobs enqueue)",
    "  --system-prompt <text>        Actor system instructions (actors upsert)",
    "  --topics <csv>                Comma-separated or repeatable actor topics (actors upsert)",
    "  --timeout-ms <ms>             Actor ask timeout in milliseconds (actors ask)",
    "  --enabled                     Enable schedule or actor (schedules upsert, actors upsert)",
    "  --disabled                    Disable schedule or actor (schedules upsert, actors upsert)",
    "  --data <json>                 JSON payload for actor message (actors ask, actors tell)",
    "  --topic <pattern>             Filter factory events by topic pattern (events)",
    "  --after <seq>                 List or stream events after sequence number (events)",
    "  --follow                      Stream live factory events until interrupted (events)",
    "  --answer <choice>             Decision answer choice or text (decisions answer)",
    "  --note <text>                 Optional note when answering a decision (decisions answer)",
    "  --reason <text>               Optional reason when cancelling a decision (decisions cancel)",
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
    "  --cwd <dir>                   Filter or set working dir (ls, jobs, schedules, actors, decisions, widget)",
    "  --kind <session|agent|actor>  Filter conversations by kind (ls)",
    "  --status <status>             Filter items by status (ls, jobs, decisions)",
    "  --strategy <mode>             Merge strategy for job-merge/worktree merge (ff-only, merge, squash)",
    "  --cleanup                     Remove worktree after successful merge",
    "  --base-ref <ref>              Git ref to base the job worktree on (jobs enqueue)",
    "  --base-job <jobId>            Base the job worktree on another job's branch (jobs enqueue)",
    "  --no-chain-worktree           Do not chain the worktree onto upstream dependency branches (jobs enqueue)",
    "  --worktree                    Run the job in an isolated worktree (jobs enqueue)",
    "  --no-worktree                 Run the job in the working directory, no worktree (jobs enqueue)",
    "  --auto-merge                  Merge the job worktree automatically on success (jobs enqueue)",
    "  --auto-rebase                 Rebase onto a moved base before merge (jobs enqueue --auto-merge, job-merge, worktree merge)",
    "  --no-auto-rebase              Disable rebase onto a moved base (jobs enqueue --auto-merge, job-merge, worktree merge)",
    "  --fallback-model <spec>       Fallback model on failover, repeatable (jobs enqueue)",
    "  --skill <name>                Skill to preload, repeatable (jobs enqueue, schedules upsert, actors upsert)",
    "  --skill-pack <name>           Named skill pack to apply (jobs enqueue, schedules upsert, actors upsert)",
    "  --no-inherit-skills           Do not inherit workspace/user skills beyond preloaded entries",
    "  --delete-branch               Delete worktree branch on merge --cleanup or worktree cleanup",
    "  --max-chars <n>               Max diff patch chars for job-diff or worktree diff",
    "  --commit-message <msg>        Commit message override for job-merge or worktree merge",
    "  --verify <cmd>                Run post-merge verification command (job-merge, worktree merge)",
    "  --limit <n>                   Max rows to list (ls, jobs, events, decisions, default 50)",
    "  --lines <n>                   Log lines to print (logs, default 50)",
    "  --agent-dir <dir>             Override Pi agent directory",
    "  --state-dir <dir>             Override daemon state directory",
    "  --runtime-dir <dir>           Override daemon runtime directory",
  ].join("\n");
}

interface DaemonSubOptions {
  json: boolean;
  all: boolean;
  now: boolean;
  dryRun: boolean;
  olderThanDays?: number;
  pruneLegacyDirs: boolean;
  pruneParkedWorktrees: boolean;
  pruneClosedBreakers: boolean;
  pruneSessions: boolean;
  checkpointWal: boolean;
  rotateLog: boolean;
  dependsOn: string[];
  onDepFailure?: DaemonFactoryDependencyFailurePolicy;
  parentJobId?: string;
  cascade: boolean;
  deleteBranch: boolean;
  baseRef?: string;
  baseJobId?: string;
  chainWorktree?: boolean;
  worktree?: boolean;
  autoMerge?: boolean;
  autoRebase?: boolean;
  fallbackModels: string[];
  skills: string[];
  skillPack?: string;
  noInheritSkills: boolean;
  pool?: string;
  cron?: string;
  every?: number;
  at?: number;
  prompt?: string;
  task?: string;
  model?: string;
  thinking?: FabricThinking;
  systemPrompt?: string;
  topics: string[];
  timeoutMs?: number;
  enabled?: boolean;
  data?: unknown;
  topic?: string;
  afterSeq?: number;
  follow: boolean;
  answer?: string;
  note?: string;
  reason?: string;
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

function pushCsvItems(target: string[], raw: string): void {
  for (const item of raw.split(",")) {
    const value = item.trim();
    if (value) target.push(value);
  }
}

function parsePositiveMs(raw: string, flag: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flag} value: ${raw} (expected positive milliseconds)`);
  }
  return Math.trunc(parsed);
}

function parseFiniteInt(raw: string, flag: string, min: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min) {
    throw new Error(`Invalid ${flag} value: ${raw} (expected integer >= ${min})`);
  }
  return parsed;
}

function parseNonNegNumber(raw: string, flag: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid ${flag} value: ${raw} (expected non-negative finite number)`);
  }
  return parsed;
}

function parseTimestampOrMs(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Invalid --at value: must be non-empty");
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed);
    if (!Number.isFinite(ms)) throw new Error(`Invalid --at value: ${raw}`);
    return Math.trunc(ms);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --at value: ${raw} (expected ISO timestamp or epoch ms)`);
  }
  return Math.trunc(parsed);
}

function setEnabledOption(opts: DaemonSubOptions, enabled: boolean): void {
  if (opts.enabled !== undefined && opts.enabled !== enabled) {
    throw new Error("Cannot combine --enabled and --disabled");
  }
  opts.enabled = enabled;
}

const RESERVED_PACK_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function buildCliSkillsOption(opts: DaemonSubOptions): FabricSkillSelectionInput | undefined {
  if (!opts.skillPack && opts.skills.length === 0 && !opts.noInheritSkills) {
    return undefined;
  }
  if (opts.skillPack && opts.skills.length === 0 && !opts.noInheritSkills) {
    return `@${opts.skillPack}`;
  }
  if (!opts.skillPack && opts.skills.length === 0 && opts.noInheritSkills) {
    return false;
  }
  if (!opts.skillPack && opts.skills.length > 0 && !opts.noInheritSkills) {
    return [...opts.skills];
  }
  return {
    ...(opts.skillPack ? { pack: opts.skillPack } : {}),
    ...(opts.skills.length > 0 ? { preload: [...opts.skills] } : {}),
    ...(opts.noInheritSkills ? { inherit: false } : {}),
  };
}

const BOOLEAN_FLAG_HANDLERS: Record<string, (opts: DaemonSubOptions) => void> = {
  "--now": (opts) => { opts.now = true; },
  "--json": (opts) => { opts.json = true; },
  "--all": (opts) => { opts.all = true; },
  "--dry-run": (opts) => { opts.dryRun = true; },
  "--prune-legacy-dirs": (opts) => { opts.pruneLegacyDirs = true; },
  "--prune-parked-worktrees": (opts) => { opts.pruneParkedWorktrees = true; },
  "--prune-closed-breakers": (opts) => { opts.pruneClosedBreakers = true; },
  "--prune-sessions": (opts) => { opts.pruneSessions = true; },
  "--checkpoint-wal": (opts) => { opts.checkpointWal = true; },
  "--rotate-log": (opts) => { opts.rotateLog = true; },
  "--cascade": (opts) => { opts.cascade = true; },
  "--delete-branch": (opts) => { opts.deleteBranch = true; },
  "--enabled": (opts) => setEnabledOption(opts, true),
  "--disabled": (opts) => setEnabledOption(opts, false),
  "--no-enable": (opts) => { opts.noEnable = true; },
  "--no-reload": (opts) => { opts.noReload = true; },
  "--put-bar": (opts) => { opts.putBar = true; },
  "--cleanup": (opts) => { opts.cleanup = true; },
  "--no-chain-worktree": (opts) => { opts.chainWorktree = false; },
  "--worktree": (opts) => { opts.worktree = true; },
  "--no-worktree": (opts) => { opts.worktree = false; },
  "--auto-merge": (opts) => { opts.autoMerge = true; },
  "--auto-rebase": (opts) => { opts.autoRebase = true; },
  "--no-auto-rebase": (opts) => { opts.autoRebase = false; },
  "--no-inherit-skills": (opts) => { opts.noInheritSkills = true; },
  "--follow": (opts) => { opts.follow = true; },
};

const VALUE_FLAG_HANDLERS: Record<string, (opts: DaemonSubOptions, val: string) => void> = {
  "--older-than-days": (opts, val) => { opts.olderThanDays = parseNonNegNumber(val, "--older-than-days"); },
  "--depends-on": (opts, val) => pushCsvItems(opts.dependsOn, val),
  "--on-dep-failure": (opts, val) => {
    if (val !== "fail" && val !== "block" && val !== "skip") {
      throw new Error(`Invalid --on-dep-failure value: ${val} (expected fail, block, or skip)`);
    }
    opts.onDepFailure = val;
  },
  "--base-ref": (opts, val) => {
    const ref = val.trim();
    if (!ref) throw new Error("--base-ref must be non-empty");
    opts.baseRef = ref;
  },
  "--base-job": (opts, val) => {
    const id = val.trim();
    if (!id) throw new Error("--base-job must be non-empty");
    opts.baseJobId = id;
  },
  "--fallback-model": (opts, val) => {
    const model = val.trim();
    if (!model) throw new Error("--fallback-model must be non-empty");
    opts.fallbackModels.push(model);
  },
  "--skill": (opts, val) => {
    const skill = val.trim();
    if (!skill) throw new Error("--skill must be non-empty");
    if (/[\\/]/.test(skill)) throw new Error("--skill must be a skill name, not a path");
    opts.skills.push(skill);
  },
  "--skill-pack": (opts, val) => {
    const raw = val.trim();
    const pack = raw.startsWith("@") ? raw.slice(1) : raw;
    if (!SKILL_PACK_NAME_RE.test(pack) || RESERVED_PACK_KEYS.has(pack)) {
      throw new Error(`Invalid --skill-pack value: ${JSON.stringify(val)}`);
    }
    opts.skillPack = pack;
  },
  "--parent-job-id": (opts, val) => {
    const id = val.trim();
    if (!id) throw new Error("--parent-job-id must be non-empty");
    opts.parentJobId = id;
  },
  "--pool": (opts, val) => {
    const pool = val.trim();
    if (!pool) throw new Error("--pool must be non-empty");
    opts.pool = pool;
  },
  "--cron": (opts, val) => {
    const cron = val.trim();
    if (!cron) throw new Error("--cron must be non-empty");
    opts.cron = cron;
  },
  "--every": (opts, val) => { opts.every = parsePositiveMs(val, "--every"); },
  "--at": (opts, val) => { opts.at = parseTimestampOrMs(val); },
  "--prompt": (opts, val) => { opts.prompt = val; },
  "--task": (opts, val) => { opts.task = val; },
  "--model": (opts, val) => {
    const model = val.trim();
    if (!model) throw new Error("--model must be non-empty");
    opts.model = model;
  },
  "--thinking": (opts, val) => {
    if (!isFabricThinking(val)) {
      throw new Error(`Invalid --thinking value: ${val} (expected ${THINKING_LEVELS.join(", ")})`);
    }
    opts.thinking = val;
  },
  "--system-prompt": (opts, val) => { opts.systemPrompt = val; },
  "--topics": (opts, val) => pushCsvItems(opts.topics, val),
  "--timeout-ms": (opts, val) => { opts.timeoutMs = parsePositiveMs(val, "--timeout-ms"); },
  "--data": (opts, val) => {
    try {
      opts.data = JSON.parse(val);
    } catch (error) {
      throw new Error(`Invalid --data JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
  "--topic": (opts, val) => {
    const topic = val.trim();
    if (!topic) throw new Error("--topic must be non-empty");
    opts.topic = topic;
  },
  "--after": (opts, val) => { opts.afterSeq = parseFiniteInt(val, "--after", 0); },
  "--answer": (opts, val) => {
    const answer = val.trim();
    if (!answer) throw new Error("--answer must be non-empty");
    opts.answer = answer;
  },
  "--note": (opts, val) => { opts.note = val; },
  "--reason": (opts, val) => { opts.reason = val; },
  "--max-shards": (opts, val) => { opts.maxShards = parseFiniteInt(val, "--max-shards", 1); },
  "--idle-exit-ms": (opts, val) => { opts.idleExitMs = parseFiniteInt(val, "--idle-exit-ms", 0); },
  "--context-retention-ms": (opts, val) => { opts.contextRetentionMs = parseFiniteInt(val, "--context-retention-ms", 0); },
  "--document-retention-ms": (opts, val) => { opts.documentRetentionMs = parseFiniteInt(val, "--document-retention-ms", 0); },
  "--bridge-pi-extensions": (opts, val) => {
    if (val !== "true" && val !== "false") {
      throw new Error(`Invalid --bridge-pi-extensions value: ${val} (expected true or false)`);
    }
    opts.bridgePiExtensions = val === "true";
  },
  "--section": (opts, val) => {
    if (val !== "left" && val !== "center" && val !== "right") {
      throw new Error(`Invalid --section value: ${val} (expected left, center, or right)`);
    }
    opts.section = val;
  },
  "--unit-dir": (opts, val) => { opts.unitDir = path.resolve(val); },
  "--target-dir": (opts, val) => { opts.targetDir = path.resolve(val); },
  "--mesh-root": (opts, val) => { opts.meshRoot = path.resolve(val); },
  "--cwd": (opts, val) => { opts.cwd = path.resolve(val); },
  "--kind": (opts, val) => { opts.kind = val as DaemonConversationKind; },
  "--status": (opts, val) => { opts.status = val as DaemonConversationStatus; },
  "--strategy": (opts, val) => {
    if (val !== "ff-only" && val !== "merge" && val !== "squash") {
      throw new Error("--strategy must be ff-only, merge, or squash");
    }
    opts.strategy = val;
  },
  "--max-chars": (opts, val) => { opts.maxChars = parseFiniteInt(val, "--max-chars", 1); },
  "--commit-message": (opts, val) => { opts.commitMessage = val; },
  "--verify": (opts, val) => {
    const cmd = val.trim();
    if (!cmd) throw new Error("--verify must be a non-empty command");
    opts.verify = cmd;
  },
  "--limit": (opts, val) => { opts.limit = parseFiniteInt(val, "--limit", 1); },
  "--lines": (opts, val) => { opts.lines = parseFiniteInt(val, "--lines", 1); },
  "--agent-dir": (opts, val) => { opts.agentDir = path.resolve(val); },
  "--state-dir": (opts, val) => { opts.stateDir = path.resolve(val); },
  "--runtime-dir": (opts, val) => { opts.runtimeDir = path.resolve(val); },
};

function parseDaemonOptions(argv: string[]): DaemonSubOptions {
  const opts: DaemonSubOptions = {
    json: false,
    all: false,
    now: false,
    dryRun: false,
    pruneLegacyDirs: false,
    pruneParkedWorktrees: false,
    pruneClosedBreakers: false,
    pruneSessions: false,
    checkpointWal: false,
    rotateLog: false,
    dependsOn: [],
    fallbackModels: [],
    skills: [],
    noInheritSkills: false,
    cascade: false,
    deleteBranch: false,
    topics: [],
    follow: false,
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
    const boolHandler = BOOLEAN_FLAG_HANDLERS[arg];
    if (boolHandler) {
      boolHandler(opts);
      continue;
    }
    const valueHandler = VALUE_FLAG_HANDLERS[arg];
    if (valueHandler) {
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      valueHandler(opts, next);
      continue;
    }
    if (arg === "--desktop-notifications") {
      const next = argv[i + 1];
      if (next === "true" || next === "false") {
        opts.desktopNotifications = next === "true";
        i += 1;
      } else if (!next || next.startsWith("-")) {
        opts.desktopNotifications = true;
      } else {
        throw new Error(`Invalid --desktop-notifications value: ${next} (expected true or false)`);
      }
      continue;
    }
    if (!arg.startsWith("-")) {
      if (opts.targetId === undefined) {
        opts.targetId = arg;
      }
      opts.positionalArgs.push(arg);
      continue;
    }
    throw new Error(`Unknown daemon option: ${arg}`);
  }
  return opts;
}

type DaemonPathOpts = { agentDir?: string; stateDir?: string; runtimeDir?: string };

async function connectExistingOrFail(
  opts: { json: boolean },
  pathOpts: DaemonPathOpts,
): Promise<FabricDaemonClient | undefined> {
  const client = await FabricDaemonClient.connectExisting(pathOpts);
  if (client) return client;
  if (opts.json) process.stdout.write(`${JSON.stringify({ running: false })}\n`);
  else process.stderr.write("pi-fabric daemon is not running.\n");
  return undefined;
}

async function connectExistingOrEmptyList(
  opts: { json: boolean },
  pathOpts: DaemonPathOpts,
): Promise<FabricDaemonClient | undefined> {
  const client = await FabricDaemonClient.connectExisting(pathOpts);
  if (client) return client;
  if (opts.json) process.stdout.write("[]\n");
  else process.stdout.write("pi-fabric daemon is not running.\n");
  return undefined;
}

function writeWorktreeDiff(result: AgentWorktreeDiffResult, json: boolean): number {
  if (json) {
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
}

function writeWorktreeMerge(
  result: AgentWorktreeMergeResult,
  opts: { json: boolean; verify?: string },
): number {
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

function printJobHuman(job: DaemonFactoryJob): void {
  const lines = [
    `Job: ${job.id}`,
    `  Kind:      ${job.kind}`,
    `  Status:    ${job.status}`,
    `  Pool:      ${job.pool}`,
    `  Attempts:  ${job.attempts}/${job.maxAttempts}`,
    `  Cwd:       ${job.cwd}`,
  ];
  if (job.repoRoot) lines.push(`  RepoRoot:  ${job.repoRoot}`);
  if (job.mergeOutcome) lines.push(`  Merge:     ${job.mergeOutcome}`);
  if (job.conversationId) lines.push(`  Conv:      ${job.conversationId}`);
  if (job.parentJobId) lines.push(`  Parent:    ${job.parentJobId}`);
  if (job.dependsOn?.length) lines.push(`  DependsOn: ${job.dependsOn.join(", ")}`);
  if (job.onDependencyFailure) lines.push(`  OnDepFail: ${job.onDependencyFailure}`);
  if (job.error) lines.push(`  Error:     ${job.error}`);
  if (job.result !== undefined) lines.push(`  Result:    ${typeof job.result === "string" ? job.result : JSON.stringify(job.result)}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function runJobsEnqueue(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const prompt = opts.positionalArgs.slice(1).join(" ").trim();
  if (!prompt) {
    process.stderr.write(
      "Usage: pi-fabric daemon jobs enqueue <prompt> [--depends-on <id,...>] [--on-dep-failure <fail|block|skip>] [--parent-job-id <id>] [--pool <pool>] [--cwd <dir>] [--base-ref <ref>] [--base-job <jobId>] [--no-chain-worktree] [--worktree|--no-worktree] [--auto-merge [--auto-rebase|--no-auto-rebase]] [--model <m>] [--thinking <t>] [--fallback-model <m>]... [--skill <name>]... [--skill-pack <name>] [--no-inherit-skills] [--json]\n",
    );
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const skills = buildCliSkillsOption(opts);
    const job = await client.factoryEnqueueJob({
      kind: "prompt",
      prompt,
      cwd: opts.cwd ?? process.cwd(),
      ...(opts.pool ? { pool: opts.pool } : {}),
      ...(opts.dependsOn.length > 0 ? { dependsOn: opts.dependsOn } : {}),
      ...(opts.onDepFailure ? { onDependencyFailure: opts.onDepFailure } : {}),
      ...(opts.parentJobId ? { parentJobId: opts.parentJobId } : {}),
      ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
      ...(opts.baseJobId ? { baseJobId: opts.baseJobId } : {}),
      ...(opts.chainWorktree === false ? { chainWorktree: false } : {}),
      ...(opts.worktree !== undefined ? { worktree: opts.worktree } : {}),
      ...(opts.autoMerge
        ? { autoMerge: opts.autoRebase !== undefined ? { autoRebase: opts.autoRebase } : true }
        : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      ...(opts.fallbackModels.length > 0 ? { fallbackModels: opts.fallbackModels } : {}),
      ...(skills !== undefined ? { skills } : {}),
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

async function runJobsGet(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const id = opts.positionalArgs[1]?.trim();
  if (!id || opts.positionalArgs.length > 2) {
    process.stderr.write("Usage: pi-fabric daemon jobs get <id> [--json]\n");
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const job = await client.factoryGetJob(id);
    if (!job) throw new Error(`Factory job not found: ${id}`);
    if (opts.json) process.stdout.write(`${JSON.stringify(job, null, 2)}\n`);
    else printJobHuman(job);
    return 0;
  } finally {
    client.close();
  }
}

async function runJobsRetry(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const id = opts.positionalArgs[1]?.trim();
  if (!id || opts.positionalArgs.length > 2) {
    process.stderr.write("Usage: pi-fabric daemon jobs retry <id> [--cascade] [--json]\n");
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const result = await client.factoryRetryJob(id, opts.cascade ? { cascade: true } : undefined);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const descPart = result.retriedDescendants?.length
        ? ` retriedDescendants=${result.retriedDescendants.join(",")}`
        : "";
      process.stdout.write(`Retried job ${result.id} (status=${result.status}, pool=${result.pool}${descPart})\n`);
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runJobsCancel(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const id = opts.positionalArgs[1]?.trim();
  if (!id || opts.positionalArgs.length > 2) {
    process.stderr.write("Usage: pi-fabric daemon jobs cancel <id> [--json]\n");
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const job = await client.factoryCancelJob(id);
    if (opts.json) process.stdout.write(`${JSON.stringify(job, null, 2)}\n`);
    else process.stdout.write(`Cancelled job ${job.id} (status=${job.status}, pool=${job.pool})\n`);
    return 0;
  } finally {
    client.close();
  }
}

async function runDaemonJobsCli(
  opts: DaemonSubOptions,
  pathOpts: DaemonPathOpts,
): Promise<number> {
  const action = opts.positionalArgs[0];
  if (action === "enqueue") return runJobsEnqueue(opts, pathOpts);
  if (action === "get") return runJobsGet(opts, pathOpts);
  if (action === "retry") return runJobsRetry(opts, pathOpts);
  if (action === "cancel") return runJobsCancel(opts, pathOpts);
  if (action !== undefined) {
    process.stderr.write(`pi-fabric daemon jobs: unknown action ${JSON.stringify(action)} (expected enqueue|get|retry|cancel)\n`);
    return 2;
  }

  const client = await connectExistingOrEmptyList(opts, pathOpts);
  if (!client) return 0;
  try {
    const { jobs } = await client.factoryListJobs({
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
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
      const mergeBadge = job.mergeOutcome ? ` [${job.mergeOutcome}]` : "";
      process.stdout.write(
        `${job.id.padEnd(22)} ${job.kind.padEnd(11)} ${job.status.padEnd(11)} pool=${job.pool} attempts=${job.attempts}/${job.maxAttempts}${mergeBadge} cwd=${job.cwd}\n`,
      );
    }
    return 0;
  } finally {
    client.close();
  }
}

function resolveScheduleTrigger(opts: DaemonSubOptions): {
  kind: DaemonFactoryScheduleKind;
  cronExpr?: string;
  intervalMs?: number;
  runAt?: number;
} {
  const count =
    (opts.cron !== undefined ? 1 : 0) +
    (opts.every !== undefined ? 1 : 0) +
    (opts.at !== undefined ? 1 : 0);
  if (count !== 1) {
    throw new Error("schedules upsert requires exactly one of --cron, --every, or --at");
  }
  if (opts.cron !== undefined) return { kind: "cron", cronExpr: opts.cron };
  if (opts.every !== undefined) return { kind: "interval", intervalMs: opts.every };
  if (opts.at !== undefined) return { kind: "once", runAt: opts.at };
  throw new Error("schedules upsert requires exactly one of --cron, --every, or --at");
}

function resolveSchedulePayload(opts: DaemonSubOptions): {
  jobKind: DaemonFactoryJobKind;
  payload: Record<string, unknown>;
} {
  if (opts.prompt !== undefined && opts.task !== undefined) {
    throw new Error("schedules upsert accepts either --prompt or --task, not both");
  }
  if (opts.prompt !== undefined) {
    const prompt = opts.prompt.trim();
    if (!prompt) throw new Error("schedules upsert requires a non-empty --prompt");
    return { jobKind: "prompt", payload: { prompt } };
  }
  if (opts.task !== undefined) {
    const task = opts.task.trim();
    if (!task) throw new Error("schedules upsert requires a non-empty --task");
    return { jobKind: "agent", payload: { task } };
  }
  throw new Error("schedules upsert requires non-empty --prompt or --task");
}

async function runSchedulesUpsert(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const id = opts.positionalArgs[1]?.trim();
  if (!id || opts.positionalArgs.length > 2) {
    process.stderr.write(
      "Usage: pi-fabric daemon schedules upsert <id> (--cron <expr> | --every <ms> | --at <iso-or-ms>) (--prompt <text> | --task <text>) [--pool <p>] [--cwd <dir>] [--skill <name>]... [--skill-pack <name>] [--no-inherit-skills] [--enabled|--disabled] [--json]\n",
    );
    return 2;
  }
  const trigger = resolveScheduleTrigger(opts);
  const { jobKind, payload } = resolveSchedulePayload(opts);
  const skills = buildCliSkillsOption(opts);
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const schedule = await client.factoryUpsertSchedule({
      id,
      name: id,
      ...trigger,
      jobKind,
      payload,
      ...(skills !== undefined ? { skills } : {}),
      ...(opts.pool ? { pool: opts.pool } : {}),
      cwd: opts.cwd ?? process.cwd(),
      ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(schedule, null, 2)}\n`);
    } else {
      const triggerText = schedule.cronExpr ?? (schedule.intervalMs ? `${schedule.intervalMs}ms` : String(schedule.runAt ?? "-"));
      process.stdout.write(
        `Upserted schedule ${schedule.id} (kind=${schedule.kind}, trigger=${triggerText}, enabled=${schedule.enabled}, pool=${schedule.pool})\n`,
      );
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runSchedulesDelete(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const id = opts.positionalArgs[1]?.trim();
  if (!id || opts.positionalArgs.length > 2) {
    process.stderr.write("Usage: pi-fabric daemon schedules delete <id> [--json]\n");
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const result = await client.factoryDeleteSchedule(id);
    if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(result.deleted ? `Deleted schedule ${id}.\n` : `Schedule not found: ${id}.\n`);
    return 0;
  } finally {
    client.close();
  }
}

async function runDaemonSchedulesCli(
  opts: DaemonSubOptions,
  pathOpts: DaemonPathOpts,
): Promise<number> {
  const action = opts.positionalArgs[0];
  if (action === "upsert") return runSchedulesUpsert(opts, pathOpts);
  if (action === "delete") return runSchedulesDelete(opts, pathOpts);
  if (action !== undefined) {
    process.stderr.write(`pi-fabric daemon schedules: unknown action ${JSON.stringify(action)} (expected upsert|delete)\n`);
    return 2;
  }

  const client = await connectExistingOrEmptyList(opts, pathOpts);
  if (!client) return 0;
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

async function runActorsGet(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const idOrName = opts.positionalArgs[1]?.trim();
  if (!idOrName || opts.positionalArgs.length > 2) {
    process.stderr.write("Usage: pi-fabric daemon actors get <id-or-name> [--cwd <dir>] [--json]\n");
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const actor = await client.factoryGetActor(idOrName, opts.cwd);
    if (!actor) throw new Error(`Factory actor not found: ${idOrName}`);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(actor, null, 2)}\n`);
    } else {
      const lines = [
        `Actor: ${actor.name} (${actor.id})`,
        `  Status:  ${actor.status} (${actor.enabled ? "enabled" : "disabled"})`,
        `  Cwd:     ${actor.cwd}`,
        `  Topics:  ${(actor.definition.topics ?? []).join(", ") || "-"}`,
      ];
      if (actor.definition.model) lines.push(`  Model:   ${actor.definition.model}`);
      if (actor.definition.thinking) lines.push(`  Think:   ${actor.definition.thinking}`);
      if (actor.definition.skills !== undefined) {
        lines.push(`  Skills:  ${JSON.stringify(actor.definition.skills)}`);
      }
      if (actor.lastError) lines.push(`  Error:   ${actor.lastError}`);
      process.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runActorsUpsert(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const name = opts.positionalArgs[1]?.trim();
  if (!name || opts.positionalArgs.length > 2) {
    process.stderr.write(
      "Usage: pi-fabric daemon actors upsert <name> --system-prompt <p> [--cwd <dir>] [--model <m>] [--thinking <t>] [--topics <csv>] [--skill <name>]... [--skill-pack <name>] [--no-inherit-skills] [--enabled|--disabled] [--json]\n",
    );
    return 2;
  }
  const instructions = opts.systemPrompt?.trim();
  if (!instructions) {
    throw new Error("actors upsert requires non-empty --system-prompt <text>");
  }
  const skills = buildCliSkillsOption(opts);
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const definition: DaemonFactoryActorDefinition = {
      instructions,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      ...(skills !== undefined ? { skills } : {}),
      ...(opts.topics.length > 0 ? { topics: opts.topics } : {}),
    };
    const actor = await client.factoryUpsertActor({
      name,
      cwd: opts.cwd ?? process.cwd(),
      definition,
      ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(actor, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Upserted actor ${actor.id} (name=${actor.name}, enabled=${actor.enabled}, cwd=${actor.cwd})\n`,
      );
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runActorsDelete(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const idOrName = opts.positionalArgs[1]?.trim();
  if (!idOrName || opts.positionalArgs.length > 2) {
    process.stderr.write("Usage: pi-fabric daemon actors delete <id-or-name> [--cwd <dir>] [--json]\n");
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const result = await client.factoryDeleteActor(idOrName, opts.cwd);
    if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(result.deleted ? `Deleted actor ${idOrName}.\n` : `Actor not found: ${idOrName}.\n`);
    return 0;
  } finally {
    client.close();
  }
}

async function runActorsSetEnabled(
  enabled: boolean,
  opts: DaemonSubOptions,
  pathOpts: DaemonPathOpts,
): Promise<number> {
  const action = enabled ? "enable" : "disable";
  const idOrName = opts.positionalArgs[1]?.trim();
  if (!idOrName || opts.positionalArgs.length > 2) {
    process.stderr.write(`Usage: pi-fabric daemon actors ${action} <id-or-name> [--cwd <dir>] [--json]\n`);
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const { actor } = await client.factoryActorSetEnabled(idOrName, enabled, opts.cwd);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(actor, null, 2)}\n`);
    } else {
      process.stdout.write(
        `${enabled ? "Enabled" : "Disabled"} actor ${actor.name} (${actor.id}, status=${actor.status}, cwd=${actor.cwd})\n`,
      );
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runActorsMessage(
  mode: "ask" | "tell",
  opts: DaemonSubOptions,
  pathOpts: DaemonPathOpts,
): Promise<number> {
  const idOrName = opts.positionalArgs[1]?.trim();
  const message = opts.positionalArgs.slice(2).join(" ").trim();
  if (!idOrName || !message) {
    const extra = mode === "ask" ? " [--timeout-ms <ms>]" : "";
    process.stderr.write(
      `Usage: pi-fabric daemon actors ${mode} <id-or-name> <message...> [--cwd <dir>]${extra} [--data <json>] [--json]\n`,
    );
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    if (mode === "ask") {
      const res = await client.factoryAskActor(idOrName, message, opts.data, opts.timeoutMs, opts.cwd);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        const text = typeof res.result === "string" ? res.result : JSON.stringify(res.result, null, 2);
        process.stdout.write(`${text}\n`);
      }
      return 0;
    }
    const res = await client.factoryTellActor(idOrName, message, opts.data, opts.cwd);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Enqueued turn for actor ${res.actor.name} (${res.actor.id}): job=${res.job.id} status=${res.job.status}\n`,
      );
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runDaemonActorsCli(
  opts: DaemonSubOptions,
  pathOpts: DaemonPathOpts,
): Promise<number> {
  const action = opts.positionalArgs[0];
  if (action === "get") return runActorsGet(opts, pathOpts);
  if (action === "upsert") return runActorsUpsert(opts, pathOpts);
  if (action === "delete") return runActorsDelete(opts, pathOpts);
  if (action === "enable") return runActorsSetEnabled(true, opts, pathOpts);
  if (action === "disable") return runActorsSetEnabled(false, opts, pathOpts);
  if (action === "ask" || action === "tell") return runActorsMessage(action, opts, pathOpts);
  if (action !== undefined) {
    process.stderr.write(
      `pi-fabric daemon actors: unknown action ${JSON.stringify(action)} (expected get|upsert|delete|enable|disable|ask|tell)\n`,
    );
    return 2;
  }

  const client = await connectExistingOrEmptyList(opts, pathOpts);
  if (!client) return 0;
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

function formatFactoryEventHuman(ev: DaemonFactoryEvent): string {
  const parts = [
    `#${ev.seq}`,
    ev.topic,
    `source=${ev.source}`,
    ...(ev.scopeKey ? [`scope=${ev.scopeKey}`] : []),
    ...(ev.jobId ? [`job=${ev.jobId}`] : []),
    ...(ev.conversationId ? [`conv=${ev.conversationId}`] : []),
    ...(ev.originActorId ? [`actor=${ev.originActorId}`] : []),
    ...(ev.cwd ? [`cwd=${ev.cwd}`] : []),
    `at=${new Date(ev.createdAt).toISOString()}`,
    ...(Object.keys(ev.payload ?? {}).length > 0 ? [`payload=${JSON.stringify(ev.payload)}`] : []),
  ];
  return parts.join(" ");
}

async function runDaemonEventsCli(
  opts: DaemonSubOptions,
  pathOpts: DaemonPathOpts,
): Promise<number> {
  if (opts.positionalArgs.length > 0) {
    process.stderr.write(
      "Usage: pi-fabric daemon events [--topic <pattern>] [--after <seq>] [--limit <n>] [--follow] [--json]\n",
    );
    return 2;
  }
  if (opts.follow) {
    const client = await connectExistingOrFail(opts, pathOpts);
    if (!client) return 1;
    try {
      const watch = await client.factoryEventsWatch(
        {
          ...(opts.topic ? { topics: [opts.topic] } : {}),
          ...(opts.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : {}),
        },
        (ev) => {
          if (opts.json) {
            process.stdout.write(`${JSON.stringify(ev)}\n`);
          } else {
            process.stdout.write(`${formatFactoryEventHuman(ev)}\n`);
          }
        },
      );
      try {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            process.off("SIGINT", finish);
            process.off("SIGTERM", finish);
            clearInterval(closedPoll);
            resolve();
          };
          process.on("SIGINT", finish);
          process.on("SIGTERM", finish);
          const closedPoll = setInterval(() => {
            if (client.closed) finish();
          }, 200);
          closedPoll.unref();
        });
      } finally {
        await watch.stop().catch(() => undefined);
      }
      return 0;
    } finally {
      client.close();
    }
  }

  const client = await connectExistingOrEmptyList(opts, pathOpts);
  if (!client) return 0;
  try {
    const { events } = await client.factoryEventsList({
      ...(opts.topic ? { topic: opts.topic } : {}),
      ...(opts.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : {}),
      limit: opts.limit,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(events, null, 2)}\n`);
      return 0;
    }
    if (events.length === 0) {
      process.stdout.write("No factory events found.\n");
      return 0;
    }
    for (const ev of events) {
      process.stdout.write(`${formatFactoryEventHuman(ev)}\n`);
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runDecisionsAnswer(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const id = opts.positionalArgs[1]?.trim();
  const positionalAnswer = opts.positionalArgs.slice(2).join(" ").trim();
  const answer = opts.answer ?? (positionalAnswer || undefined);
  if (!id || !answer || (opts.answer !== undefined && opts.positionalArgs.length > 2)) {
    process.stderr.write(
      "Usage: pi-fabric daemon decisions answer <id> --answer <choice> [--note <text>] [--cwd <dir>] [--json]\n",
    );
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const { decision } = await client.factoryDecisionsAnswer({
      id,
      answer,
      ...(opts.note !== undefined ? { note: opts.note } : {}),
      cwd: opts.cwd ?? process.cwd(),
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
    } else {
      process.stdout.write(`Answered decision ${decision.id} (status=${decision.status}, title=${decision.title})\n`);
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runDecisionsCancel(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const id = opts.positionalArgs[1]?.trim();
  if (!id || opts.positionalArgs.length > 2) {
    process.stderr.write(
      "Usage: pi-fabric daemon decisions cancel <id> [--reason <text>] [--cwd <dir>] [--json]\n",
    );
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const { decision } = await client.factoryDecisionsCancel({
      id,
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
      cwd: opts.cwd ?? process.cwd(),
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
    } else {
      process.stdout.write(`Cancelled decision ${decision.id} (status=${decision.status}, title=${decision.title})\n`);
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runDaemonDecisionsCli(
  opts: DaemonSubOptions,
  pathOpts: DaemonPathOpts,
): Promise<number> {
  const action = opts.positionalArgs[0];
  if (action === "answer") return runDecisionsAnswer(opts, pathOpts);
  if (action === "cancel") return runDecisionsCancel(opts, pathOpts);
  if (action !== undefined && action !== "list") {
    process.stderr.write(
      `pi-fabric daemon decisions: unknown action ${JSON.stringify(action)} (expected list|answer|cancel)\n`,
    );
    return 2;
  }
  if (action === "list" && opts.positionalArgs.length > 1) {
    process.stderr.write(
      "Usage: pi-fabric daemon decisions [list] [--cwd <dir>|--all] [--status <status>] [--limit <n>] [--json]\n",
    );
    return 2;
  }

  const client = await connectExistingOrEmptyList(opts, pathOpts);
  if (!client) return 0;
  try {
    const { decisions } = await client.factoryDecisionsList({
      ...(opts.all
        ? { allRepos: true, ...(opts.cwd ? { cwd: opts.cwd } : {}) }
        : { cwd: opts.cwd ?? process.cwd() }),
      ...(opts.status ? { status: opts.status } : {}),
      limit: opts.limit,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(decisions, null, 2)}\n`);
      return 0;
    }
    if (decisions.length === 0) {
      process.stdout.write("No factory decisions found.\n");
      return 0;
    }
    for (const decision of decisions) {
      const optionsPart = decision.options?.length
        ? ` options=[${decision.options.map((o) => `${o.id}:${o.label}`).join(", ")}]`
        : "";
      const cwdPart = decision.cwd ? ` cwd=${decision.cwd}` : "";
      process.stdout.write(
        `${decision.id.padEnd(20)} ${decision.status.padEnd(10)} ${decision.title}${optionsPart}${cwdPart}\n`,
      );
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runDaemonReposCli(
  opts: DaemonSubOptions,
  pathOpts: DaemonPathOpts,
): Promise<number> {
  const action = opts.positionalArgs[0] ?? "list";
  if (action === "list") {
    if (opts.positionalArgs.length > 1) {
      process.stderr.write("Usage: pi-fabric daemon repos [list] [--json]\n");
      return 2;
    }
    const client = await connectExistingOrEmptyList(opts, pathOpts);
    if (!client) return 0;
    try {
      const { repos } = await client.factoryReposList();
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(repos, null, 2)}\n`);
      } else if (repos.length === 0) {
        process.stdout.write("No watched factory repos configured.\n");
      } else {
        for (const repo of repos) {
          const hashPart = repo.manifestHash ? ` hash=${repo.manifestHash.slice(0, 12)}` : "";
          const errPart = repo.lastError ? ` error=${JSON.stringify(repo.lastError)}` : "";
          process.stdout.write(
            `${repo.repoRoot} enabled=${repo.enabled}${hashPart}${errPart}\n`,
          );
        }
      }
      return 0;
    } finally {
      client.close();
    }
  }
  if (action === "watch") {
    const target = opts.positionalArgs[1] ?? opts.cwd ?? process.cwd();
    const client = await connectExistingOrFail(opts, pathOpts);
    if (!client) return 1;
    try {
      const res = await client.factoryReposWatch(target);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Watching repo ${res.repo.repoRoot} (synced=${res.sync.synced}, schedules+${res.sync.schedulesUpserted}/-${res.sync.schedulesRemoved}, actors+${res.sync.actorsUpserted}/-${res.sync.actorsRemoved})\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }
  if (action === "unwatch") {
    const target = opts.positionalArgs[1] ?? opts.cwd ?? process.cwd();
    const client = await connectExistingOrFail(opts, pathOpts);
    if (!client) return 1;
    try {
      const res = await client.factoryReposUnwatch(target);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(
          res.removed ? `Unwatched repo ${path.resolve(target)}\n` : `Repo was not watched: ${path.resolve(target)}\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }
  if (action === "sync") {
    const target = opts.positionalArgs[1] ?? opts.cwd;
    const client = await connectExistingOrFail(opts, pathOpts);
    if (!client) return 1;
    try {
      const res = await client.factoryReposSync(target);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else if (res.results.length === 0) {
        process.stdout.write("No watched factory repos to sync.\n");
      } else {
        for (const item of res.results) {
          process.stdout.write(
            `${item.repoRoot}: synced=${item.synced}${item.skipped ? " (unchanged)" : ""} schedules=+${item.schedulesUpserted}/-${item.schedulesRemoved} actors=+${item.actorsUpserted}/-${item.actorsRemoved}${item.error ? ` error=${item.error}` : ""}\n`,
          );
        }
      }
      return 0;
    } finally {
      client.close();
    }
  }
  process.stderr.write("Usage: pi-fabric daemon repos <list|watch|unwatch|sync> [dir] [--json]\n");
  return 2;
}

async function runDaemonParkedCli(
  opts: DaemonSubOptions,
  pathOpts: DaemonPathOpts,
): Promise<number> {
  if (opts.positionalArgs.length > 0) {
    process.stderr.write("Usage: pi-fabric daemon parked [--all] [--json]\n");
    return 2;
  }
  const client = await connectExistingOrEmptyList(opts, pathOpts);
  if (!client) return 0;
  try {
    const { worktrees } = await client.factoryListParkedWorktrees(opts.all ? { includeUnparked: true } : {});
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(worktrees, null, 2)}\n`);
      return 0;
    }
    if (worktrees.length === 0) {
      process.stdout.write("No parked worktrees found.\n");
      return 0;
    }
    for (const item of worktrees) {
      const wt = item.worktree;
      const parts = [
        item.conversationId,
        ...(item.jobId ? [`job=${item.jobId}`] : []),
        `reason=${wt.parkReason ?? "-"}`,
        `branch=${wt.branch}`,
        `base=${wt.baseRef ?? "-"}`,
        ...(wt.parkedAt !== undefined ? [`parkedAt=${new Date(wt.parkedAt).toISOString()}`] : []),
        `path=${wt.path}`,
        ...(!item.existsOnDisk ? ["[missing]"] : []),
      ];
      process.stdout.write(`${parts.join(" ")}\n`);
    }
    return 0;
  } finally {
    client.close();
  }
}

async function runWorktreeDiff(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const id = opts.positionalArgs[1]?.trim();
  if (!id || opts.positionalArgs.length > 2) {
    process.stderr.write("Usage: pi-fabric daemon worktree diff <conversationId> [--max-chars <n>] [--json]\n");
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const result = await client.diffConversation(
      id,
      opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {},
    );
    return writeWorktreeDiff(result, opts.json);
  } finally {
    client.close();
  }
}

async function runWorktreeMerge(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const id = opts.positionalArgs[1]?.trim();
  if (!id || opts.positionalArgs.length > 2) {
    process.stderr.write(
      "Usage: pi-fabric daemon worktree merge <conversationId> [--strategy <ff-only|merge|squash>] [--cleanup] [--delete-branch] [--dry-run] [--commit-message <msg>] [--verify <cmd>] [--auto-rebase|--no-auto-rebase] [--json]\n",
    );
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const result = await client.mergeConversation(id, {
      autoCommit: true,
      parkOnDirtyParent: true,
      ...(opts.strategy ? { strategy: opts.strategy } : {}),
      ...(opts.cleanup ? { cleanup: true } : {}),
      ...(opts.deleteBranch ? { deleteBranch: true } : {}),
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.commitMessage ? { commitMessage: opts.commitMessage } : {}),
      ...(opts.verify ? { verify: opts.verify } : {}),
      ...(opts.autoRebase !== undefined ? { autoRebase: opts.autoRebase } : {}),
    });
    return writeWorktreeMerge(result, opts);
  } finally {
    client.close();
  }
}

async function runWorktreeCleanup(opts: DaemonSubOptions, pathOpts: DaemonPathOpts): Promise<number> {
  const id = opts.positionalArgs[1]?.trim();
  if (!id || opts.positionalArgs.length > 2) {
    process.stderr.write("Usage: pi-fabric daemon worktree cleanup <conversationId> [--delete-branch] [--json]\n");
    return 2;
  }
  const client = await connectExistingOrFail(opts, pathOpts);
  if (!client) return 1;
  try {
    const result = await client.cleanupConversationWorktree(id, opts.deleteBranch);
    if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(result.cleanedUp ? `Cleaned up worktree for ${id}.\n` : `No worktree found for ${id}.\n`);
    return 0;
  } finally {
    client.close();
  }
}

async function runDaemonWorktreeCli(
  opts: DaemonSubOptions,
  pathOpts: DaemonPathOpts,
): Promise<number> {
  const action = opts.positionalArgs[0];
  if (action === "diff") return runWorktreeDiff(opts, pathOpts);
  if (action === "merge") return runWorktreeMerge(opts, pathOpts);
  if (action === "cleanup") return runWorktreeCleanup(opts, pathOpts);
  process.stderr.write(
    "Usage: pi-fabric daemon worktree <diff|merge|cleanup> <conversationId> [options]\n",
  );
  return 2;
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
  let openDecisions = 0;
  let fetchedDecisions = false;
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
      if (!opts.meshRoot && !opts.cwd && !process.env.PI_FABRIC_MESH_ROOT) {
        try {
          const { decisions } = await client.factoryDecisionsList({
            allRepos: true,
            cwd: process.cwd(),
            status: "open",
            limit: 200,
          });
          openDecisions = decisions.length;
          fetchedDecisions = true;
        } catch {
          fetchedDecisions = false;
        }
      }
    } finally {
      client.close();
    }
  }

  if (!fetchedDecisions) {
    const meshRootCandidate =
      opts.meshRoot ??
      process.env.PI_FABRIC_MESH_ROOT ??
      path.join(opts.cwd ?? process.cwd(), ".pi", "fabric", "mesh");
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

export interface DrainHostResult {
  buildHash: string;
  runtimeDir: string;
  windows?: number;
  refused?: string;
  /** The host's build has no drain support, so it would never answer drain_host. */
  unsupported?: true;
  error?: string;
}

type DrainableHost = {
  client: Pick<InteractiveHostClient, "status" | "drainHost" | "close">;
  buildHash: string;
  runtimeDir: string;
};

/** Ask each host to drain; hosts whose status lacks `draining` predate the feature and are skipped. */
export async function drainInteractiveHosts(
  hosts: DrainableHost[],
  options: { now?: boolean },
): Promise<DrainHostResult[]> {
  const results: DrainHostResult[] = [];
  for (const { client, buildHash, runtimeDir } of hosts) {
    try {
      const status = await client.status();
      if (typeof (status as { draining?: unknown }).draining !== "boolean") {
        results.push({ buildHash, runtimeDir, unsupported: true });
        continue;
      }
      const result = await client.drainHost(options.now ? { now: true } : {});
      results.push({ buildHash, runtimeDir, ...result });
    } catch (error) {
      results.push({ buildHash, runtimeDir, error: error instanceof Error ? error.message : String(error) });
    } finally {
      client.close();
    }
  }
  return results;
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

  const buildConnectOptions = () => ({
    ...pathOpts,
    ...(opts.maxShards !== undefined ? { maxShards: opts.maxShards } : {}),
    ...(opts.idleExitMs !== undefined ? { idleExitMs: opts.idleExitMs } : {}),
    ...(opts.contextRetentionMs !== undefined ? { contextRetentionMs: opts.contextRetentionMs } : {}),
    ...(opts.documentRetentionMs !== undefined ? { documentRetentionMs: opts.documentRetentionMs } : {}),
    ...(opts.bridgePiExtensions !== undefined ? { bridgePiExtensions: opts.bridgePiExtensions } : {}),
    ...(opts.desktopNotifications !== undefined ? { desktopNotifications: opts.desktopNotifications } : {}),
  });

  if (sub === "start") {
    const client = await FabricDaemonClient.ensureConnected(buildConnectOptions());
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

  if (sub === "reload") {
    const client = await connectExistingOrFail(opts, pathOpts);
    if (!client) return 1;
    try {
      const result = await client.reload();
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(
          `Daemon reload requested (exitCode=${result.exitCode}, drainedJobs=${result.drainedJobs}).\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "restart") {
    const existing = await FabricDaemonClient.connectExisting(pathOpts);
    if (existing) {
      try {
        await existing.shutdown();
      } catch {
        // Socket may close as server exits.
      } finally {
        existing.close();
      }
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const probe = await FabricDaemonClient.connectExisting(pathOpts);
        if (!probe) break;
        probe.close();
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const client = await FabricDaemonClient.ensureConnected(buildConnectOptions());
    try {
      const status = await client.status();
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ restarted: true, running: true, ...status }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `pi-fabric daemon restarted (pid ${status.pid}, ${status.shards.length}/${status.maxShards} shards, socket ${status.socketPath})\n`,
        );
      }
      return 0;
    } finally {
      client.close();
    }
  }

  if (sub === "drain") {
    const hosts = await InteractiveHostClient.connectOtherBuilds(
      opts.agentDir ? { agentDir: opts.agentDir } : {},
    );
    const results = await drainInteractiveHosts(hosts, opts.now ? { now: true } : {});
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ hosts: results }, null, 2)}\n`);
    } else if (results.length === 0) {
      process.stdout.write("No interactive hosts from other pi-fabric builds are running.\n");
    } else {
      for (const r of results) {
        const label = `build ${r.buildHash.slice(0, 12)} (${r.runtimeDir})`;
        if (r.error) process.stdout.write(`${label}: failed: ${r.error}\n`);
        else if (r.unsupported)
          process.stdout.write(
            `${label}: predates drain support; close and reopen its windows manually\n`,
          );
        else if (r.refused) process.stdout.write(`${label}: refused: ${r.refused}\n`);
        else
          process.stdout.write(
            `${label}: draining ${r.windows} window(s)${opts.now ? " now" : " as they go idle"}\n`,
          );
      }
    }
    return results.some((r) => r.error) ? 1 : 0;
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
        if (f.rssBackpressure) {
          const rssMib = f.rssBytes !== undefined ? `${(f.rssBytes / (1024 * 1024)).toFixed(1)} MiB` : "unknown";
          const limitMib = f.rssLimitBytes !== undefined ? `${(f.rssLimitBytes / (1024 * 1024)).toFixed(1)} MiB` : "unknown";
          lines.push(
            `  WARNING:        RSS backpressure active (${rssMib} / ${limitMib} limit); new factory jobs paused`,
          );
        }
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
    const tail = readLogTail(paths.logPath, Math.max(1, opts.lines));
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
          `${JSON.stringify({ running: false, dryRun: opts.dryRun, prunedConversations: 0, prunedSessions: 0, prunedFactoryJobs: 0, prunedLegacyDirs: [], prunedParkedWorktrees: 0, prunedClosedBreakers: 0, prunedStaleMergeTrials: 0, walCheckpointed: false, logRotated: false, freedBytes: 0 })}\n`,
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
        pruneTerminalSessions: opts.pruneSessions,
        checkpointWal: opts.checkpointWal,
        rotateLog: opts.rotateLog,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const mode = result.dryRun ? " (dry-run)" : "";
        process.stdout.write(
          `Daemon GC${mode}: conversations=${result.prunedConversations}, sessions=${result.prunedSessions ?? 0}, factoryJobs=${result.prunedFactoryJobs}, legacyDirs=${result.prunedLegacyDirs.length}, parkedWorktrees=${result.prunedParkedWorktrees ?? 0}, closedBreakers=${result.prunedClosedBreakers ?? 0}, mergeTrials=${result.prunedStaleMergeTrials ?? 0}, wal=${Boolean(result.walCheckpointed)}, logRotated=${Boolean(result.logRotated)}, freed=${formatBytes(result.freedBytes)}\n`,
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
    const client = await connectExistingOrFail(opts, pathOpts);
    if (!client) return 1;
    try {
      const result = await client.factoryDiffJob(
        opts.targetId,
        opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {},
      );
      return writeWorktreeDiff(result, opts.json);
    } finally {
      client.close();
    }
  }

  if (sub === "job-merge") {
    if (!opts.targetId) throw new Error("daemon job-merge requires <jobId>");
    const client = await connectExistingOrFail(opts, pathOpts);
    if (!client) return 1;
    try {
      const result = await client.factoryMergeJob(opts.targetId, {
        autoCommit: true,
        parkOnDirtyParent: true,
        ...(opts.strategy ? { strategy: opts.strategy } : {}),
        ...(opts.cleanup ? { cleanup: true } : {}),
        ...(opts.deleteBranch ? { deleteBranch: true } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.commitMessage ? { commitMessage: opts.commitMessage } : {}),
        ...(opts.verify ? { verify: opts.verify } : {}),
        ...(opts.autoRebase !== undefined ? { autoRebase: opts.autoRebase } : {}),
      });
      return writeWorktreeMerge(result, opts);
    } finally {
      client.close();
    }
  }

  if (sub === "parked") {
    return runDaemonParkedCli(opts, pathOpts);
  }

  if (sub === "worktree") {
    return runDaemonWorktreeCli(opts, pathOpts);
  }

  if (sub === "schedules") {
    return runDaemonSchedulesCli(opts, pathOpts);
  }

  if (sub === "actors") {
    return runDaemonActorsCli(opts, pathOpts);
  }

  if (sub === "breakers") {
    return runDaemonBreakersCli(opts, pathOpts);
  }

  if (sub === "events") {
    return runDaemonEventsCli(opts, pathOpts);
  }

  if (sub === "decisions") {
    return runDaemonDecisionsCli(opts, pathOpts);
  }

  if (sub === "repos") {
    return runDaemonReposCli(opts, pathOpts);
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
