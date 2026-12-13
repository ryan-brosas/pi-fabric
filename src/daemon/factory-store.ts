import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { stepDaemonFactoryJob } from "../verified/daemon.js";
import { nextCronAt, validateCron } from "./cron.js";
import type {
  DaemonFactoryActor,
  DaemonFactoryActorDefinition,
  DaemonFactoryActorUpsertParams,
  DaemonFactoryEnqueueParams,
  DaemonFactoryJob,
  DaemonFactoryJobKind,
  DaemonFactoryJobsFilter,
  DaemonFactoryJobStatus,
  DaemonFactorySchedule,
  DaemonFactoryScheduleKind,
  DaemonFactoryScheduleUpsertParams,
  DaemonFactoryStatusSnapshot,
} from "./protocol.js";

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
  cwd: string;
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
  next_run_at: number | null;
  last_run_at: number | null;
  created_at: number;
  updated_at: number;
  cwd: string;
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
}

const safeJsonParse = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

const rowToJob = (row: JobRow): DaemonFactoryJob => ({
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
  ...(row.result_json !== null ? { result: safeJsonParse<unknown>(row.result_json, null) } : {}),
  ...(row.error ? { error: row.error } : {}),
  ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
  ...(row.root_id ? { rootId: row.root_id } : {}),
  cwd: row.cwd,
});

const rowToSchedule = (row: ScheduleRow): DaemonFactorySchedule => ({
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
  ...(row.next_run_at !== null ? { nextRunAt: row.next_run_at } : {}),
  ...(row.last_run_at !== null ? { lastRunAt: row.last_run_at } : {}),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  cwd: row.cwd,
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
  return payload;
};

/**
 * Durable SQLite store for background daemon jobs, cron/interval/once schedules,
 * and persistent daemon-hosted actors. Job transitions follow `stepDaemonFactoryJob`.
 */
export class DaemonFactoryStore {
  readonly #db: DatabaseSync;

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
        cwd TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_jobs_idem
        ON factory_jobs(idempotency_key) WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_factory_jobs_due
        ON factory_jobs(status, next_run_at, priority DESC, created_at ASC);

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
        cursor_seq INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_actors_cwd_name
        ON factory_actors(cwd, name);
    `);
    return new DaemonFactoryStore(db);
  }

  enqueueJob(params: DaemonFactoryEnqueueParams, now = Date.now()): DaemonFactoryJob {
    const idempotencyKey = params.idempotencyKey?.trim() || undefined;
    if (idempotencyKey) {
      const existing = this.#db
        .prepare("SELECT * FROM factory_jobs WHERE idempotency_key = ?")
        .get(idempotencyKey) as JobRow | undefined;
      if (existing) return rowToJob(existing);
    }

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

    const id = `job-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const pool = params.pool?.trim() || (kind === "actor_turn" ? `actor:${String(payload.actorId)}` : "default");
    const priority = Math.trunc(params.priority ?? 0);
    const maxAttempts = Math.max(1, Math.min(20, Math.trunc(params.maxAttempts ?? 3)));
    const nextRunAt = typeof params.runAt === "number" && Number.isFinite(params.runAt) ? Math.trunc(params.runAt) : now;
    const cwd = path.resolve(params.cwd ?? process.cwd());

    this.#db
      .prepare(
        `INSERT INTO factory_jobs (
          id, pool, kind, payload_json, status, priority, attempts, max_attempts,
          next_run_at, created_at, updated_at, idempotency_key, root_id, cwd
        ) VALUES (?, ?, ?, ?, 'Queued', ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        pool,
        kind,
        JSON.stringify(payload),
        priority,
        maxAttempts,
        nextRunAt,
        now,
        now,
        idempotencyKey ?? null,
        params.rootId ?? null,
        cwd,
      );

    return this.getJob(id)!;
  }

  getJob(id: string): DaemonFactoryJob | undefined {
    const row = this.#db.prepare("SELECT * FROM factory_jobs WHERE id = ?").get(id) as JobRow | undefined;
    return row ? rowToJob(row) : undefined;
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
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 1_000));
    const offset = Math.max(0, filter.offset ?? 0);
    const rows = this.#db
      .prepare(`SELECT * FROM factory_jobs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...values, limit, offset) as unknown as JobRow[];
    return rows.map(rowToJob);
  }

  claimNextDueJobs(limit: number, now = Date.now(), busyPools: ReadonlySet<string> = new Set()): DaemonFactoryJob[] {
    if (limit <= 0) return [];
    return this.#transaction(() => {
      const scanLimit = Math.max(limit * 8, 32);
      const candidates = this.#db
        .prepare(
          "SELECT * FROM factory_jobs WHERE status = 'Queued' AND next_run_at <= ? ORDER BY priority DESC, created_at ASC, id ASC LIMIT ?",
        )
        .all(now, scanLimit) as unknown as JobRow[];

      const claimed: DaemonFactoryJob[] = [];
      const seenPools = new Set(busyPools);
      const updateStmt = this.#db.prepare(
        "UPDATE factory_jobs SET status = ?, updated_at = ? WHERE id = ? AND status = 'Queued'",
      );

      for (const row of candidates) {
        if (claimed.length >= limit) break;
        // Serialize non-default pools (e.g. actor:<id>) so only 1 turn runs per actor at a time.
        if (row.pool !== "default" && seenPools.has(row.pool)) continue;
        const step = stepDaemonFactoryJob(
          row.max_attempts,
          { phase: row.status as DaemonFactoryJobStatus, attempts: row.attempts },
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
    const step = stepDaemonFactoryJob(
      job.maxAttempts,
      { phase: job.status, attempts: job.attempts },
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

  completeJob(id: string, result: unknown, conversationId?: string, now = Date.now()): DaemonFactoryJob | undefined {
    const job = this.getJob(id);
    if (!job) return undefined;
    const step = stepDaemonFactoryJob(
      job.maxAttempts,
      { phase: job.status, attempts: job.attempts },
      { type: "Complete" },
    );
    if (step.next.phase !== "Completed" || step.action !== "RecordComplete") return undefined;
    this.#db
      .prepare(
        "UPDATE factory_jobs SET status = ?, result_json = ?, error = NULL, conversation_id = COALESCE(?, conversation_id), finished_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(step.next.phase, JSON.stringify(result ?? null), conversationId ?? null, now, now, id);
    return this.getJob(id);
  }

  failJob(
    id: string,
    error: string,
    backoffMsFn: (attempts: number) => number,
    now = Date.now(),
  ): DaemonFactoryJob | undefined {
    const job = this.getJob(id);
    if (!job) return undefined;
    const step = stepDaemonFactoryJob(
      job.maxAttempts,
      { phase: job.status, attempts: job.attempts },
      { type: "Fail" },
    );
    if (step.next.phase !== "RetryWait" && step.next.phase !== "DeadLetter") return undefined;
    const isTerminal = step.next.phase === "DeadLetter";
    const nextRunAt = isTerminal ? job.nextRunAt : now + Math.max(0, Math.trunc(backoffMsFn(step.next.attempts)));
    this.#db
      .prepare(
        "UPDATE factory_jobs SET status = ?, attempts = ?, error = ?, next_run_at = ?, finished_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(step.next.phase, step.next.attempts, error, nextRunAt, isTerminal ? now : null, now, id);
    return this.getJob(id);
  }

  requeueDueRetries(now = Date.now()): number {
    return this.#transaction(() => {
      const due = this.#db
        .prepare("SELECT id, status, attempts, max_attempts FROM factory_jobs WHERE status = 'RetryWait' AND next_run_at <= ?")
        .all(now) as unknown as Array<{ id: string; status: string; attempts: number; max_attempts: number }>;
      let count = 0;
      const updateStmt = this.#db.prepare(
        "UPDATE factory_jobs SET status = ?, updated_at = ? WHERE id = ? AND status = 'RetryWait'",
      );
      for (const row of due) {
        const step = stepDaemonFactoryJob(
          row.max_attempts,
          { phase: row.status as DaemonFactoryJobStatus, attempts: row.attempts },
          { type: "RequeueDue" },
        );
        if (step.next.phase !== "Queued") continue;
        count += Number(updateStmt.run(step.next.phase, now, row.id).changes ?? 0);
      }
      return count;
    });
  }

  retryJob(id: string, now = Date.now()): DaemonFactoryJob {
    const job = this.getJob(id);
    if (!job) throw new Error(`Unknown factory job: ${id}`);
    if (job.status === "Running" || job.status === "Claimed") {
      throw new Error(`Cannot manually retry active factory job ${id} (${job.status})`);
    }
    this.#db
      .prepare(
        "UPDATE factory_jobs SET status = 'Queued', attempts = 0, error = NULL, result_json = NULL, started_at = NULL, finished_at = NULL, next_run_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(now, now, id);
    return this.getJob(id)!;
  }

  cancelJob(id: string, now = Date.now()): DaemonFactoryJob {
    const job = this.getJob(id);
    if (!job) throw new Error(`Unknown factory job: ${id}`);
    const step = stepDaemonFactoryJob(
      job.maxAttempts,
      { phase: job.status, attempts: job.attempts },
      { type: "Cancel" },
    );
    if (step.action !== "Cancel" || step.next.phase !== "Cancelled") {
      throw new Error(`Factory job ${id} cannot be cancelled from status ${job.status}`);
    }
    this.#db
      .prepare("UPDATE factory_jobs SET status = 'Cancelled', finished_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, id);
    return this.getJob(id)!;
  }

  recoverInflightJobs(now = Date.now()): { requeued: number; deadLettered: number } {
    return this.#transaction(() => {
      const inflight = this.#db
        .prepare("SELECT id, status, attempts, max_attempts FROM factory_jobs WHERE status IN ('Claimed', 'Running')")
        .all() as unknown as Array<{ id: string; status: string; attempts: number; max_attempts: number }>;
      let requeued = 0;
      let deadLettered = 0;
      const updateStmt = this.#db.prepare(
        "UPDATE factory_jobs SET status = ?, attempts = ?, next_run_at = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ?",
      );
      for (const row of inflight) {
        const step = stepDaemonFactoryJob(
          row.max_attempts,
          { phase: row.status as DaemonFactoryJobStatus, attempts: row.attempts },
          { type: "Recover" },
        );
        if (step.next.phase === "RetryWait") {
          requeued += Number(
            updateStmt.run("RetryWait", step.next.attempts, now, "Recovered after daemon restart", null, now, row.id)
              .changes ?? 0,
          );
        } else if (step.next.phase === "DeadLetter") {
          deadLettered += Number(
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
        }
      }
      return { requeued, deadLettered };
    });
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
          pool, priority, max_attempts, enabled, next_run_at, last_run_at, created_at, updated_at, cwd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

  claimDueSchedules(now = Date.now()): Array<{ schedule: DaemonFactorySchedule; dueAt: number }> {
    return this.#transaction(() => {
      const rows = this.#db
        .prepare("SELECT * FROM factory_schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?")
        .all(now) as unknown as ScheduleRow[];
      const claimed: Array<{ schedule: DaemonFactorySchedule; dueAt: number }> = [];
      const updateStmt = this.#db.prepare(
        "UPDATE factory_schedules SET next_run_at = ?, last_run_at = ?, enabled = ?, updated_at = ? WHERE id = ?",
      );
      for (const row of rows) {
        const dueAt = row.next_run_at!;
        let nextRunAt: number | null = null;
        let nextEnabled = row.enabled;
        if (row.kind === "cron" && row.cron_expr) {
          nextRunAt = nextCronAt(row.cron_expr, Math.max(now, dueAt));
        } else if (row.kind === "interval" && row.interval_ms) {
          nextRunAt = now + row.interval_ms;
        } else if (row.kind === "once") {
          nextRunAt = null;
          nextEnabled = 0;
        }
        updateStmt.run(nextRunAt, dueAt, nextEnabled, now, row.id);
        claimed.push({ schedule: this.getSchedule(row.id)!, dueAt });
      }
      return claimed;
    });
  }

  upsertActor(params: DaemonFactoryActorUpsertParams, now = Date.now()): DaemonFactoryActor {
    const cwd = path.resolve(params.cwd);
    const existing =
      (params.id ? this.getActor(params.id) : undefined) ??
      this.getActor(params.name, cwd);
    const id = existing?.id ?? params.id?.trim() ?? `actor-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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
        JSON.stringify(params.definition),
        existing?.status ?? "idle",
        enabled ? 1 : 0,
        existing?.lastRunAt ?? null,
        existing?.lastError ?? null,
        existing?.createdAt ?? now,
        now,
        existing?.cursorOffset ?? 0,
        existing?.cursorSeq ?? null,
      );

    return this.getActor(id)!;
  }

  getActor(idOrName: string, cwd?: string): DaemonFactoryActor | undefined {
    const byId = this.#db.prepare("SELECT * FROM factory_actors WHERE id = ?").get(idOrName) as ActorRow | undefined;
    if (byId) return rowToActor(byId);
    if (cwd) {
      const byCwdName = this.#db
        .prepare("SELECT * FROM factory_actors WHERE cwd = ? AND name = ?")
        .get(path.resolve(cwd), idOrName) as ActorRow | undefined;
      return byCwdName ? rowToActor(byCwdName) : undefined;
    }
    const byName = this.#db
      .prepare("SELECT * FROM factory_actors WHERE name = ? ORDER BY updated_at DESC LIMIT 1")
      .get(idOrName) as ActorRow | undefined;
    return byName ? rowToActor(byName) : undefined;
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

  deleteActor(idOrName: string, cwd?: string): DaemonFactoryActor | undefined {
    const existing = this.getActor(idOrName, cwd);
    if (!existing) return undefined;
    this.#db.prepare("DELETE FROM factory_actors WHERE id = ?").run(existing.id);
    return existing;
  }

  countFactoryPins(): number {
    const jobRow = this.#db
      .prepare("SELECT COUNT(*) as cnt FROM factory_jobs WHERE status IN ('Queued', 'Claimed', 'Running', 'RetryWait')")
      .get() as { cnt: number } | undefined;
    const schedRow = this.#db
      .prepare("SELECT COUNT(*) as cnt FROM factory_schedules WHERE enabled = 1")
      .get() as { cnt: number } | undefined;
    const actorRow = this.#db
      .prepare("SELECT COUNT(*) as cnt FROM factory_actors WHERE enabled = 1")
      .get() as { cnt: number } | undefined;
    return Number(jobRow?.cnt ?? 0) + Number(schedRow?.cnt ?? 0) + Number(actorRow?.cnt ?? 0);
  }

  statusSnapshot(activeJobs: number, maxConcurrent: number): DaemonFactoryStatusSnapshot {
    const counts: Record<DaemonFactoryJobStatus, number> = {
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
    };
  }

  pruneTerminalJobs(olderThanMs: number, dryRun = false, now = Date.now()): number {
    const cutoff = now - Math.max(0, olderThanMs);
    if (dryRun) {
      const row = this.#db
        .prepare(
          "SELECT COUNT(*) as cnt FROM factory_jobs WHERE status IN ('Completed', 'DeadLetter', 'Cancelled') AND updated_at < ?",
        )
        .get(cutoff) as { cnt: number } | undefined;
      return Number(row?.cnt ?? 0);
    }
    const res = this.#db
      .prepare(
        "DELETE FROM factory_jobs WHERE status IN ('Completed', 'DeadLetter', 'Cancelled') AND updated_at < ?",
      )
      .run(cutoff);
    return Number(res.changes ?? 0);
  }

  close(): void {
    this.#db.close();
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
