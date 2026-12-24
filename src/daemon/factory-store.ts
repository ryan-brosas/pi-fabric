import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { budgetAdmits } from "../verified/budget.js";
import {
  decideDaemonCircuitBreaker,
  decideDaemonFactoryCascadeRetry,
  decideDaemonFactoryDag,
  stepDaemonCircuitBreaker,
  stepDaemonFactoryJob,
  type VerifiedBreakerOutcome,
  type VerifiedFactoryJobState,
} from "../verified/daemon.js";
import { nextCronAt, validateCron } from "./cron.js";
import { MAX_STORED_FACTORY_EVENTS, matchFactoryTopic } from "./factory-events.js";
import { checkpointSqliteWal } from "./index-db.js";
import type {
  DaemonFactoryActor,
  DaemonFactoryActorDefinition,
  DaemonFactoryActorUpsertParams,
  DaemonFactoryBreakerLimits,
  DaemonFactoryBreakerState,
  DaemonFactoryDependencyFailurePolicy,
  DaemonFactoryEnqueueParams,
  DaemonFactoryEvent,
  DaemonFactoryEventsFilter,
  DaemonFactoryJob,
  DaemonFactoryJobCheckpoint,
  DaemonFactoryJobKind,
  DaemonFactoryJobsFilter,
  DaemonFactoryJobStatus,
  DaemonFactoryRepoRecord,
  DaemonFactorySchedule,
  DaemonFactoryScheduleKind,
  DaemonFactoryScheduleUpsertParams,
  DaemonFactoryStatusSnapshot,
} from "./protocol.js";

const PATH_SEP_RE = path.sep === "\\" ? /[\\/]+/ : /\/+/;

/**
 * Resolve `inputPath` segment by segment, expanding existing symlinks via `lstatSync` +
 * `readlinkSync` before applying `..` even when trailing path components do not exist.
 */
export const resolveCanonicalPath = (
  inputPath: string,
  options: { label?: string; maxSymlinks?: number; baseDir?: string } = {},
): string => {
  const label = options.label ?? "path";
  const maxSymlinks = options.maxSymlinks ?? 32;
  let current: string;
  let queue: string[];
  if (path.isAbsolute(inputPath)) {
    const parsed = path.parse(inputPath);
    current = parsed.root;
    queue = inputPath.slice(parsed.root.length).split(PATH_SEP_RE).filter(Boolean);
  } else {
    const rawBase = options.baseDir ?? process.cwd();
    current = resolveCanonicalPath(rawBase, { label: `${label} base`, maxSymlinks });
    queue = inputPath.split(PATH_SEP_RE).filter(Boolean);
  }
  let symlinkHops = 0;
  let seenMissing = false;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === ".") continue;
    if (seg === "..") {
      current = path.dirname(current);
      seenMissing = false;
      continue;
    }
    const next = path.join(current, seg);
    if (seenMissing) {
      current = next;
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        seenMissing = true;
        current = next;
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${label} cannot be resolved safely (${next}): ${message}`);
    }
    if (stat.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > maxSymlinks) {
        throw new Error(`${label} exceeded symlink resolution limit (${maxSymlinks}): ${inputPath}`);
      }
      const linkTarget = fs.readlinkSync(next);
      if (path.isAbsolute(linkTarget)) {
        const targetParsed = path.parse(linkTarget);
        current = targetParsed.root;
        queue.unshift(...linkTarget.slice(targetParsed.root.length).split(PATH_SEP_RE).filter(Boolean));
      } else {
        queue.unshift(...linkTarget.split(PATH_SEP_RE).filter(Boolean));
      }
      seenMissing = false;
      continue;
    }
    current = next;
  }
  return current;
};

const isPathInsideDir = (parentDir: string, childPath: string): boolean => {
  const rel = path.relative(parentDir, childPath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

export interface FactoryHealStateRecord {
  targetKey: string;
  targetKind: "worktree" | "job";
  repoRoot: string;
  jobId?: string;
  conversationId?: string;
  lastTrigger: string;
  deterministicAttempts: number;
  llmAttempts: number;
  status: string;
  decisionId?: string;
  lastAction?: string;
  lastError?: string;
  nextAttemptAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface DaemonFactoryDagResolution {
  promoted: DaemonFactoryJob[];
  cascaded: DaemonFactoryJob[];
}

export interface ResolvedFactoryBreakerPolicy {
  maxConsecutiveFailures: number;
  maxWindowSpendUsd: number;
  spendWindowMs: number;
  maxTriggersPerWindow: number;
  triggerWindowMs: number;
  cooldownMs: number;
}

interface TriggerPolicies {
  scopeKey: string;
  repoScopeKey?: string;
  globalPolicy: ResolvedFactoryBreakerPolicy;
  repoPolicy?: ResolvedFactoryBreakerPolicy;
  scopePolicy: ResolvedFactoryBreakerPolicy;
}

interface TriggerResult {
  enqueued: boolean;
  deduplicated?: boolean;
  job?: DaemonFactoryJob;
  tripped: BreakerTrippedEvent[];
}

type ScheduleOccurrence = { id: string; dueAt: number };

interface BreakerTrippedEvent {
  scopeKey: string;
  reason: string;
  action: string;
  openUntil?: number;
}

/** A breaker that left Open/HalfOpen and is Closed again. */
export interface BreakerRecoveredEvent {
  scopeKey: string;
  previousState: "open" | "half_open";
}

export interface FactoryEventInput {
  topic: string;
  source: string;
  scopeKey?: string;
  jobId?: string;
  conversationId?: string;
  cwd?: string;
  originActorId?: string;
  hopDepth?: number;
  payload?: Record<string, unknown>;
}

interface EventRow {
  seq: number;
  id: string;
  topic: string;
  source: string;
  scope_key: string | null;
  job_id: string | null;
  conversation_id: string | null;
  cwd: string | null;
  origin_actor_id: string | null;
  hop_depth: number;
  payload_json: string;
  created_at: number;
}

interface JobRow {
  id: string;
  pool: string;
  kind: string;
  payload_json: string;
  status: string;
  priority: number;
  attempts: number;
  max_attempts: number;
  next_run_at: number;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
  conversation_id: string | null;
  result_json: string | null;
  error: string | null;
  idempotency_key: string | null;
  root_id: string | null;
  parent_job_id: string | null;
  on_dep_failure: string | null;
  cwd: string;
  repo_root?: string | null;
  merge_outcome?: string | null;
  cost_usd: number;
  trigger_source: string | null;
  checkpoint_json?: string | null;
}

interface RepoRow {
  repo_root: string;
  enabled: number;
  manifest_hash: string | null;
  last_synced_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface HealStateRow {
  target_key: string;
  target_kind: string;
  repo_root: string;
  job_id: string | null;
  conversation_id: string | null;
  last_trigger: string;
  deterministic_attempts: number;
  llm_attempts: number;
  status: string;
  decision_id: string | null;
  last_action: string | null;
  last_error: string | null;
  next_attempt_at: number | null;
  created_at: number;
  updated_at: number;
}

interface ScheduleRow {
  id: string;
  name: string;
  kind: string;
  cron_expr: string | null;
  interval_ms: number | null;
  run_at: number | null;
  job_kind: string;
  payload_json: string;
  pool: string;
  priority: number;
  max_attempts: number;
  enabled: number;
  limits_json: string | null;
  next_run_at: number | null;
  last_run_at: number | null;
  created_at: number;
  updated_at: number;
  cwd: string;
}

interface BreakerRow {
  scope_key: string;
  state: string;
  consecutive_failures: number;
  trip_count: number;
  tripped_reason: string | null;
  opened_at: number | null;
  open_until: number | null;
  last_failure_at: number | null;
  last_success_at: number | null;
  reset_rowid: number | null;
  reset_seq: number | null;
  updated_at: number;
}

interface ActorRow {
  id: string;
  name: string;
  cwd: string;
  mesh_root: string | null;
  definition_json: string;
  status: string;
  enabled: number;
  last_run_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  cursor_offset: number;
  cursor_seq: number | null;
  factory_cursor_seq?: number | null;
}

const safeJsonParse = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

const sanitizeBreakerLimits = (limits: DaemonFactoryBreakerLimits | undefined): DaemonFactoryBreakerLimits | undefined => {
  if (!limits) return undefined;
  const out: DaemonFactoryBreakerLimits = {};
  const nonNegInt = (value: unknown, field: string): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`Invalid breaker limit ${field}: expected non-negative finite number`);
    }
    return Math.trunc(value);
  };
  const posInt = (value: unknown, field: string): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
      throw new Error(`Invalid breaker limit ${field}: expected positive finite number`);
    }
    return Math.trunc(value);
  };
  const maxConsecutiveFailures = nonNegInt(limits.maxConsecutiveFailures, "maxConsecutiveFailures");
  if (maxConsecutiveFailures !== undefined) out.maxConsecutiveFailures = maxConsecutiveFailures;
  if (limits.maxWindowSpendUsd !== undefined) {
    if (typeof limits.maxWindowSpendUsd !== "number" || !Number.isFinite(limits.maxWindowSpendUsd) || limits.maxWindowSpendUsd < 0) {
      throw new Error("Invalid breaker limit maxWindowSpendUsd: expected non-negative finite number");
    }
    out.maxWindowSpendUsd = limits.maxWindowSpendUsd;
  }
  const spendWindowMs = posInt(limits.spendWindowMs, "spendWindowMs");
  if (spendWindowMs !== undefined) out.spendWindowMs = spendWindowMs;
  const maxTriggersPerWindow = nonNegInt(limits.maxTriggersPerWindow, "maxTriggersPerWindow");
  if (maxTriggersPerWindow !== undefined) out.maxTriggersPerWindow = maxTriggersPerWindow;
  const triggerWindowMs = posInt(limits.triggerWindowMs, "triggerWindowMs");
  if (triggerWindowMs !== undefined) out.triggerWindowMs = triggerWindowMs;
  const cooldownMs = posInt(limits.cooldownMs, "cooldownMs");
  if (cooldownMs !== undefined) out.cooldownMs = cooldownMs;
  return Object.keys(out).length > 0 ? out : undefined;
};

const normalizeDepPolicy = (value: unknown): DaemonFactoryDependencyFailurePolicy | undefined =>
  value === "fail" || value === "block" || value === "skip" ? value : undefined;

const normalizeDependsOn = (dependsOn: readonly string[] | undefined): string[] => {
  if (dependsOn === undefined) return [];
  if (!Array.isArray(dependsOn)) {
    throw new Error("dependsOn must be an array of job IDs");
  }
  const depIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of dependsOn) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error("dependsOn entries must be non-empty job IDs");
    }
    const depId = raw.trim();
    if (!seen.has(depId)) {
      seen.add(depId);
      depIds.push(depId);
    }
  }
  return depIds;
};

type VerifiedJobPhase = VerifiedFactoryJobState["phase"];
const asVerifiedJobPhase = (status: string): VerifiedJobPhase | undefined =>
  status === "Queued" ||
  status === "Claimed" ||
  status === "Running" ||
  status === "Completed" ||
  status === "RetryWait" ||
  status === "DeadLetter" ||
  status === "Cancelled"
    ? status
    : undefined;

const topologicalSortSubgraph = (
  createdAtById: ReadonlyMap<string, number>,
  edges: readonly { from: string; to: string }[],
): string[] => {
  const compareIds = (a: string, b: string): number =>
    (createdAtById.get(a) ?? 0) - (createdAtById.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0);
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of createdAtById.keys()) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }
  for (const edge of edges) {
    if (!createdAtById.has(edge.from) || !createdAtById.has(edge.to)) continue;
    adj.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }
  const ready: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) ready.push(id);
  }
  ready.sort(compareIds);
  const ordered: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    ordered.push(current);
    let added = false;
    for (const next of adj.get(current) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        ready.push(next);
        added = true;
      }
    }
    if (added) ready.sort(compareIds);
  }
  return ordered;
};

/** Reset ignores the failure cap; any valid value satisfies the kernel's parameter. */
const DEFAULT_RESET_MAX_FAILURES = 0;

const checkpointFromJson = (raw: string): { checkpoint: DaemonFactoryJobCheckpoint } | undefined => {
  const parsed = safeJsonParse<DaemonFactoryJobCheckpoint | null>(raw, null);
  return parsed && typeof parsed === "object" ? { checkpoint: parsed } : undefined;
};

const rowToEvent = (row: EventRow): DaemonFactoryEvent => ({
  seq: row.seq,
  id: row.id,
  topic: row.topic,
  source: row.source,
  ...(row.scope_key ? { scopeKey: row.scope_key } : {}),
  ...(row.job_id ? { jobId: row.job_id } : {}),
  ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
  ...(row.cwd ? { cwd: row.cwd } : {}),
  ...(row.origin_actor_id ? { originActorId: row.origin_actor_id } : {}),
  ...(row.hop_depth > 0 ? { hopDepth: row.hop_depth } : {}),
  payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
  createdAt: row.created_at,
});

type BreakerDbState = "closed" | "half_open" | "open";
const breakerPhaseOf = (state: string): "Closed" | "HalfOpen" | "Open" =>
  state === "open" ? "Open" : state === "half_open" ? "HalfOpen" : "Closed";
const breakerStateOf = (phase: "Closed" | "HalfOpen" | "Open"): BreakerDbState =>
  phase === "Open" ? "open" : phase === "HalfOpen" ? "half_open" : "closed";

const extractMergeOutcome = (result: unknown): "merged" | "parked" | undefined => {
  if (!result || typeof result !== "object") return undefined;
  const pipeline = (result as { pipeline?: unknown }).pipeline;
  if (!pipeline || typeof pipeline !== "object") return undefined;
  const merge = (pipeline as { merge?: unknown }).merge;
  if (!merge || typeof merge !== "object") return undefined;
  if ((merge as { parked?: unknown }).parked === true) return "parked";
  if ((merge as { merged?: unknown }).merged === true) return "merged";
  return undefined;
};

const rowToJob = (row: JobRow, dependsOn?: string[]): DaemonFactoryJob => {
  const onDependencyFailure = normalizeDepPolicy(row.on_dep_failure);
  const parsedResult = row.result_json !== null ? safeJsonParse<unknown>(row.result_json, null) : undefined;
  const mergeOutcome =
    row.merge_outcome === "merged" || row.merge_outcome === "parked"
      ? row.merge_outcome
      : extractMergeOutcome(parsedResult);
  return {
    id: row.id,
    pool: row.pool,
    kind: (row.kind === "agent" || row.kind === "actor_turn" ? row.kind : "prompt") as DaemonFactoryJobKind,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    status: row.status as DaemonFactoryJobStatus,
    priority: row.priority,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextRunAt: row.next_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.started_at !== null ? { startedAt: row.started_at } : {}),
    ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    ...(parsedResult !== undefined ? { result: parsedResult } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    ...(row.root_id ? { rootId: row.root_id } : {}),
    ...(row.parent_job_id ? { parentJobId: row.parent_job_id } : {}),
    ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
    ...(onDependencyFailure ? { onDependencyFailure } : {}),
    cwd: row.cwd,
    ...(row.repo_root ? { repoRoot: row.repo_root } : {}),
    ...(mergeOutcome ? { mergeOutcome } : {}),
    ...(typeof row.cost_usd === "number" && Number.isFinite(row.cost_usd) && row.cost_usd > 0 ? { costUsd: row.cost_usd } : {}),
    ...(row.trigger_source ? { triggerSource: row.trigger_source } : {}),
    ...(row.checkpoint_json ? checkpointFromJson(row.checkpoint_json) : {}),
  };
};

const rowToRepo = (row: RepoRow): DaemonFactoryRepoRecord => ({
  repoRoot: row.repo_root,
  enabled: row.enabled === 1,
  ...(row.manifest_hash ? { manifestHash: row.manifest_hash } : {}),
  ...(row.last_synced_at !== null ? { lastSyncedAt: row.last_synced_at } : {}),
  ...(row.last_error ? { lastError: row.last_error } : {}),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const rowToHealState = (row: HealStateRow): FactoryHealStateRecord => ({
  targetKey: row.target_key,
  targetKind: row.target_kind === "worktree" ? "worktree" : "job",
  repoRoot: row.repo_root,
  ...(row.job_id ? { jobId: row.job_id } : {}),
  ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
  lastTrigger: row.last_trigger,
  deterministicAttempts: row.deterministic_attempts,
  llmAttempts: row.llm_attempts,
  status: row.status,
  ...(row.decision_id ? { decisionId: row.decision_id } : {}),
  ...(row.last_action ? { lastAction: row.last_action } : {}),
  ...(row.last_error ? { lastError: row.last_error } : {}),
  ...(row.next_attempt_at !== null ? { nextAttemptAt: row.next_attempt_at } : {}),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const rowToSchedule = (row: ScheduleRow): DaemonFactorySchedule => {
  const limits = row.limits_json
    ? sanitizeBreakerLimits(safeJsonParse<DaemonFactoryBreakerLimits | undefined>(row.limits_json, undefined))
    : undefined;
  return {
    id: row.id,
    name: row.name,
    kind: (row.kind === "interval" || row.kind === "once" ? row.kind : "cron") as DaemonFactoryScheduleKind,
    ...(row.cron_expr ? { cronExpr: row.cron_expr } : {}),
    ...(row.interval_ms !== null ? { intervalMs: row.interval_ms } : {}),
    ...(row.run_at !== null ? { runAt: row.run_at } : {}),
    jobKind: (row.job_kind === "agent" || row.job_kind === "actor_turn" ? row.job_kind : "prompt") as DaemonFactoryJobKind,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    pool: row.pool,
    priority: row.priority,
    maxAttempts: row.max_attempts,
    enabled: row.enabled === 1,
    ...(limits ? { limits } : {}),
    ...(row.next_run_at !== null ? { nextRunAt: row.next_run_at } : {}),
    ...(row.last_run_at !== null ? { lastRunAt: row.last_run_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cwd: row.cwd,
  };
};

const rowToBreaker = (row: BreakerRow, windowSpendUsd: number, windowTriggers: number): DaemonFactoryBreakerState => ({
  scopeKey: row.scope_key,
  state: (row.state === "open" || row.state === "half_open" ? row.state : "closed") as DaemonFactoryBreakerState["state"],
  consecutiveFailures: row.consecutive_failures,
  tripCount: row.trip_count,
  ...(row.tripped_reason ? { trippedReason: row.tripped_reason } : {}),
  ...(row.opened_at !== null ? { openedAt: row.opened_at } : {}),
  ...(row.open_until !== null ? { openUntil: row.open_until } : {}),
  ...(row.last_failure_at !== null ? { lastFailureAt: row.last_failure_at } : {}),
  ...(row.last_success_at !== null ? { lastSuccessAt: row.last_success_at } : {}),
  windowSpendUsd,
  windowTriggers,
  updatedAt: row.updated_at,
});

const rowToActor = (row: ActorRow): DaemonFactoryActor => ({
  id: row.id,
  name: row.name,
  cwd: row.cwd,
  ...(row.mesh_root ? { meshRoot: row.mesh_root } : {}),
  definition: safeJsonParse<DaemonFactoryActorDefinition>(row.definition_json, { instructions: "" }),
  status: (row.status === "running" || row.status === "stopped" || row.status === "error" ? row.status : "idle"),
  enabled: row.enabled === 1,
  ...(row.last_run_at !== null ? { lastRunAt: row.last_run_at } : {}),
  ...(row.last_error ? { lastError: row.last_error } : {}),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  cursorOffset: row.cursor_offset,
  ...(row.cursor_seq !== null ? { cursorSeq: row.cursor_seq } : {}),
  factoryCursorSeq: Number(row.factory_cursor_seq ?? 0),
});

const normalizePayload = (params: DaemonFactoryEnqueueParams): Record<string, unknown> => {
  const payload: Record<string, unknown> = params.payload ? { ...params.payload } : {};
  if (params.task !== undefined && payload.task === undefined) payload.task = params.task;
  if (params.prompt !== undefined && payload.prompt === undefined) payload.prompt = params.prompt;
  if (params.actorId !== undefined && payload.actorId === undefined) payload.actorId = params.actorId;
  if (params.message !== undefined && payload.message === undefined) payload.message = params.message;
  if (params.data !== undefined && payload.data === undefined) payload.data = params.data;
  if (params.model !== undefined && payload.model === undefined) payload.model = params.model;
  if (params.thinking !== undefined && payload.thinking === undefined) payload.thinking = params.thinking;
  if (params.tools !== undefined && payload.tools === undefined) payload.tools = [...params.tools];
  if (params.systemPrompt !== undefined && payload.systemPrompt === undefined) payload.systemPrompt = params.systemPrompt;
  if (params.maxTurns !== undefined && payload.maxTurns === undefined) payload.maxTurns = params.maxTurns;
  if (params.name !== undefined && payload.name === undefined) payload.name = params.name;
  if (params.worktree !== undefined && payload.worktree === undefined) payload.worktree = params.worktree;
  if (params.worktreeSetup !== undefined && payload.worktreeSetup === undefined) payload.worktreeSetup = params.worktreeSetup;
  if (params.verify !== undefined && payload.verify === undefined) payload.verify = params.verify;
  if (params.autoCommit !== undefined && payload.autoCommit === undefined) payload.autoCommit = params.autoCommit;
  if (params.autoMerge !== undefined && payload.autoMerge === undefined) payload.autoMerge = params.autoMerge;
  if (params.commitMessage !== undefined && payload.commitMessage === undefined) payload.commitMessage = params.commitMessage;
  if (params.seed !== undefined && payload.seed === undefined) payload.seed = params.seed;
  if (params.injectUpstream !== undefined && payload.injectUpstream === undefined) {
    payload.injectUpstream = params.injectUpstream;
  }
  if (params.baseRef !== undefined && payload.baseRef === undefined) payload.baseRef = params.baseRef;
  if (params.baseJobId !== undefined && payload.baseJobId === undefined) payload.baseJobId = params.baseJobId;
  if (params.chainWorktree !== undefined && payload.chainWorktree === undefined) {
    payload.chainWorktree = params.chainWorktree;
  }
  if (params.fallbackModels !== undefined && payload.fallbackModels === undefined) {
    payload.fallbackModels = [...params.fallbackModels];
  }
  if (params.modelMatch !== undefined && payload.modelMatch === undefined) payload.modelMatch = params.modelMatch;
  if (params.skills !== undefined && payload.skills === undefined) payload.skills = params.skills;
  return payload;
};

/**
 * Durable SQLite store for background daemon jobs, cron/interval/once schedules,
 * and persistent daemon-hosted actors. Job transitions follow `stepDaemonFactoryJob`.
 */
export class DaemonFactoryStore {
  readonly #db: DatabaseSync;
  #lastDagScan: { local: number; external: number; at: number } | undefined;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  static async open(filePath: string): Promise<DaemonFactoryStore> {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const { DatabaseSync: SqliteDatabaseSync } = await import("node:sqlite");
    const db = new SqliteDatabaseSync(filePath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS factory_jobs (
        id TEXT PRIMARY KEY,
        pool TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_run_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        conversation_id TEXT,
        result_json TEXT,
        error TEXT,
        idempotency_key TEXT,
        root_id TEXT,
        parent_job_id TEXT,
        on_dep_failure TEXT,
        cwd TEXT NOT NULL,
        repo_root TEXT,
        merge_outcome TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        trigger_source TEXT,
        job_seq INTEGER NOT NULL DEFAULT 0,
        checkpoint_json TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_jobs_idem
        ON factory_jobs(idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_factory_jobs_due
        ON factory_jobs(status, next_run_at, priority DESC, created_at ASC);

      CREATE TABLE IF NOT EXISTS factory_job_deps (
        job_id TEXT NOT NULL,
        depends_on_job_id TEXT NOT NULL,
        PRIMARY KEY (job_id, depends_on_job_id)
      );
      CREATE INDEX IF NOT EXISTS idx_factory_job_deps_upstream
        ON factory_job_deps(depends_on_job_id);

      CREATE TABLE IF NOT EXISTS factory_schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        cron_expr TEXT,
        interval_ms INTEGER,
        run_at INTEGER,
        job_kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        pool TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        enabled INTEGER NOT NULL DEFAULT 1,
        limits_json TEXT,
        next_run_at INTEGER,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cwd TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_factory_schedules_due
        ON factory_schedules(enabled, next_run_at);

      CREATE TABLE IF NOT EXISTS factory_actors (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cwd TEXT NOT NULL,
        mesh_root TEXT,
        definition_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'idle',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cursor_offset INTEGER NOT NULL DEFAULT 0,
        cursor_seq INTEGER,
        factory_cursor_seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_actors_cwd_name
        ON factory_actors(cwd, name);

      CREATE TABLE IF NOT EXISTS factory_breakers (
        scope_key TEXT PRIMARY KEY,
        state TEXT NOT NULL DEFAULT 'closed',
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        trip_count INTEGER NOT NULL DEFAULT 0,
        tripped_reason TEXT,
        opened_at INTEGER,
        open_until INTEGER,
        last_failure_at INTEGER,
        last_success_at INTEGER,
        reset_rowid INTEGER,
        reset_seq INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS factory_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        topic TEXT NOT NULL,
        source TEXT NOT NULL,
        scope_key TEXT,
        job_id TEXT,
        conversation_id TEXT,
        cwd TEXT,
        origin_actor_id TEXT,
        hop_depth INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_factory_events_topic ON factory_events(topic, seq);
      CREATE TABLE IF NOT EXISTS factory_meta (
        key TEXT PRIMARY KEY,
        value_int INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS factory_repos (
        repo_root TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        manifest_hash TEXT,
        last_synced_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS factory_heal_state (
        target_key TEXT PRIMARY KEY,
        target_kind TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        job_id TEXT,
        conversation_id TEXT,
        last_trigger TEXT NOT NULL,
        deterministic_attempts INTEGER NOT NULL DEFAULT 0,
        llm_attempts INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        decision_id TEXT,
        last_action TEXT,
        last_error TEXT,
        next_attempt_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_factory_heal_state_repo ON factory_heal_state(repo_root, updated_at DESC);
    `);
    const jobColumns = new Set(
      (db.prepare("PRAGMA table_info(factory_jobs)").all() as Array<{ name: string }>).map((r) => r.name),
    );
    if (!jobColumns.has("cost_usd")) {
      db.exec("ALTER TABLE factory_jobs ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0");
    }
    if (!jobColumns.has("trigger_source")) {
      db.exec("ALTER TABLE factory_jobs ADD COLUMN trigger_source TEXT");
    }
    if (!jobColumns.has("job_seq")) {
      db.exec("ALTER TABLE factory_jobs ADD COLUMN job_seq INTEGER NOT NULL DEFAULT 0");
    }
    if (!jobColumns.has("parent_job_id")) {
      db.exec("ALTER TABLE factory_jobs ADD COLUMN parent_job_id TEXT");
    }
    if (!jobColumns.has("on_dep_failure")) {
      db.exec("ALTER TABLE factory_jobs ADD COLUMN on_dep_failure TEXT");
    }
    if (!jobColumns.has("checkpoint_json")) {
      db.exec("ALTER TABLE factory_jobs ADD COLUMN checkpoint_json TEXT");
    }
    if (!jobColumns.has("repo_root")) {
      db.exec("ALTER TABLE factory_jobs ADD COLUMN repo_root TEXT");
    }
    if (!jobColumns.has("merge_outcome")) {
      db.exec("ALTER TABLE factory_jobs ADD COLUMN merge_outcome TEXT");
    }
    db.exec("UPDATE factory_jobs SET repo_root = cwd WHERE repo_root IS NULL OR repo_root = ''");
    const actorColumns = new Set(
      (db.prepare("PRAGMA table_info(factory_actors)").all() as Array<{ name: string }>).map((r) => r.name),
    );
    if (!actorColumns.has("factory_cursor_seq")) {
      db.exec("ALTER TABLE factory_actors ADD COLUMN factory_cursor_seq INTEGER NOT NULL DEFAULT 0");
    }
    db.exec("UPDATE factory_jobs SET job_seq = rowid WHERE job_seq = 0");
    db.exec("CREATE INDEX IF NOT EXISTS idx_factory_jobs_trigger_time ON factory_jobs(trigger_source, created_at)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_factory_jobs_repo_time ON factory_jobs(repo_root, created_at, job_seq)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_factory_jobs_cwd ON factory_jobs(cwd, created_at DESC)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_factory_jobs_seq ON factory_jobs(job_seq)");
    db.exec(`
      INSERT INTO factory_meta (key, value_int)
      VALUES ('next_job_seq', COALESCE((SELECT MAX(job_seq) FROM factory_jobs), 0))
      ON CONFLICT(key) DO UPDATE SET value_int = MAX(value_int, excluded.value_int)
    `);

    const scheduleColumns = new Set(
      (db.prepare("PRAGMA table_info(factory_schedules)").all() as Array<{ name: string }>).map((r) => r.name),
    );
    if (!scheduleColumns.has("limits_json")) {
      db.exec("ALTER TABLE factory_schedules ADD COLUMN limits_json TEXT");
    }

    const breakerColumns = new Set(
      (db.prepare("PRAGMA table_info(factory_breakers)").all() as Array<{ name: string }>).map((r) => r.name),
    );
    if (!breakerColumns.has("reset_rowid")) {
      db.exec("ALTER TABLE factory_breakers ADD COLUMN reset_rowid INTEGER");
    }
    if (!breakerColumns.has("reset_seq")) {
      db.exec("ALTER TABLE factory_breakers ADD COLUMN reset_seq INTEGER");
    }
    db.exec("UPDATE factory_breakers SET reset_seq = reset_rowid WHERE reset_seq IS NULL AND reset_rowid IS NOT NULL");
    return new DaemonFactoryStore(db);
  }

  enqueueJob(params: DaemonFactoryEnqueueParams & { triggerSource?: string }, now = Date.now()): DaemonFactoryJob {
    return this.#transaction(() => {
      const idempotencyKey = params.idempotencyKey?.trim() || undefined;
      if (idempotencyKey) {
        const existing = this.#db
          .prepare("SELECT * FROM factory_jobs WHERE idempotency_key = ?")
          .get(idempotencyKey) as JobRow | undefined;
        if (existing) return this.getJob(existing.id)!;
      }
      return this.#insertJobInTx(params, now, idempotencyKey);
    });
  }

  #insertJobInTx(
    params: DaemonFactoryEnqueueParams & { triggerSource?: string },
    now: number,
    idempotencyKey?: string,
  ): DaemonFactoryJob {
    const kind: DaemonFactoryJobKind = params.kind ?? (params.actorId ? "actor_turn" : "prompt");
    const payload = normalizePayload(params);
    if (kind === "actor_turn") {
      if (typeof payload.actorId !== "string" || !payload.actorId.trim()) {
        throw new Error("actor_turn factory job requires actorId");
      }
      if (typeof payload.message !== "string") {
        throw new Error("actor_turn factory job requires message");
      }
    } else {
      const text =
        typeof payload.task === "string"
          ? payload.task
          : typeof payload.prompt === "string"
            ? payload.prompt
            : "";
      if (!text.trim()) {
        throw new Error(`${kind} factory job requires a non-empty task or prompt`);
      }
    }

    if (params.onDependencyFailure !== undefined && !normalizeDepPolicy(params.onDependencyFailure)) {
      throw new Error(`Invalid onDependencyFailure policy: ${String(params.onDependencyFailure)}`);
    }

    const depIds = normalizeDependsOn(params.dependsOn);
    const id = `job-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    if (depIds.includes(id)) {
      throw new Error(`Factory job ${id} cannot depend on itself`);
    }

    const pool = params.pool?.trim() || (kind === "actor_turn" ? `actor:${String(payload.actorId)}` : "default");
    const priority = Math.trunc(params.priority ?? 0);
    const maxAttempts = Math.max(1, Math.min(20, Math.trunc(params.maxAttempts ?? 3)));
    const nextRunAt = typeof params.runAt === "number" && Number.isFinite(params.runAt) ? Math.trunc(params.runAt) : now;
    const cwd = path.resolve(params.cwd ?? process.cwd());
    const rawRepoRoot = path.resolve(params.repoRoot ?? cwd);
    const repoRoot = this.findEnabledRepoForCwd(rawRepoRoot)?.repoRoot ?? rawRepoRoot;
    const triggerSource =
      typeof params.triggerSource === "string" && params.triggerSource.trim()
        ? params.triggerSource.trim()
        : null;
    const parentJobId =
      typeof params.parentJobId === "string" && params.parentJobId.trim()
        ? params.parentJobId.trim()
        : null;

    const onDepFailure: DaemonFactoryDependencyFailurePolicy | null =
      depIds.length > 0 ? (params.onDependencyFailure ?? "fail") : (params.onDependencyFailure ?? null);
    const initialPlan = this.#planInitialDagStateInTx(id, depIds, onDepFailure ?? "fail", now);
    const initialStatus = initialPlan.status;
    const initialError = initialPlan.error;
    const initialFinishedAt = initialPlan.finishedAt;

    const jobSeq = this.#nextJobSeqInTx();

    this.#db
      .prepare(
        `INSERT INTO factory_jobs (
          id, pool, kind, payload_json, status, priority, attempts, max_attempts,
          next_run_at, created_at, updated_at, finished_at, error, idempotency_key,
          root_id, parent_job_id, on_dep_failure, cwd, repo_root, trigger_source, job_seq
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        pool,
        kind,
        JSON.stringify(payload),
        initialStatus,
        priority,
        maxAttempts,
        nextRunAt,
        now,
        now,
        initialFinishedAt,
        initialError,
        idempotencyKey ?? null,
        params.rootId ?? null,
        parentJobId,
        onDepFailure,
        cwd,
        repoRoot,
        triggerSource,
        jobSeq,
      );

    if (depIds.length > 0) {
      const insertDep = this.#db.prepare(
        "INSERT INTO factory_job_deps (job_id, depends_on_job_id) VALUES (?, ?)",
      );
      for (const depId of depIds) {
        insertDep.run(id, depId);
      }
    }

    return this.getJob(id)!;
  }

  #loadJobStatusesInTx(ids: readonly string[]): Map<string, DaemonFactoryJobStatus> {
    const out = new Map<string, DaemonFactoryJobStatus>();
    for (let i = 0; i < ids.length; i += 500) {
      const slice = ids.slice(i, i + 500);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(`SELECT id, status FROM factory_jobs WHERE id IN (${placeholders})`)
        .all(...slice) as unknown as Array<{ id: string; status: string }>;
      for (const row of rows) {
        out.set(row.id, row.status as DaemonFactoryJobStatus);
      }
    }
    return out;
  }

  #loadDepsForJobIds(ids: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (let i = 0; i < ids.length; i += 500) {
      const slice = ids.slice(i, i + 500);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT job_id, depends_on_job_id FROM factory_job_deps WHERE job_id IN (${placeholders}) ORDER BY rowid ASC`,
        )
        .all(...slice) as unknown as Array<{ job_id: string; depends_on_job_id: string }>;
      for (const row of rows) {
        let list = out.get(row.job_id);
        if (!list) {
          list = [];
          out.set(row.job_id, list);
        }
        list.push(row.depends_on_job_id);
      }
    }
    return out;
  }

  #assertNoDependencyCycleInTx(jobId: string, depIds: readonly string[]): void {
    const getUpstreamStmt = this.#db.prepare(
      "SELECT depends_on_job_id FROM factory_job_deps WHERE job_id = ?",
    );
    const color = new Map<string, 1 | 2>();
    const visit = (node: string): void => {
      if (node === jobId) {
        throw new Error(`Dependency cycle detected involving factory job ${jobId}`);
      }
      const state = color.get(node);
      if (state === 1) {
        throw new Error(`Dependency cycle detected involving factory job ${node}`);
      }
      if (state === 2) return;
      color.set(node, 1);
      const rows = getUpstreamStmt.all(node) as unknown as Array<{ depends_on_job_id: string }>;
      for (const row of rows) {
        visit(row.depends_on_job_id);
      }
      color.set(node, 2);
    };
    for (const depId of depIds) {
      visit(depId);
    }
  }

  getJob(id: string): DaemonFactoryJob | undefined {
    const row = this.#db.prepare("SELECT * FROM factory_jobs WHERE id = ?").get(id) as JobRow | undefined;
    if (!row) return undefined;
    const deps = (
      this.#db
        .prepare("SELECT depends_on_job_id FROM factory_job_deps WHERE job_id = ? ORDER BY rowid ASC")
        .all(id) as unknown as Array<{ depends_on_job_id: string }>
    ).map((d) => d.depends_on_job_id);
    return rowToJob(row, deps);
  }

  listJobs(filter: DaemonFactoryJobsFilter = {}): DaemonFactoryJob[] {
    const clauses: string[] = [];
    const values: Array<string | number> = [];
    if (filter.status) {
      clauses.push("status = ?");
      values.push(filter.status);
    }
    if (filter.pool) {
      clauses.push("pool = ?");
      values.push(filter.pool);
    }
    if (filter.kind) {
      clauses.push("kind = ?");
      values.push(filter.kind);
    }
    if (filter.cwd?.trim()) {
      const resolvedCwd = path.resolve(filter.cwd.trim());
      clauses.push("(cwd = ? OR repo_root = ?)");
      values.push(resolvedCwd, resolvedCwd);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 1_000));
    const offset = Math.max(0, filter.offset ?? 0);
    const rows = this.#db
      .prepare(`SELECT * FROM factory_jobs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...values, limit, offset) as unknown as JobRow[];
    const depsByJob = this.#loadDepsForJobIds(rows.map((r) => r.id));
    return rows.map((row) => rowToJob(row, depsByJob.get(row.id)));
  }

  claimNextDueJobs(limit: number, now = Date.now(), busyPools: ReadonlySet<string> = new Set()): DaemonFactoryJob[] {
    if (limit <= 0) return [];
    return this.#transaction(() => {
      const busyNonDefault = [...busyPools].filter((pool) => pool && pool !== "default");
      const busyFilterSql =
        busyNonDefault.length > 0
          ? `AND (pool = 'default' OR pool NOT IN (${busyNonDefault.map(() => "?").join(", ")}))`
          : "";
      const scanLimit = Math.max(limit * 4, 16);
      // Pick at most 1 queued job per non-default pool so head-of-line jobs in a busy pool
      // never starve ready pools, while 'default' remains unrestricted across slots.
      const candidates = this.#db
        .prepare(
          `WITH ranked AS (
             SELECT *,
               ROW_NUMBER() OVER (
                 PARTITION BY CASE WHEN pool = 'default' THEN id ELSE pool END
                 ORDER BY priority DESC, created_at ASC, id ASC
               ) AS pool_rank
             FROM factory_jobs
             WHERE status = 'Queued' AND next_run_at <= ? ${busyFilterSql}
           )
           SELECT * FROM ranked
           WHERE pool_rank = 1
           ORDER BY priority DESC, created_at ASC, id ASC
           LIMIT ?`,
        )
        .all(now, ...busyNonDefault, scanLimit) as unknown as JobRow[];

      const claimed: DaemonFactoryJob[] = [];
      const seenPools = new Set(busyPools);
      const updateStmt = this.#db.prepare(
        "UPDATE factory_jobs SET status = ?, updated_at = ? WHERE id = ? AND status = 'Queued'",
      );

      for (const row of candidates) {
        if (claimed.length >= limit) break;
        if (row.pool !== "default" && seenPools.has(row.pool)) continue;
        const phase = asVerifiedJobPhase(row.status);
        if (!phase) continue;
        const step = stepDaemonFactoryJob(
          row.max_attempts,
          { phase, attempts: row.attempts },
          { type: "Claim" },
        );
        if (step.next.phase !== "Claimed") continue;
        const changes = Number(updateStmt.run(step.next.phase, now, row.id).changes ?? 0);
        if (changes > 0) {
          if (row.pool !== "default") seenPools.add(row.pool);
          const updated = this.getJob(row.id);
          if (updated) claimed.push(updated);
        }
      }
      return claimed;
    });
  }

  markJobRunning(id: string, conversationId?: string, now = Date.now()): DaemonFactoryJob | undefined {
    const job = this.getJob(id);
    if (!job) return undefined;
    const phase = asVerifiedJobPhase(job.status);
    if (!phase) return undefined;
    const step = stepDaemonFactoryJob(
      job.maxAttempts,
      { phase, attempts: job.attempts },
      { type: "Start" },
    );
    if (step.next.phase !== "Running" || step.action !== "Dispatch") return undefined;
    this.#db
      .prepare(
        "UPDATE factory_jobs SET status = ?, started_at = COALESCE(started_at, ?), conversation_id = COALESCE(?, conversation_id), updated_at = ? WHERE id = ? AND status = 'Claimed'",
      )
      .run(step.next.phase, now, conversationId ?? null, now, id);
    return this.getJob(id);
  }

  completeJob(
    id: string,
    result: unknown,
    conversationId?: string,
    now = Date.now(),
    costUsd?: number,
  ): DaemonFactoryJob | undefined {
    return this.completeJobWithDag(id, result, conversationId, now, costUsd).job;
  }

  completeJobWithDag(
    id: string,
    result: unknown,
    conversationId?: string,
    now = Date.now(),
    costUsd?: number,
  ): { job?: DaemonFactoryJob | undefined; dag: DaemonFactoryDagResolution } {
    return this.#transaction(() => {
      const job = this.getJob(id);
      const phase = job ? asVerifiedJobPhase(job.status) : undefined;
      if (!job || !phase) return { dag: { promoted: [], cascaded: [] } };
      const step = stepDaemonFactoryJob(
        job.maxAttempts,
        { phase, attempts: job.attempts },
        { type: "Complete" },
      );
      if (step.next.phase !== "Completed" || step.action !== "RecordComplete") {
        return { dag: { promoted: [], cascaded: [] } };
      }
      const addCost = typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
      const mergeOutcome = extractMergeOutcome(result) ?? null;
      this.#db
        .prepare(
          "UPDATE factory_jobs SET status = ?, result_json = ?, merge_outcome = COALESCE(?, merge_outcome), error = NULL, conversation_id = COALESCE(?, conversation_id), cost_usd = cost_usd + ?, finished_at = ?, updated_at = ?, checkpoint_json = NULL WHERE id = ?",
        )
        .run(step.next.phase, JSON.stringify(result ?? null), mergeOutcome, conversationId ?? null, addCost, now, now, id);
      const dag = this.#resolveDagDependentsInTx(id, true, now);
      return { job: this.getJob(id), dag };
    });
  }

  setJobMergeOutcome(id: string, mergeOutcome: "merged" | "parked", now = Date.now()): boolean {
    const res = this.#db
      .prepare("UPDATE factory_jobs SET merge_outcome = ?, updated_at = ? WHERE id = ?")
      .run(mergeOutcome, now, id);
    return Number(res.changes ?? 0) > 0;
  }

  failJob(
    id: string,
    error: string,
    backoffMsFn: (attempts: number) => number,
    now = Date.now(),
    costUsd?: number,
  ): DaemonFactoryJob | undefined {
    return this.failJobWithDag(id, error, backoffMsFn, now, costUsd).job;
  }

  failJobWithDag(
    id: string,
    error: string,
    backoffMsFn: (attempts: number) => number,
    now = Date.now(),
    costUsd?: number,
  ): { job?: DaemonFactoryJob | undefined; dag: DaemonFactoryDagResolution } {
    return this.#transaction(() => {
      const job = this.getJob(id);
      const phase = job ? asVerifiedJobPhase(job.status) : undefined;
      if (!job || !phase) return { dag: { promoted: [], cascaded: [] } };
      const step = stepDaemonFactoryJob(
        job.maxAttempts,
        { phase, attempts: job.attempts },
        { type: "Fail" },
      );
      if (step.next.phase !== "RetryWait" && step.next.phase !== "DeadLetter") {
        return { dag: { promoted: [], cascaded: [] } };
      }
      const isTerminal = step.next.phase === "DeadLetter";
      const nextRunAt = isTerminal ? job.nextRunAt : now + Math.max(0, Math.trunc(backoffMsFn(step.next.attempts)));
      const addCost = typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
      this.#db
        .prepare(
          "UPDATE factory_jobs SET status = ?, attempts = ?, error = ?, next_run_at = ?, cost_usd = cost_usd + ?, finished_at = ?, updated_at = ?, checkpoint_json = NULL WHERE id = ?",
        )
        .run(step.next.phase, step.next.attempts, error, nextRunAt, addCost, isTerminal ? now : null, now, id);
      const dag = isTerminal ? this.#resolveDagDependentsInTx(id, false, now) : { promoted: [], cascaded: [] };
      return { job: this.getJob(id), dag };
    });
  }

  requeueDueRetries(now = Date.now()): DaemonFactoryJob[] {
    return this.#transaction(() => {
      const due = this.#db
        .prepare("SELECT id, status, attempts, max_attempts FROM factory_jobs WHERE status = 'RetryWait' AND next_run_at <= ?")
        .all(now) as unknown as Array<{ id: string; status: string; attempts: number; max_attempts: number }>;
      const requeued: DaemonFactoryJob[] = [];
      const updateStmt = this.#db.prepare(
        "UPDATE factory_jobs SET status = ?, updated_at = ? WHERE id = ? AND status = 'RetryWait'",
      );
      for (const row of due) {
        const phase = asVerifiedJobPhase(row.status);
        if (!phase) continue;
        const step = stepDaemonFactoryJob(
          row.max_attempts,
          { phase, attempts: row.attempts },
          { type: "RequeueDue" },
        );
        if (step.next.phase !== "Queued") continue;
        if (Number(updateStmt.run(step.next.phase, now, row.id).changes ?? 0) > 0) {
          const job = this.getJob(row.id);
          if (job) requeued.push(job);
        }
      }
      return requeued;
    });
  }

  retryJob(id: string, now = Date.now()): DaemonFactoryJob {
    return this.retryJobWithDag(id, { cascade: false }, now).job;
  }

  retryJobWithDag(
    id: string,
    options: { cascade?: boolean; originActorId?: string; hopDepth?: number } = {},
    now = Date.now(),
  ): { job: DaemonFactoryJob; retriedDescendants: DaemonFactoryJob[] } {
    return this.#transaction(() => {
      const job = this.getJob(id);
      if (!job) throw new Error(`Unknown factory job: ${id}`);
      if (job.status === "Running" || job.status === "Claimed") {
        throw new Error(`Cannot manually retry active factory job ${id} (${job.status})`);
      }
      let nextStatus: DaemonFactoryJobStatus = "Queued";
      if (job.dependsOn && job.dependsOn.length > 0) {
        const { pendingDeps, failedDepId } = this.#inspectJobDepsInTx(id);
        const policy = job.onDependencyFailure ?? "fail";
        const decision = decideDaemonFactoryDag({
          phase: "WaitingDeps",
          pendingDeps,
          event: "Evaluate",
          onFailure: policy,
          hasFailedDep: failedDepId !== undefined,
        });
        if (decision.action === "CascadeFail") {
          throw new Error(
            `Cannot retry factory job ${id}: upstream dependency ${failedDepId ?? "unknown"} failed/cancelled`,
          );
        }
        nextStatus = decision.action === "PromoteQueued" ? "Queued" : "WaitingDeps";
      }
      const callerOrigin =
        typeof options.originActorId === "string" && options.originActorId.trim()
          ? options.originActorId.trim()
          : undefined;
      const hasCallerHop = typeof options.hopDepth === "number" && Number.isFinite(options.hopDepth);
      const callerHop = hasCallerHop && options.hopDepth! > 0 ? Math.trunc(options.hopDepth!) : 0;
      const hasRetryContext = callerOrigin !== undefined || hasCallerHop;
      const stampRetryPayload = (target: DaemonFactoryJob): string | null => {
        if (!hasRetryContext) return null;
        const prevHop =
          typeof target.payload.hopDepth === "number" &&
          Number.isFinite(target.payload.hopDepth) &&
          target.payload.hopDepth > 0
            ? Math.trunc(target.payload.hopDepth)
            : 0;
        const nextHop = Math.max(prevHop, callerHop);
        const nextPayload: Record<string, unknown> = {
          ...target.payload,
          ...(callerOrigin ? { originActorId: callerOrigin } : {}),
          ...(nextHop > 0 || hasCallerHop ? { hopDepth: nextHop } : {}),
        };
        return JSON.stringify(nextPayload);
      };
      const resetStmt = this.#db.prepare(
        "UPDATE factory_jobs SET status = ?, attempts = 0, error = NULL, result_json = NULL, started_at = NULL, finished_at = NULL, next_run_at = ?, updated_at = ?, checkpoint_json = NULL, payload_json = COALESCE(?, payload_json) WHERE id = ?",
      );
      resetStmt.run(nextStatus, now, now, stampRetryPayload(job), id);
      const retriedRoot = this.getJob(id)!;
      const retriedDescendants: DaemonFactoryJob[] = [];

      if (options.cascade === true) {
        const orderedIds = this.#collectTopologicalDescendantsInTx(id);
        for (const childId of orderedIds) {
          const child = this.getJob(childId);
          if (!child) continue;
          const { pendingDeps, failedDepId } = this.#inspectJobDepsInTx(childId);
          const decision = decideDaemonFactoryCascadeRetry({
            cascade: true,
            childStatus:
              child.status === "Completed" || child.status === "DeadLetter" || child.status === "Cancelled"
                ? child.status
                : "Active",
            pendingDeps,
            hasFailedDep: failedDepId !== undefined,
            onFailure: child.onDependencyFailure ?? "fail",
          });
          if (!decision.requeue) continue;
          const childNextStatus: DaemonFactoryJobStatus =
            decision.action === "RequeueQueued" ? "Queued" : "WaitingDeps";
          resetStmt.run(childNextStatus, now, now, stampRetryPayload(child), childId);
          const updatedChild = this.getJob(childId);
          if (updatedChild) retriedDescendants.push(updatedChild);
        }
      }

      return { job: retriedRoot, retriedDescendants };
    });
  }

  #collectTopologicalDescendantsInTx(rootId: string): string[] {
    const createdAtById = new Map<string, number>();
    const edges: Array<{ from: string; to: string }> = [];
    const seen = new Set<string>([rootId]);
    const queue: string[] = [rootId];
    const childrenStmt = this.#db.prepare(
      `SELECT d.job_id, j.created_at
       FROM factory_job_deps d
       INNER JOIN factory_jobs j ON j.id = d.job_id
       WHERE d.depends_on_job_id = ?
       ORDER BY j.created_at ASC, d.job_id ASC`,
    );

    while (queue.length > 0) {
      const currentId = queue.shift()!;
      const rows = childrenStmt.all(currentId) as unknown as Array<{ job_id: string; created_at: number }>;
      for (const row of rows) {
        if (row.job_id === rootId) continue;
        if (currentId !== rootId) {
          edges.push({ from: currentId, to: row.job_id });
        }
        if (!seen.has(row.job_id)) {
          seen.add(row.job_id);
          createdAtById.set(row.job_id, row.created_at);
          queue.push(row.job_id);
        }
      }
    }

    return topologicalSortSubgraph(createdAtById, edges);
  }

  cancelJob(id: string, now = Date.now()): DaemonFactoryJob {
    return this.cancelJobWithDag(id, now).job;
  }

  cancelJobWithDag(id: string, now = Date.now()): { job: DaemonFactoryJob; dag: DaemonFactoryDagResolution } {
    return this.#transaction(() => {
      const job = this.getJob(id);
      if (!job) throw new Error(`Unknown factory job: ${id}`);
      if (job.status === "WaitingDeps") {
        const { pendingDeps } = this.#inspectJobDepsInTx(id);
        const dagDecision = decideDaemonFactoryDag({
          phase: "WaitingDeps",
          pendingDeps,
          event: "Cancel",
        });
        if (dagDecision.action !== "Cancel" || dagDecision.phase !== "Cancelled") {
          throw new Error(`Factory job ${id} cannot be cancelled from status ${job.status}`);
        }
      } else {
        const step = stepDaemonFactoryJob(
          job.maxAttempts,
          { phase: job.status, attempts: job.attempts },
          { type: "Cancel" },
        );
        if (step.action !== "Cancel" || step.next.phase !== "Cancelled") {
          throw new Error(`Factory job ${id} cannot be cancelled from status ${job.status}`);
        }
      }
      this.#db
        .prepare("UPDATE factory_jobs SET status = 'Cancelled', finished_at = ?, updated_at = ?, checkpoint_json = NULL WHERE id = ?")
        .run(now, now, id);
      const dag = this.#resolveDagDependentsInTx(id, false, now);
      return { job: this.getJob(id)!, dag };
    });
  }

  /**
   * Requeues in-flight Claimed/Running jobs back to Queued on graceful daemon shutdown
   * without advancing attempts (preserving maxAttempts: 1 jobs), cascading DAG dependents,
   * touching circuit breakers, or counting partial cost_usd; marks any checkpoint resumable.
   */
  requeueInflightForShutdown(now = Date.now()): { requeued: number } {
    return this.#transaction(() => {
      const inflight = this.#db
        .prepare("SELECT id, checkpoint_json FROM factory_jobs WHERE status IN ('Claimed', 'Running')")
        .all() as unknown as Array<{ id: string; checkpoint_json: string | null }>;
      let requeued = 0;
      const updateJobStmt = this.#db.prepare(
        "UPDATE factory_jobs SET status = 'Queued', started_at = NULL, error = NULL, next_run_at = ?, updated_at = ?, checkpoint_json = COALESCE(?, checkpoint_json) WHERE id = ? AND status IN ('Claimed', 'Running')",
      );
      for (const row of inflight) {
        const checkpoint = row.checkpoint_json ? checkpointFromJson(row.checkpoint_json)?.checkpoint : undefined;
        const nextCpJson = checkpoint
          ? JSON.stringify({ ...checkpoint, resumable: true, recoveredAt: now })
          : null;
        requeued += Number(updateJobStmt.run(now, now, nextCpJson, row.id).changes ?? 0);
      }
      return { requeued };
    });
  }

  recoverInflightJobs(now = Date.now()): { requeued: number; deadLettered: number } {
    const res = this.recoverInflightJobsWithDag(now);
    return { requeued: res.requeued, deadLettered: res.deadLettered };
  }

  recoverInflightJobsWithDag(
    now = Date.now(),
  ): { requeued: number; deadLettered: number; dag: DaemonFactoryDagResolution } {
    return this.#transaction(() => {
      const inflight = this.#db
        .prepare(
          "SELECT id, status, attempts, max_attempts, checkpoint_json FROM factory_jobs WHERE status IN ('Claimed', 'Running')",
        )
        .all() as unknown as Array<{
        id: string;
        status: string;
        attempts: number;
        max_attempts: number;
        checkpoint_json: string | null;
      }>;
      let requeued = 0;
      let deadLettered = 0;
      const deadLetteredIds: string[] = [];
      const updateStmt = this.#db.prepare(
        "UPDATE factory_jobs SET status = ?, attempts = ?, next_run_at = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ?",
      );
      for (const row of inflight) {
        const phase = asVerifiedJobPhase(row.status);
        if (!phase) continue;
        const step = stepDaemonFactoryJob(
          row.max_attempts,
          { phase, attempts: row.attempts },
          { type: "Recover" },
        );
        if (step.next.phase === "RetryWait") {
          const changes = Number(
            updateStmt.run("RetryWait", step.next.attempts, now, "Recovered after daemon restart", null, now, row.id)
              .changes ?? 0,
          );
          requeued += changes;
          const checkpoint = row.checkpoint_json ? checkpointFromJson(row.checkpoint_json)?.checkpoint : undefined;
          if (changes > 0 && checkpoint) {
            // Keep the checkpoint so the retried attempt can resume; recovery is what makes it resumable.
            this.#db
              .prepare("UPDATE factory_jobs SET checkpoint_json = ? WHERE id = ?")
              .run(JSON.stringify({ ...checkpoint, resumable: true, recoveredAt: now }), row.id);
          }
        } else if (step.next.phase === "DeadLetter") {
          const changes = Number(
            updateStmt.run(
              "DeadLetter",
              step.next.attempts,
              now,
              "Recovered after daemon restart (maxAttempts exhausted)",
              now,
              now,
              row.id,
            ).changes ?? 0,
          );
          if (changes > 0) {
            deadLettered += changes;
            deadLetteredIds.push(row.id);
            this.#db.prepare("UPDATE factory_jobs SET checkpoint_json = NULL WHERE id = ?").run(row.id);
          }
        }
      }
      const promoted: DaemonFactoryJob[] = [];
      const cascaded: DaemonFactoryJob[] = [];
      for (const deadId of deadLetteredIds) {
        const resolved = this.#resolveDagDependentsInTx(deadId, false, now);
        promoted.push(...resolved.promoted);
        cascaded.push(...resolved.cascaded);
      }
      const reconciled = this.#reconcileWaitingDepsInTx(now);
      promoted.push(...reconciled.promoted);
      cascaded.push(...reconciled.cascaded);
      return { requeued, deadLettered, dag: { promoted, cascaded } };
    });
  }

  #planInitialDagStateInTx(
    id: string,
    depIds: readonly string[],
    policy: DaemonFactoryDependencyFailurePolicy,
    now: number,
  ): { status: DaemonFactoryJobStatus; error: string | null; finishedAt: number | null } {
    if (depIds.length === 0) {
      return { status: "Queued", error: null, finishedAt: null };
    }
    const upstreamStatus = this.#loadJobStatusesInTx(depIds);
    for (const depId of depIds) {
      if (!upstreamStatus.has(depId)) {
        throw new Error(`Unknown dependency factory job: ${depId}`);
      }
    }
    this.#assertNoDependencyCycleInTx(id, depIds);

    let pendingDeps = 0;
    let failedDepId: string | undefined;
    for (const depId of depIds) {
      const st = upstreamStatus.get(depId)!;
      if (st === "DeadLetter" || st === "Cancelled") {
        failedDepId ??= depId;
      } else if (st !== "Completed") {
        pendingDeps++;
      }
    }
    const decision = decideDaemonFactoryDag({
      phase: "WaitingDeps",
      pendingDeps,
      event: "Evaluate",
      onFailure: policy,
      hasFailedDep: failedDepId !== undefined,
    });
    if (decision.action === "CascadeFail") {
      return {
        status: policy === "block" ? "Cancelled" : "DeadLetter",
        error: `Upstream dependency ${failedDepId ?? depIds[0]} failed/cancelled`,
        finishedAt: now,
      };
    }
    return {
      status: decision.action === "PromoteQueued" ? "Queued" : "WaitingDeps",
      error: null,
      finishedAt: null,
    };
  }

  reconcileWaitingDepsIfChanged(now: number): DaemonFactoryDagResolution {
    // SQLite's total_changes includes this connection's writes (even rollbacks),
    // while data_version only changes for commits by other connections.
    let stamp;
    try {
      stamp = this.#db.prepare(
        "SELECT total_changes() AS local, data_version AS external FROM pragma_data_version",
      ).get() as { local: number; external: number } | undefined;
    } catch {
      // A missing change signal must never suppress recovery.
    }
    const prior = this.#lastDagScan;
    if (stamp && prior && now >= prior.at && now - prior.at < 60_000 &&
        stamp.local === prior.local && stamp.external === prior.external) {
      return { promoted: [], cascaded: [] };
    }
    const result = this.reconcileWaitingDeps(now);
    // Remember the pre-scan stamp only after commit. A concurrent write costs one extra scan.
    this.#lastDagScan = stamp && { ...stamp, at: now };
    return result;
  }

  reconcileWaitingDeps(now = Date.now()): DaemonFactoryDagResolution {
    return this.#transaction(() => this.#reconcileWaitingDepsInTx(now));
  }

  #inspectJobDepsInTx(jobId: string): { pendingDeps: number; failedDepId?: string } {
    const rows = this.#db
      .prepare(
        `SELECT d.depends_on_job_id AS id, u.status AS status
         FROM factory_job_deps d
         LEFT JOIN factory_jobs u ON u.id = d.depends_on_job_id
         WHERE d.job_id = ?
         ORDER BY d.rowid ASC`,
      )
      .all(jobId) as unknown as Array<{ id: string; status: string | null }>;
    let pendingDeps = 0;
    let failedDepId: string | undefined;
    for (const row of rows) {
      if (row.status === null || row.status === "DeadLetter" || row.status === "Cancelled") {
        failedDepId ??= row.id;
      } else if (row.status !== "Completed") {
        pendingDeps++;
      }
    }
    return { pendingDeps, ...(failedDepId !== undefined ? { failedDepId } : {}) };
  }

  #resolveDagDependentsInTx(
    rootUpstreamId: string,
    rootSucceeded: boolean,
    now: number,
  ): DaemonFactoryDagResolution {
    const promoted: DaemonFactoryJob[] = [];
    const cascaded: DaemonFactoryJob[] = [];
    const visited = new Set<string>([rootUpstreamId]);
    const queue: Array<{ upstreamId: string; succeeded: boolean }> = [
      { upstreamId: rootUpstreamId, succeeded: rootSucceeded },
    ];
    const findDependentsStmt = this.#db.prepare(
      `SELECT j.id, j.on_dep_failure
       FROM factory_jobs j
       INNER JOIN factory_job_deps d ON d.job_id = j.id
       WHERE d.depends_on_job_id = ? AND j.status = 'WaitingDeps'
       ORDER BY j.created_at ASC, j.id ASC`,
    );
    const promoteStmt = this.#db.prepare(
      "UPDATE factory_jobs SET status = 'Queued', updated_at = ? WHERE id = ? AND status = 'WaitingDeps'",
    );
    const cascadeStmt = this.#db.prepare(
      "UPDATE factory_jobs SET status = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'WaitingDeps'",
    );

    while (queue.length > 0) {
      const current = queue.shift()!;
      const dependents = findDependentsStmt.all(current.upstreamId) as unknown as Array<{
        id: string;
        on_dep_failure: string | null;
      }>;
      for (const dep of dependents) {
        const { pendingDeps: remainingPending, failedDepId } = this.#inspectJobDepsInTx(dep.id);
        const onFailure = normalizeDepPolicy(dep.on_dep_failure) ?? "fail";
        const decision = decideDaemonFactoryDag({
          phase: "WaitingDeps",
          pendingDeps: remainingPending + 1,
          event: current.succeeded ? "DependencyCompleted" : "DependencyFailed",
          onFailure,
          hasFailedDep: failedDepId !== undefined,
        });
        if (decision.action === "PromoteQueued") {
          const changes = Number(promoteStmt.run(now, dep.id).changes ?? 0);
          if (changes > 0) {
            const updated = this.getJob(dep.id);
            if (updated) promoted.push(updated);
          }
        } else if (decision.action === "CascadeFail") {
          const nextStatus: DaemonFactoryJobStatus = onFailure === "block" ? "Cancelled" : "DeadLetter";
          const errMsg = `Upstream dependency ${failedDepId ?? current.upstreamId} failed/cancelled`;
          const changes = Number(cascadeStmt.run(nextStatus, errMsg, now, now, dep.id).changes ?? 0);
          if (changes > 0) {
            const updated = this.getJob(dep.id);
            if (updated) cascaded.push(updated);
            if (!visited.has(dep.id)) {
              visited.add(dep.id);
              queue.push({ upstreamId: dep.id, succeeded: false });
            }
          }
        }
      }
    }

    return { promoted, cascaded };
  }

  #reconcileWaitingDepsInTx(now: number): DaemonFactoryDagResolution {
    const promoted: DaemonFactoryJob[] = [];
    const cascaded: DaemonFactoryJob[] = [];
    const visited = new Set<string>();
    const listWaitingStmt = this.#db.prepare(
      "SELECT id, on_dep_failure FROM factory_jobs WHERE status = 'WaitingDeps' ORDER BY created_at ASC, id ASC",
    );
    const promoteStmt = this.#db.prepare(
      "UPDATE factory_jobs SET status = 'Queued', updated_at = ? WHERE id = ? AND status = 'WaitingDeps'",
    );
    const cascadeStmt = this.#db.prepare(
      "UPDATE factory_jobs SET status = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'WaitingDeps'",
    );

    for (;;) {
      const waiting = listWaitingStmt.all() as unknown as Array<{
        id: string;
        on_dep_failure: string | null;
      }>;
      if (waiting.length === 0) break;
      let progressed = false;
      for (const row of waiting) {
        if (visited.has(row.id)) continue;
        const { pendingDeps, failedDepId } = this.#inspectJobDepsInTx(row.id);
        const onFailure = normalizeDepPolicy(row.on_dep_failure) ?? "fail";
        const decision = decideDaemonFactoryDag({
          phase: "WaitingDeps",
          pendingDeps,
          event: "Evaluate",
          onFailure,
          hasFailedDep: failedDepId !== undefined,
        });
        if (decision.action === "PromoteQueued") {
          visited.add(row.id);
          const changes = Number(promoteStmt.run(now, row.id).changes ?? 0);
          if (changes > 0) {
            progressed = true;
            const updated = this.getJob(row.id);
            if (updated) promoted.push(updated);
          }
        } else if (decision.action === "CascadeFail") {
          visited.add(row.id);
          const nextStatus: DaemonFactoryJobStatus = onFailure === "block" ? "Cancelled" : "DeadLetter";
          const errMsg = `Upstream dependency ${failedDepId ?? "unknown"} failed/cancelled`;
          const changes = Number(cascadeStmt.run(nextStatus, errMsg, now, now, row.id).changes ?? 0);
          if (changes > 0) {
            progressed = true;
            const updated = this.getJob(row.id);
            if (updated) cascaded.push(updated);
          }
        }
      }
      if (!progressed) break;
    }

    return { promoted, cascaded };
  }

  upsertSchedule(params: DaemonFactoryScheduleUpsertParams, now = Date.now()): DaemonFactorySchedule {
    const id = params.id?.trim() || `sched-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const existing = this.getSchedule(id);
    const enabled = params.enabled ?? existing?.enabled ?? true;
    const priority = Math.trunc(params.priority ?? existing?.priority ?? 0);
    const maxAttempts = Math.max(1, Math.min(20, Math.trunc(params.maxAttempts ?? existing?.maxAttempts ?? 3)));
    const jobKind: DaemonFactoryJobKind = params.jobKind ?? existing?.jobKind ?? "prompt";
    const pool = params.pool?.trim() || existing?.pool || "default";
    const cwd = path.resolve(params.cwd ?? existing?.cwd ?? process.cwd());
    const limits = params.limits !== undefined ? sanitizeBreakerLimits(params.limits) : existing?.limits;

    let nextRunAt: number | null = null;
    if (params.kind === "cron") {
      if (!params.cronExpr?.trim()) throw new Error("cron schedule requires cronExpr");
      validateCron(params.cronExpr);
      nextRunAt = enabled ? nextCronAt(params.cronExpr, now) : null;
    } else if (params.kind === "interval") {
      if (typeof params.intervalMs !== "number" || !Number.isFinite(params.intervalMs) || params.intervalMs < 50) {
        throw new Error("interval schedule requires intervalMs >= 50");
      }
      nextRunAt = enabled ? now + Math.trunc(params.intervalMs) : null;
    } else if (params.kind === "once") {
      if (typeof params.runAt !== "number" || !Number.isFinite(params.runAt)) {
        throw new Error("once schedule requires numeric runAt");
      }
      nextRunAt = enabled ? Math.trunc(params.runAt) : null;
    } else {
      throw new Error(`Invalid schedule kind: ${String(params.kind)}`);
    }

    this.#db
      .prepare(
        `INSERT INTO factory_schedules (
          id, name, kind, cron_expr, interval_ms, run_at, job_kind, payload_json,
          pool, priority, max_attempts, enabled, limits_json, next_run_at, last_run_at, created_at, updated_at, cwd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          kind = excluded.kind,
          cron_expr = excluded.cron_expr,
          interval_ms = excluded.interval_ms,
          run_at = excluded.run_at,
          job_kind = excluded.job_kind,
          payload_json = excluded.payload_json,
          pool = excluded.pool,
          priority = excluded.priority,
          max_attempts = excluded.max_attempts,
          enabled = excluded.enabled,
          limits_json = excluded.limits_json,
          next_run_at = excluded.next_run_at,
          updated_at = excluded.updated_at,
          cwd = excluded.cwd`,
      )
      .run(
        id,
        params.name,
        params.kind,
        params.cronExpr ?? null,
        params.intervalMs !== undefined ? Math.trunc(params.intervalMs) : null,
        params.runAt !== undefined ? Math.trunc(params.runAt) : null,
        jobKind,
        JSON.stringify(params.payload ?? {}),
        pool,
        priority,
        maxAttempts,
        enabled ? 1 : 0,
        limits ? JSON.stringify(limits) : null,
        nextRunAt,
        existing?.lastRunAt ?? null,
        existing?.createdAt ?? now,
        now,
        cwd,
      );

    return this.getSchedule(id)!;
  }

  getSchedule(id: string): DaemonFactorySchedule | undefined {
    const row = this.#db.prepare("SELECT * FROM factory_schedules WHERE id = ?").get(id) as ScheduleRow | undefined;
    return row ? rowToSchedule(row) : undefined;
  }

  listSchedules(): DaemonFactorySchedule[] {
    const rows = this.#db
      .prepare("SELECT * FROM factory_schedules ORDER BY created_at DESC, id DESC")
      .all() as unknown as ScheduleRow[];
    return rows.map(rowToSchedule);
  }

  deleteSchedule(id: string): boolean {
    const res = this.#db.prepare("DELETE FROM factory_schedules WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  dueScheduleOccurrences(now: number): ScheduleOccurrence[] {
    return this.#db.prepare(
      "SELECT id, next_run_at AS dueAt FROM factory_schedules WHERE enabled = 1 AND next_run_at <= ?",
    ).all(now) as unknown as ScheduleOccurrence[];
  }

  #advanceScheduleInTx(schedule: DaemonFactorySchedule, dueAt: number, now: number): void {
    let nextRunAt: number | null = null;
    if (schedule.kind === "cron" && schedule.cronExpr) {
      nextRunAt = nextCronAt(schedule.cronExpr, Math.max(now, dueAt));
    } else if (schedule.kind === "interval" && schedule.intervalMs) {
      nextRunAt = now + schedule.intervalMs;
    }
    this.#db.prepare(
      "UPDATE factory_schedules SET next_run_at = ?, last_run_at = ?, enabled = ?, updated_at = ? WHERE id = ?",
    ).run(nextRunAt, dueAt, schedule.kind === "once" ? 0 : 1, now, schedule.id);
  }

  /** Standalone claims for external schedulers. Factory jobs use enqueueDueSchedule instead. */
  claimDueSchedules(now = Date.now()): Array<{ schedule: DaemonFactorySchedule; dueAt: number }> {
    return this.#transaction(() => this.dueScheduleOccurrences(now).map(({ id, dueAt }) => {
      this.#advanceScheduleInTx(this.getSchedule(id)!, dueAt, now);
      return { schedule: this.getSchedule(id)!, dueAt };
    }));
  }

  enqueueDueSchedule(
    { id, dueAt }: ScheduleOccurrence,
    now: number,
    resolve: (schedule: DaemonFactorySchedule) => Omit<TriggerPolicies, "scopeKey"> & { repoRoot: string },
  ): TriggerResult | undefined {
    return this.#transaction(() => {
      const schedule = this.getSchedule(id);
      if (!schedule?.enabled || schedule.nextRunAt !== dueAt || dueAt > now) return undefined;
      const { repoRoot, ...policies } = resolve(schedule);
      const scopeKey = `schedule:${id}`;
      const result = this.#enqueueTriggeredJobInTx({
        kind: schedule.jobKind, payload: schedule.payload, pool: schedule.pool, priority: schedule.priority,
        maxAttempts: schedule.maxAttempts, cwd: schedule.cwd, repoRoot,
        idempotencyKey: `sched:${id}:${dueAt}`, triggerSource: scopeKey,
      }, { ...policies, scopeKey }, now);
      this.#advanceScheduleInTx(schedule, dueAt, now);
      return result;
    });
  }

  upsertActor(params: DaemonFactoryActorUpsertParams, now = Date.now()): DaemonFactoryActor {
    const limits = sanitizeBreakerLimits(params.definition.limits);
    const definition: DaemonFactoryActorDefinition = limits
      ? { ...params.definition, limits }
      : params.definition;
    const cwd = path.resolve(params.cwd);
    const requestedId = params.id?.trim() || undefined;
    const existingById = requestedId ? this.getActorById(requestedId) : undefined;
    const existingByCwdName = this.getActorByName(params.name, cwd);
    if (requestedId && existingByCwdName && existingByCwdName.id !== requestedId) {
      throw new Error(
        `Factory actor "${params.name}" in ${cwd} already exists with id "${existingByCwdName.id}" (cannot upsert as "${requestedId}")`,
      );
    }
    if (existingById && existingById.cwd !== cwd) {
      throw new Error(
        `Factory actor id "${existingById.id}" already belongs to ${existingById.cwd} (cannot move to ${cwd})`,
      );
    }
    const existing = existingById ?? existingByCwdName;
    const id = existing?.id ?? requestedId ?? `actor-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const enabled = params.enabled ?? existing?.enabled ?? true;
    const meshRoot = params.meshRoot !== undefined ? path.resolve(params.meshRoot) : existing?.meshRoot;

    this.#db
      .prepare(
        `INSERT INTO factory_actors (
          id, name, cwd, mesh_root, definition_json, status, enabled,
          last_run_at, last_error, created_at, updated_at, cursor_offset, cursor_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          cwd = excluded.cwd,
          mesh_root = excluded.mesh_root,
          definition_json = excluded.definition_json,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        params.name,
        cwd,
        meshRoot ?? null,
        JSON.stringify(definition),
        existing?.status ?? "idle",
        enabled ? 1 : 0,
        existing?.lastRunAt ?? null,
        existing?.lastError ?? null,
        existing?.createdAt ?? now,
        now,
        existing?.cursorOffset ?? 0,
        existing?.cursorSeq ?? null,
      );

    return this.getActorById(id)!;
  }

  getActorById(id: string): DaemonFactoryActor | undefined {
    const byId = this.#db.prepare("SELECT * FROM factory_actors WHERE id = ?").get(id) as ActorRow | undefined;
    return byId ? rowToActor(byId) : undefined;
  }

  getActorByName(name: string, cwd?: string): DaemonFactoryActor | undefined {
    if (cwd) {
      const byCwdName = this.#db
        .prepare("SELECT * FROM factory_actors WHERE cwd = ? AND name = ?")
        .get(path.resolve(cwd), name) as ActorRow | undefined;
      return byCwdName ? rowToActor(byCwdName) : undefined;
    }
    const byName = this.#db
      .prepare("SELECT * FROM factory_actors WHERE name = ? ORDER BY updated_at DESC LIMIT 1")
      .get(name) as ActorRow | undefined;
    return byName ? rowToActor(byName) : undefined;
  }

  getActor(idOrName: string, cwd?: string): DaemonFactoryActor | undefined {
    if (cwd) {
      const resolvedCwd = path.resolve(cwd);
      const byId = this.getActorById(idOrName);
      if (byId && byId.cwd === resolvedCwd) return byId;
      return this.getActorByName(idOrName, resolvedCwd);
    }
    const byId = this.getActorById(idOrName);
    if (byId) return byId;
    return this.getActorByName(idOrName);
  }

  listActors(cwd?: string): DaemonFactoryActor[] {
    const rows = cwd
      ? (this.#db
          .prepare("SELECT * FROM factory_actors WHERE cwd = ? ORDER BY updated_at DESC, name ASC")
          .all(path.resolve(cwd)) as unknown as ActorRow[])
      : (this.#db
          .prepare("SELECT * FROM factory_actors ORDER BY updated_at DESC, name ASC")
          .all() as unknown as ActorRow[]);
    return rows.map(rowToActor);
  }

  updateActorStatus(
    id: string,
    status: DaemonFactoryActor["status"],
    lastError?: string | null,
    lastRunAt?: number,
    now = Date.now(),
  ): void {
    this.#db
      .prepare(
        "UPDATE factory_actors SET status = ?, last_error = ?, last_run_at = COALESCE(?, last_run_at), updated_at = ? WHERE id = ?",
      )
      .run(status, lastError ?? null, lastRunAt ?? null, now, id);
  }

  updateActorCursor(id: string, offset: number, seq?: number, now = Date.now()): void {
    this.#db
      .prepare("UPDATE factory_actors SET cursor_offset = ?, cursor_seq = ?, updated_at = ? WHERE id = ?")
      .run(offset, seq ?? null, now, id);
  }

  /** Monotonic: a lower or equal seq never moves the cursor back. */
  updateActorFactoryCursor(actorId: string, seq: number): void {
    if (!Number.isFinite(seq)) return;
    this.#db
      .prepare("UPDATE factory_actors SET factory_cursor_seq = MAX(factory_cursor_seq, ?) WHERE id = ?")
      .run(Math.trunc(seq), actorId);
  }

  setActorEnabled(actorId: string, enabled: boolean, now = Date.now()): DaemonFactoryActor | undefined {
    const res = this.#db
      .prepare("UPDATE factory_actors SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, now, actorId);
    return Number(res.changes ?? 0) > 0 ? this.getActorById(actorId) : undefined;
  }

  /** Writes or clears the crash-resume checkpoint; only while the job is Claimed or Running. */
  updateJobCheckpoint(jobId: string, checkpoint: DaemonFactoryJobCheckpoint | null): boolean {
    const res = this.#db
      .prepare("UPDATE factory_jobs SET checkpoint_json = ? WHERE id = ? AND status IN ('Claimed', 'Running')")
      .run(checkpoint ? JSON.stringify(checkpoint) : null, jobId);
    return Number(res.changes ?? 0) > 0;
  }

  appendFactoryEvent(
    input: FactoryEventInput,
    now = Date.now(),
    maxStored = MAX_STORED_FACTORY_EVENTS,
  ): DaemonFactoryEvent {
    return this.#transaction(() => {
      const id = `fevt-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const hopDepth = Math.max(0, Math.trunc(input.hopDepth ?? 0));
      let payloadJson: string;
      try {
        payloadJson = JSON.stringify(input.payload ?? {}) ?? "{}";
      } catch {
        payloadJson = JSON.stringify({ error: "unserializable payload" });
      }
      const res = this.#db
        .prepare(
          `INSERT INTO factory_events (
            id, topic, source, scope_key, job_id, conversation_id, cwd, origin_actor_id, hop_depth, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.topic,
          input.source,
          input.scopeKey ?? null,
          input.jobId ?? null,
          input.conversationId ?? null,
          input.cwd ?? null,
          input.originActorId ?? null,
          hopDepth,
          payloadJson,
          now,
        );
      const seq = Number(res.lastInsertRowid);
      // seq is gap-free in practice, so this primary-key range delete is a no-op until the cap is exceeded.
      this.#db.prepare("DELETE FROM factory_events WHERE seq <= ?").run(seq - Math.max(1, Math.trunc(maxStored)));
      return rowToEvent(this.#db.prepare("SELECT * FROM factory_events WHERE seq = ?").get(seq) as unknown as EventRow);
    });
  }

  listFactoryEvents(filter: DaemonFactoryEventsFilter = {}): DaemonFactoryEvent[] {
    const clauses = ["seq > ?"];
    const values: Array<string | number> = [Math.max(0, Math.trunc(filter.afterSeq ?? 0))];
    const pattern = filter.topic?.trim();
    if (pattern && pattern !== "*") {
      if (pattern.endsWith("*")) {
        const prefix = pattern.slice(0, -1);
        clauses.push("substr(topic, 1, ?) = ?");
        values.push(prefix.length, prefix);
      } else {
        clauses.push("topic = ?");
        values.push(pattern);
      }
    }
    const limit = Math.max(1, Math.min(Math.trunc(Number.isFinite(filter.limit) ? filter.limit! : 100), 1_000));
    const rows = this.#db
      .prepare(`SELECT * FROM factory_events WHERE ${clauses.join(" AND ")} ORDER BY seq ASC LIMIT ?`)
      .all(...values, limit) as unknown as EventRow[];
    return rows.map(rowToEvent).filter((event) => !pattern || matchFactoryTopic(pattern, event.topic));
  }

  deleteActor(idOrName: string, cwd?: string): DaemonFactoryActor | undefined {
    const existing = this.getActor(idOrName, cwd);
    if (!existing) return undefined;
    this.#db.prepare("DELETE FROM factory_actors WHERE id = ?").run(existing.id);
    return existing;
  }

  countFactoryPins(): number {
    const jobRow = this.#db
      .prepare("SELECT COUNT(*) as cnt FROM factory_jobs WHERE status IN ('WaitingDeps', 'Queued', 'Claimed', 'Running', 'RetryWait')")
      .get() as { cnt: number } | undefined;
    const schedRow = this.#db
      .prepare("SELECT COUNT(*) as cnt FROM factory_schedules WHERE enabled = 1")
      .get() as { cnt: number } | undefined;
    const actorRow = this.#db
      .prepare("SELECT COUNT(*) as cnt FROM factory_actors WHERE enabled = 1")
      .get() as { cnt: number } | undefined;
    return Number(jobRow?.cnt ?? 0) + Number(schedRow?.cnt ?? 0) + Number(actorRow?.cnt ?? 0);
  }

  sumRollingSpendUsd(scopeKey: string, windowMs: number, now = Date.now()): number {
    const safeWindow = Number.isFinite(windowMs) && windowMs > 0 ? Math.trunc(windowMs) : 0;
    if (safeWindow === 0) return 0;
    const cutoff = now - safeWindow;
    const resetSeq = this.#getResetSeq(scopeKey);
    const row =
      scopeKey === "global"
        ? (this.#db
            .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM factory_jobs WHERE created_at >= ? AND job_seq > ?")
            .get(cutoff, resetSeq) as { total: number } | undefined)
        : scopeKey.startsWith("repo:")
          ? (this.#db
              .prepare(
                "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM factory_jobs WHERE repo_root = ? AND created_at >= ? AND job_seq > ?",
              )
              .get(path.resolve(scopeKey.slice("repo:".length)), cutoff, resetSeq) as { total: number } | undefined)
          : (this.#db
              .prepare(
                "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM factory_jobs WHERE trigger_source = ? AND created_at >= ? AND job_seq > ?",
              )
              .get(scopeKey, cutoff, resetSeq) as { total: number } | undefined);
    return Number(row?.total ?? 0);
  }

  countRollingTriggers(scopeKey: string, windowMs: number, now = Date.now()): number {
    const safeWindow = Number.isFinite(windowMs) && windowMs > 0 ? Math.trunc(windowMs) : 0;
    if (safeWindow === 0) return 0;
    const cutoff = now - safeWindow;
    const resetSeq = this.#getResetSeq(scopeKey);
    const row =
      scopeKey === "global"
        ? (this.#db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM factory_jobs WHERE trigger_source IS NOT NULL AND created_at >= ? AND job_seq > ?",
            )
            .get(cutoff, resetSeq) as { cnt: number } | undefined)
        : scopeKey.startsWith("repo:")
          ? (this.#db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM factory_jobs WHERE repo_root = ? AND trigger_source IS NOT NULL AND created_at >= ? AND job_seq > ?",
              )
              .get(path.resolve(scopeKey.slice("repo:".length)), cutoff, resetSeq) as { cnt: number } | undefined)
          : (this.#db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM factory_jobs WHERE trigger_source = ? AND created_at >= ? AND job_seq > ?",
              )
              .get(scopeKey, cutoff, resetSeq) as { cnt: number } | undefined);
    return Number(row?.cnt ?? 0);
  }

  #planTriggerBreaker(
    scopeKey: string,
    policy: ResolvedFactoryBreakerPolicy,
    now: number,
  ): {
    action: "Allow" | "DenyOpen" | "AllowHalfOpenProbe" | "TripSpendLimit" | "TripFailureLimit" | "TripRateLimit";
    reason?: string;
    windowSpendUsd: number;
    windowTriggers: number;
    step: VerifiedBreakerOutcome;
  } {
    const row = this.#ensureBreakerRow(scopeKey, now);
    const windowSpendUsd = this.sumRollingSpendUsd(scopeKey, policy.spendWindowMs, now);
    const windowTriggers = this.countRollingTriggers(scopeKey, policy.triggerWindowMs, now);
    const windowSpendExceeded =
      policy.maxWindowSpendUsd > 0 && !budgetAdmits(windowSpendUsd, policy.maxWindowSpendUsd);
    const isOpen = row.state === "open" || row.state === "half_open";
    const cooldownElapsed = isOpen ? (row.open_until === null ? true : now >= row.open_until) : false;

    const decision = decideDaemonCircuitBreaker({
      isOpen,
      cooldownElapsed,
      consecutiveFailures: Math.max(0, Math.trunc(row.consecutive_failures)),
      maxConsecutiveFailures: Math.max(0, Math.trunc(policy.maxConsecutiveFailures)),
      windowSpendExceeded,
      windowTriggers: Math.max(0, Math.trunc(windowTriggers)),
      maxTriggersPerWindow: Math.max(0, Math.trunc(policy.maxTriggersPerWindow)),
    });
    // The verified statechart decides the next breaker phase for this admission.
    const step = stepDaemonCircuitBreaker(
      Math.max(0, Math.trunc(policy.maxConsecutiveFailures)),
      { phase: breakerPhaseOf(row.state), consecutiveFailures: Math.max(0, Math.trunc(row.consecutive_failures)) },
      {
        type: "Trigger",
        cooldownElapsed,
        windowSpendExceeded,
        rateLimitReached: policy.maxTriggersPerWindow > 0 && windowTriggers >= policy.maxTriggersPerWindow,
      },
    );

    if (decision.action === "TripSpendLimit") {
      return {
        action: decision.action,
        reason: `Rolling spend $${windowSpendUsd.toFixed(4)} reached limit $${policy.maxWindowSpendUsd.toFixed(4)}`,
        windowSpendUsd,
        windowTriggers,
        step,
      };
    }
    if (decision.action === "TripFailureLimit") {
      return {
        action: decision.action,
        reason: `Consecutive failures ${row.consecutive_failures} reached limit ${policy.maxConsecutiveFailures}`,
        windowSpendUsd,
        windowTriggers,
        step,
      };
    }
    if (decision.action === "TripRateLimit") {
      return {
        action: decision.action,
        reason: `Trigger count ${windowTriggers} reached rate limit ${policy.maxTriggersPerWindow}`,
        windowSpendUsd,
        windowTriggers,
        step,
      };
    }
    if (decision.action === "DenyOpen") {
      return {
        action: decision.action,
        reason: row.tripped_reason ?? "Circuit breaker is open",
        windowSpendUsd,
        windowTriggers,
        step,
      };
    }
    return {
      action: decision.action,
      windowSpendUsd,
      windowTriggers,
      step,
    };
  }

  #applyBreakerTrip(
    scopeKey: string,
    action: string,
    reason: string,
    cooldownMs: number,
    now: number,
    step: VerifiedBreakerOutcome,
  ): BreakerTrippedEvent {
    const openUntil = now + Math.max(1, Math.trunc(cooldownMs));
    this.#db
      .prepare(
        `UPDATE factory_breakers
         SET state = ?,
             opened_at = ?,
             open_until = ?,
             trip_count = trip_count + 1,
             tripped_reason = ?,
             updated_at = ?
         WHERE scope_key = ?`,
      )
      .run(breakerStateOf(step.next.phase), now, openUntil, reason, now, scopeKey);
    return { scopeKey, reason, action, openUntil };
  }

  #applyHalfOpenProbe(scopeKey: string, cooldownMs: number, now: number, step: VerifiedBreakerOutcome): void {
    const openUntil = now + Math.max(1, Math.trunc(cooldownMs));
    this.#db
      .prepare(
        `UPDATE factory_breakers
         SET state = ?,
             open_until = ?,
             updated_at = ?
         WHERE scope_key = ?`,
      )
      .run(breakerStateOf(step.next.phase), openUntil, now, scopeKey);
  }

  enqueueTriggeredJob(
    params: DaemonFactoryEnqueueParams & { triggerSource: string },
    opts: TriggerPolicies,
    now = Date.now(),
  ): TriggerResult {
    return this.#transaction(() => this.#enqueueTriggeredJobInTx(params, opts, now));
  }

  #enqueueTriggeredJobInTx(
    params: DaemonFactoryEnqueueParams & { triggerSource: string },
    opts: TriggerPolicies,
    now: number,
  ): TriggerResult {
    const idempotencyKey = params.idempotencyKey?.trim() || undefined;
    if (idempotencyKey) {
      const existing = this.#db
        .prepare("SELECT * FROM factory_jobs WHERE idempotency_key = ?")
        .get(idempotencyKey) as JobRow | undefined;
      if (existing) {
        return {
          enqueued: false,
          deduplicated: true,
          job: rowToJob(existing),
          tripped: [],
        };
      }
    }

    const scopesToCheck: Array<{ scopeKey: string; policy: ResolvedFactoryBreakerPolicy }> = [
      { scopeKey: "global", policy: opts.globalPolicy },
    ];
    if (opts.repoScopeKey && opts.repoScopeKey !== "global") {
      scopesToCheck.push({ scopeKey: opts.repoScopeKey, policy: opts.repoPolicy ?? opts.globalPolicy });
    }
    if (opts.scopeKey !== "global" && opts.scopeKey !== opts.repoScopeKey) {
      scopesToCheck.push({ scopeKey: opts.scopeKey, policy: opts.scopePolicy });
    }

    const halfOpenProbes: Array<{
      scopeKey: string;
      cooldownMs: number;
      step: VerifiedBreakerOutcome;
    }> = [];

    for (const entry of scopesToCheck) {
      const plan = this.#planTriggerBreaker(entry.scopeKey, entry.policy, now);
      if (
        plan.action === "TripSpendLimit" ||
        plan.action === "TripFailureLimit" ||
        plan.action === "TripRateLimit"
      ) {
        const event = this.#applyBreakerTrip(
          entry.scopeKey,
          plan.action,
          plan.reason ?? "Circuit breaker tripped",
          entry.policy.cooldownMs,
          now,
          plan.step,
        );
        return { enqueued: false, tripped: [event] };
      }
      if (plan.action === "DenyOpen") {
        return { enqueued: false, tripped: [] };
      }
      if (plan.action === "AllowHalfOpenProbe") {
        halfOpenProbes.push({
          scopeKey: entry.scopeKey,
          cooldownMs: entry.policy.cooldownMs,
          step: plan.step,
        });
      }
    }

    const job = this.#insertJobInTx(params, now, idempotencyKey);
    for (const probe of halfOpenProbes) {
      this.#applyHalfOpenProbe(probe.scopeKey, probe.cooldownMs, now, probe.step);
    }
    return { enqueued: true, job, tripped: [] };
  }

  isBreakerOpen(scopeKey: string, now = Date.now()): boolean {
    const row = this.#getBreakerRow(scopeKey);
    if (!row || row.state !== "open") return false;
    return row.open_until === null || now < row.open_until;
  }

  recordTriggerOutcome(
    scopeKey: string,
    outcome: "completed" | "failed",
    policy: ResolvedFactoryBreakerPolicy,
    now = Date.now(),
  ): { breaker: DaemonFactoryBreakerState; tripped?: BreakerTrippedEvent; recovered?: BreakerRecoveredEvent } {
    return this.#transaction(() => {
      const row = this.#ensureBreakerRow(scopeKey, now);
      const windowSpendUsd = this.sumRollingSpendUsd(scopeKey, policy.spendWindowMs, now);
      const windowTriggers = this.countRollingTriggers(scopeKey, policy.triggerWindowMs, now);
      const windowSpendExceeded =
        policy.maxWindowSpendUsd > 0 && !budgetAdmits(windowSpendUsd, policy.maxWindowSpendUsd);
      const step = stepDaemonCircuitBreaker(
        Math.max(0, Math.trunc(policy.maxConsecutiveFailures)),
        { phase: breakerPhaseOf(row.state), consecutiveFailures: Math.max(0, Math.trunc(row.consecutive_failures)) },
        { type: outcome === "completed" ? "Success" : "Failure", windowSpendExceeded },
      );
      const nextState = breakerStateOf(step.next.phase);
      const nextFailures = step.next.consecutiveFailures;

      let tripReason: string | undefined;
      if (step.action === "TripSpendLimit") {
        tripReason = `Rolling spend $${windowSpendUsd.toFixed(4)} reached limit $${policy.maxWindowSpendUsd.toFixed(4)}`;
      } else if (step.action === "TripFailureLimit") {
        tripReason =
          row.state === "half_open"
            ? "Half-open probe failed"
            : `Consecutive failures ${nextFailures} reached limit ${policy.maxConsecutiveFailures}`;
      }

      if (tripReason !== undefined) {
        const openUntil = now + Math.max(1, Math.trunc(policy.cooldownMs));
        this.#db
          .prepare(
            `UPDATE factory_breakers
             SET state = ?,
                 consecutive_failures = ?,
                 tripped_reason = ?,
                 opened_at = ?,
                 open_until = ?,
                 trip_count = trip_count + 1,
                 ${outcome === "completed" ? "last_success_at" : "last_failure_at"} = ?,
                 updated_at = ?
             WHERE scope_key = ?`,
          )
          .run(nextState, nextFailures, tripReason, now, openUntil, now, now, scopeKey);
        const updated = this.#getBreakerRow(scopeKey)!;
        return {
          breaker: rowToBreaker(updated, windowSpendUsd, windowTriggers),
          tripped: { scopeKey, reason: tripReason, action: step.action, openUntil },
        };
      }

      if (outcome === "completed") {
        this.#db
          .prepare(
            `UPDATE factory_breakers
             SET state = ?,
                 consecutive_failures = ?,
                 tripped_reason = NULL,
                 opened_at = NULL,
                 open_until = NULL,
                 last_success_at = ?,
                 updated_at = ?
             WHERE scope_key = ?`,
          )
          .run(nextState, nextFailures, now, now, scopeKey);
        const updated = this.#getBreakerRow(scopeKey)!;
        const wasOpen = row.state === "open" || row.state === "half_open";
        return {
          breaker: rowToBreaker(updated, windowSpendUsd, windowTriggers),
          ...(wasOpen && nextState === "closed"
            ? { recovered: { scopeKey, previousState: row.state as "open" | "half_open" } }
            : {}),
        };
      }

      this.#db
        .prepare(
          `UPDATE factory_breakers
           SET consecutive_failures = ?,
               last_failure_at = ?,
               updated_at = ?
           WHERE scope_key = ?`,
        )
        .run(nextFailures, now, now, scopeKey);
      const updated = this.#getBreakerRow(scopeKey)!;
      return { breaker: rowToBreaker(updated, windowSpendUsd, windowTriggers) };
    });
  }

  checkSpendBreaker(
    scopeKey: string,
    policy: ResolvedFactoryBreakerPolicy,
    now = Date.now(),
  ): { breaker: DaemonFactoryBreakerState; tripped?: BreakerTrippedEvent } {
    return this.#transaction(() => {
      const row = this.#ensureBreakerRow(scopeKey, now);
      const windowSpendUsd = this.sumRollingSpendUsd(scopeKey, policy.spendWindowMs, now);
      const windowTriggers = this.countRollingTriggers(scopeKey, policy.triggerWindowMs, now);
      const windowSpendExceeded =
        policy.maxWindowSpendUsd > 0 && !budgetAdmits(windowSpendUsd, policy.maxWindowSpendUsd);
      if (windowSpendExceeded && row.state !== "open") {
        const reason = `Rolling spend $${windowSpendUsd.toFixed(4)} reached limit $${policy.maxWindowSpendUsd.toFixed(4)}`;
        const openUntil = now + Math.max(1, Math.trunc(policy.cooldownMs));
        this.#db
          .prepare(
            `UPDATE factory_breakers
             SET state = 'open',
                 tripped_reason = ?,
                 opened_at = ?,
                 open_until = ?,
                 trip_count = trip_count + 1,
                 updated_at = ?
             WHERE scope_key = ?`,
          )
          .run(reason, now, openUntil, now, scopeKey);
        const updated = this.#getBreakerRow(scopeKey)!;
        return {
          breaker: rowToBreaker(updated, windowSpendUsd, windowTriggers),
          tripped: { scopeKey, reason, action: "TripSpendLimit", openUntil },
        };
      }
      return { breaker: rowToBreaker(row, windowSpendUsd, windowTriggers) };
    });
  }

  listBreakers(
    windowMs = 3_600_000,
    now = Date.now(),
    resolveWindows?: (scopeKey: string) => { spendWindowMs: number; triggerWindowMs: number },
  ): DaemonFactoryBreakerState[] {
    const rows = this.#db
      .prepare(
        "SELECT * FROM factory_breakers ORDER BY CASE WHEN scope_key = 'global' THEN 0 ELSE 1 END, scope_key ASC",
      )
      .all() as unknown as BreakerRow[];
    return rows.map((row) => {
      const windows = resolveWindows?.(row.scope_key) ?? {
        spendWindowMs: windowMs,
        triggerWindowMs: windowMs,
      };
      return rowToBreaker(
        row,
        this.sumRollingSpendUsd(row.scope_key, windows.spendWindowMs, now),
        this.countRollingTriggers(row.scope_key, windows.triggerWindowMs, now),
      );
    });
  }

  resetBreaker(scopeKey: string, now = Date.now()): boolean {
    return this.resetBreakerDetailed(scopeKey, now).reset;
  }

  /** Operator reset via the verified breaker statechart; reports whether it closed an open breaker. */
  resetBreakerDetailed(
    scopeKey: string,
    now = Date.now(),
  ): { reset: boolean; recovered?: BreakerRecoveredEvent } {
    return this.#transaction(() => {
      const row = this.#getBreakerRow(scopeKey);
      if (!row) return { reset: false };
      const step = stepDaemonCircuitBreaker(
        Math.max(0, Math.trunc(DEFAULT_RESET_MAX_FAILURES)),
        { phase: breakerPhaseOf(row.state), consecutiveFailures: Math.max(0, Math.trunc(row.consecutive_failures)) },
        { type: "Reset" },
      );
      const resetSeq = this.#currentMaxJobSeq();
      this.#db
        .prepare(
          `UPDATE factory_breakers
           SET state = ?,
               consecutive_failures = ?,
               tripped_reason = NULL,
               opened_at = NULL,
               open_until = NULL,
               reset_rowid = ?,
               reset_seq = ?,
               updated_at = ?
           WHERE scope_key = ?`,
        )
        .run(breakerStateOf(step.next.phase), step.next.consecutiveFailures, resetSeq, resetSeq, now, scopeKey);
      const wasOpen = row.state === "open" || row.state === "half_open";
      return {
        reset: true,
        ...(wasOpen ? { recovered: { scopeKey, previousState: row.state as "open" | "half_open" } } : {}),
      };
    });
  }

  statusSnapshot(
    activeJobs: number,
    maxConcurrent: number,
    now = Date.now(),
    spendWindowMs = 3_600_000,
    parkedWorktrees?: number,
  ): DaemonFactoryStatusSnapshot {
    const counts: Record<DaemonFactoryJobStatus, number> = {
      WaitingDeps: 0,
      Queued: 0,
      Claimed: 0,
      Running: 0,
      Completed: 0,
      RetryWait: 0,
      DeadLetter: 0,
      Cancelled: 0,
    };
    const jobRows = this.#db
      .prepare("SELECT status, COUNT(*) as cnt FROM factory_jobs GROUP BY status")
      .all() as unknown as Array<{ status: string; cnt: number }>;
    let totalJobs = 0;
    for (const row of jobRows) {
      const cnt = Number(row.cnt);
      totalJobs += cnt;
      if (row.status in counts) {
        counts[row.status as DaemonFactoryJobStatus] = cnt;
      }
    }
    const schedRow = this.#db
      .prepare("SELECT COUNT(*) as total, COALESCE(SUM(enabled), 0) as enabled_cnt FROM factory_schedules")
      .get() as { total: number; enabled_cnt: number } | undefined;
    const actorRow = this.#db
      .prepare("SELECT COUNT(*) as total, COALESCE(SUM(enabled), 0) as enabled_cnt FROM factory_actors")
      .get() as { total: number; enabled_cnt: number } | undefined;
    const breakerRow = this.#db
      .prepare("SELECT COUNT(*) as cnt FROM factory_breakers WHERE state != 'closed'")
      .get() as { cnt: number } | undefined;
    return {
      jobs: counts,
      totalJobs,
      activeJobs,
      schedules: Number(schedRow?.total ?? 0),
      enabledSchedules: Number(schedRow?.enabled_cnt ?? 0),
      actors: Number(actorRow?.total ?? 0),
      enabledActors: Number(actorRow?.enabled_cnt ?? 0),
      pins: this.countFactoryPins(),
      maxConcurrent,
      openBreakers: Number(breakerRow?.cnt ?? 0),
      rollingSpendUsd: this.sumRollingSpendUsd("global", spendWindowMs, now),
      ...(parkedWorktrees !== undefined ? { parkedWorktrees } : {}),
    };
  }

  #nextJobSeqInTx(): number {
    this.#db
      .prepare(
        `INSERT INTO factory_meta (key, value_int)
         VALUES ('next_job_seq', 1)
         ON CONFLICT(key) DO UPDATE SET value_int = value_int + 1`,
      )
      .run();
    const row = this.#db
      .prepare("SELECT value_int FROM factory_meta WHERE key = 'next_job_seq'")
      .get() as { value_int: number } | undefined;
    return Number(row?.value_int ?? 1);
  }

  #currentMaxJobSeq(): number {
    const metaRow = this.#db
      .prepare("SELECT value_int FROM factory_meta WHERE key = 'next_job_seq'")
      .get() as { value_int: number } | undefined;
    const jobsRow = this.#db
      .prepare("SELECT COALESCE(MAX(job_seq), 0) AS max_seq FROM factory_jobs")
      .get() as { max_seq: number } | undefined;
    return Math.max(Number(metaRow?.value_int ?? 0), Number(jobsRow?.max_seq ?? 0));
  }

  #getResetSeq(scopeKey: string): number {
    const row = this.#db
      .prepare("SELECT COALESCE(reset_seq, reset_rowid, 0) AS reset_seq FROM factory_breakers WHERE scope_key = ?")
      .get(scopeKey) as { reset_seq: number | null } | undefined;
    return typeof row?.reset_seq === "number" ? row.reset_seq : 0;
  }

  #getBreakerRow(scopeKey: string): BreakerRow | undefined {
    return this.#db
      .prepare("SELECT * FROM factory_breakers WHERE scope_key = ?")
      .get(scopeKey) as BreakerRow | undefined;
  }

  #ensureBreakerRow(scopeKey: string, now: number): BreakerRow {
    this.#db
      .prepare(
        `INSERT INTO factory_breakers (scope_key, state, consecutive_failures, trip_count, updated_at)
         VALUES (?, 'closed', 0, 0, ?)
         ON CONFLICT(scope_key) DO NOTHING`,
      )
      .run(scopeKey, now);
    return this.#getBreakerRow(scopeKey)!;
  }

  pruneTerminalJobs(olderThanMs: number, dryRun = false, now = Date.now()): number {
    const cutoff = now - Math.max(0, olderThanMs);
    const where = `
      status IN ('Completed', 'DeadLetter', 'Cancelled')
      AND updated_at < ?
      AND id NOT IN (
        SELECT d.depends_on_job_id
        FROM factory_job_deps d
        INNER JOIN factory_jobs child ON child.id = d.job_id
        WHERE child.status = 'WaitingDeps'
      )
    `;
    if (dryRun) {
      const row = this.#db
        .prepare(`SELECT COUNT(*) as cnt FROM factory_jobs WHERE ${where}`)
        .get(cutoff) as { cnt: number } | undefined;
      return Number(row?.cnt ?? 0);
    }
    return this.#transaction(() => {
      const res = this.#db.prepare(`DELETE FROM factory_jobs WHERE ${where}`).run(cutoff);
      const deleted = Number(res.changes ?? 0);
      if (deleted > 0) {
        this.#db.exec("DELETE FROM factory_job_deps WHERE job_id NOT IN (SELECT id FROM factory_jobs)");
        this.#db.exec("DELETE FROM factory_job_deps WHERE depends_on_job_id NOT IN (SELECT id FROM factory_jobs)");
      }
      return deleted;
    });
  }

  pruneStaleClosedBreakers(options: { olderThanMs: number; dryRun?: boolean; now?: number }): number {
    const now = options.now ?? Date.now();
    const cutoff = now - Math.max(0, options.olderThanMs);
    const where =
      "scope_key != 'global' AND state = 'closed' AND updated_at < ? AND (open_until IS NULL OR open_until <= ?)";
    if (options.dryRun) {
      const row = this.#db
        .prepare(`SELECT COUNT(*) as cnt FROM factory_breakers WHERE ${where}`)
        .get(cutoff, now) as { cnt: number } | undefined;
      return Number(row?.cnt ?? 0);
    }
    const res = this.#db
      .prepare(`DELETE FROM factory_breakers WHERE ${where}`)
      .run(cutoff, now);
    return Number(res.changes ?? 0);
  }

  upsertRepo(
    repoRoot: string,
    opts: {
      enabled?: boolean;
      manifestHash?: string | null;
      lastSyncedAt?: number | null;
      lastError?: string | null;
    } = {},
    now = Date.now(),
  ): DaemonFactoryRepoRecord {
    const resolved = path.resolve(repoRoot);
    const existing = this.getRepo(resolved);
    const enabled = opts.enabled ?? existing?.enabled ?? true;
    const manifestHash = opts.manifestHash === undefined ? (existing?.manifestHash ?? null) : opts.manifestHash;
    const lastSyncedAt = opts.lastSyncedAt === undefined ? (existing?.lastSyncedAt ?? null) : opts.lastSyncedAt;
    const lastError = opts.lastError === undefined ? (existing?.lastError ?? null) : opts.lastError;
    this.#db
      .prepare(
        `INSERT INTO factory_repos (
          repo_root, enabled, manifest_hash, last_synced_at, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_root) DO UPDATE SET
          enabled = excluded.enabled,
          manifest_hash = excluded.manifest_hash,
          last_synced_at = excluded.last_synced_at,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at`,
      )
      .run(resolved, enabled ? 1 : 0, manifestHash, lastSyncedAt, lastError, existing?.createdAt ?? now, now);
    return this.getRepo(resolved)!;
  }

  getRepo(repoRoot: string): DaemonFactoryRepoRecord | undefined {
    const row = this.#db
      .prepare("SELECT * FROM factory_repos WHERE repo_root = ?")
      .get(path.resolve(repoRoot)) as RepoRow | undefined;
    return row ? rowToRepo(row) : undefined;
  }

  listRepos(): DaemonFactoryRepoRecord[] {
    const rows = this.#db
      .prepare("SELECT * FROM factory_repos ORDER BY updated_at DESC, repo_root ASC")
      .all() as unknown as RepoRow[];
    return rows.map(rowToRepo);
  }

  /** Find the deepest enabled watched repository containing `cwd`. */
  findEnabledRepoForCwd(cwd: string): DaemonFactoryRepoRecord | undefined {
    let realCwd: string;
    try {
      realCwd = resolveCanonicalPath(cwd, { label: "factory cwd" });
    } catch {
      return undefined;
    }
    let matchedRepo: { record: DaemonFactoryRepoRecord; realRoot: string } | undefined;
    for (const repo of this.listRepos()) {
      if (!repo.enabled) continue;
      let repoReal: string;
      try {
        repoReal = resolveCanonicalPath(repo.repoRoot, { label: "factory repoRoot" });
      } catch {
        continue;
      }
      if (!isPathInsideDir(repoReal, realCwd)) continue;
      if (!matchedRepo || repoReal.length > matchedRepo.realRoot.length) {
        matchedRepo = { record: repo, realRoot: repoReal };
      }
    }
    return matchedRepo?.record;
  }

  deleteRepo(repoRoot: string): boolean {
    const res = this.#db.prepare("DELETE FROM factory_repos WHERE repo_root = ?").run(path.resolve(repoRoot));
    return Number(res.changes ?? 0) > 0;
  }

  getHealState(targetKey: string): FactoryHealStateRecord | undefined {
    const row = this.#db
      .prepare("SELECT * FROM factory_heal_state WHERE target_key = ?")
      .get(targetKey) as HealStateRow | undefined;
    return row ? rowToHealState(row) : undefined;
  }

  upsertHealState(
    record: Omit<FactoryHealStateRecord, "createdAt" | "updatedAt"> & { createdAt?: number; updatedAt?: number },
    now = Date.now(),
  ): FactoryHealStateRecord {
    const existing = this.getHealState(record.targetKey);
    const createdAt = record.createdAt ?? existing?.createdAt ?? now;
    const updatedAt = record.updatedAt ?? now;
    this.#db
      .prepare(
        `INSERT INTO factory_heal_state (
          target_key, target_kind, repo_root, job_id, conversation_id, last_trigger,
          deterministic_attempts, llm_attempts, status, decision_id, last_action, last_error,
          next_attempt_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(target_key) DO UPDATE SET
          target_kind = excluded.target_kind,
          repo_root = excluded.repo_root,
          job_id = excluded.job_id,
          conversation_id = excluded.conversation_id,
          last_trigger = excluded.last_trigger,
          deterministic_attempts = excluded.deterministic_attempts,
          llm_attempts = excluded.llm_attempts,
          status = excluded.status,
          decision_id = excluded.decision_id,
          last_action = excluded.last_action,
          last_error = excluded.last_error,
          next_attempt_at = excluded.next_attempt_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        record.targetKey,
        record.targetKind,
        path.resolve(record.repoRoot),
        record.jobId ?? null,
        record.conversationId ?? null,
        record.lastTrigger,
        Math.max(0, Math.trunc(record.deterministicAttempts)),
        Math.max(0, Math.trunc(record.llmAttempts)),
        record.status,
        record.decisionId ?? null,
        record.lastAction ?? null,
        record.lastError ?? null,
        record.nextAttemptAt ?? null,
        createdAt,
        updatedAt,
      );
    return this.getHealState(record.targetKey)!;
  }

  pruneTerminalHealStates(olderThanMs: number, dryRun = false, now = Date.now()): number {
    const cutoff = now - Math.max(0, olderThanMs);
    const where = "status IN ('resolved', 'escalated', 'suppressed', 'retried', 'superseded') AND updated_at < ?";
    if (dryRun) {
      const row = this.#db
        .prepare(`SELECT COUNT(*) AS cnt FROM factory_heal_state WHERE ${where}`)
        .get(cutoff) as { cnt: number } | undefined;
      return Number(row?.cnt ?? 0);
    }
    const res = this.#db.prepare(`DELETE FROM factory_heal_state WHERE ${where}`).run(cutoff);
    return Number(res.changes ?? 0);
  }

  /** Truncate SQLite WAL into main database frames when no writers hold locks. */
  checkpointWal(): boolean {
    return checkpointSqliteWal(this.#db);
  }

  close(): void {
    this.#db.close();
  }

  runInTransaction<T>(fn: () => T): T {
    return this.#transaction(fn);
  }

  #transaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
      }
      throw error;
    }
  }
}
