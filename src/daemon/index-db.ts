import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AgentUsage } from "../agents/types.js";
import type {
  DaemonConversationKind,
  DaemonConversationStatus,
  DaemonConversationSummary,
  DaemonConversationWorktreeMeta,
  DaemonListConversationsParams,
  DaemonWorktreeParkReason,
} from "./protocol.js";

const EMPTY_USAGE: AgentUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
const TERMINAL_STATUSES_SQL = "('completed', 'failed', 'stopped')";
const DEFAULT_MAX_TERMINAL_ROWS = 10_000;
const VALID_PARK_REASONS = new Set<DaemonWorktreeParkReason>([
  "dirty_parent",
  "conflicts",
  "diverged",
  "post_merge_verify_failed",
]);

function isValidParkReason(value: unknown): value is DaemonWorktreeParkReason {
  return typeof value === "string" && VALID_PARK_REASONS.has(value as DaemonWorktreeParkReason);
}

/** Truncate SQLite WAL into main database frames when no writers hold locks. */
export function checkpointSqliteWal(db: DatabaseSync): boolean {
  const rows = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all() as Array<{ busy?: number }>;
  return rows.length > 0 && Number(rows[0]?.busy ?? 1) === 0;
}

interface ConversationRow {
  id: string;
  shard_id: number;
  durable_id: string;
  kind: string;
  name: string;
  cwd: string;
  project_root: string | null;
  mesh_root: string | null;
  parent_id: string | null;
  root_id: string | null;
  status: string;
  model: string | null;
  thinking: string | null;
  full_code_mode: number;
  turns: number;
  tool_calls: number;
  usage_json: string;
  last_error: string | null;
  worktree_json: string | null;
  created_at: number;
  updated_at: number;
}

const rowToSummary = (row: ConversationRow): DaemonConversationSummary => {
  let usage: AgentUsage = { ...EMPTY_USAGE };
  try {
    const parsed = JSON.parse(row.usage_json) as Partial<AgentUsage>;
    usage = {
      input: typeof parsed.input === "number" ? parsed.input : 0,
      output: typeof parsed.output === "number" ? parsed.output : 0,
      cacheRead: typeof parsed.cacheRead === "number" ? parsed.cacheRead : 0,
      cacheWrite: typeof parsed.cacheWrite === "number" ? parsed.cacheWrite : 0,
      cost: typeof parsed.cost === "number" ? parsed.cost : 0,
    };
  } catch {
    // Keep zero usage on corrupted JSON.
  }
  let worktree: DaemonConversationWorktreeMeta | undefined;
  if (row.worktree_json) {
    try {
      const parsed = JSON.parse(row.worktree_json) as Partial<DaemonConversationWorktreeMeta>;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.gitRoot === "string" && parsed.gitRoot &&
        typeof parsed.path === "string" && parsed.path &&
        typeof parsed.cwd === "string" && parsed.cwd &&
        typeof parsed.branch === "string" && parsed.branch
      ) {
        worktree = {
          gitRoot: parsed.gitRoot,
          path: parsed.path,
          cwd: parsed.cwd,
          branch: parsed.branch,
          ...(typeof parsed.baseRef === "string" && parsed.baseRef ? { baseRef: parsed.baseRef } : {}),
          ...(parsed.backend === "git" || parsed.backend === "ovnfs" ? { backend: parsed.backend } : {}),
          ...(typeof parsed.ovnfsName === "string" && parsed.ovnfsName ? { ovnfsName: parsed.ovnfsName } : {}),
          ...(isValidParkReason(parsed.parkReason) ? { parkReason: parsed.parkReason } : {}),
          ...(typeof parsed.parkedAt === "number" &&
          Number.isFinite(parsed.parkedAt) &&
          Number.isInteger(parsed.parkedAt) &&
          parsed.parkedAt >= 0
            ? { parkedAt: parsed.parkedAt }
            : {}),
        };
      }
    } catch {
      // Ignore malformed worktree metadata JSON.
    }
  }
  return {
    id: row.id,
    shardId: row.shard_id,
    durableId: row.durable_id,
    kind: (row.kind === "agent" || row.kind === "actor" ? row.kind : "session") as DaemonConversationKind,
    name: row.name,
    cwd: row.cwd,
    ...(row.project_root ? { projectRoot: row.project_root } : {}),
    ...(row.mesh_root ? { meshRoot: row.mesh_root } : {}),
    ...(row.parent_id ? { parentId: row.parent_id } : {}),
    ...(row.root_id ? { rootId: row.root_id } : {}),
    status: row.status as DaemonConversationStatus,
    ...(row.model ? { model: row.model } : {}),
    ...(row.thinking ? { thinking: row.thinking } : {}),
    fullCodeMode: row.full_code_mode === 1,
    turns: row.turns,
    toolCalls: row.tool_calls,
    usage,
    ...(row.last_error ? { lastError: row.last_error } : {}),
    ...(worktree ? { worktree } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

/**
 * Coordinator SQLite index mapping conversation IDs -> shard IDs and storing
 * queryable summaries so listing/resuming across 2,000+ conversations stays
 * sub-millisecond without waking idle shards.
 */
export class DaemonIndexDb {
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  static async open(filePath: string): Promise<DaemonIndexDb> {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const { DatabaseSync: SqliteDatabaseSync } = await import("node:sqlite");
    const db = new SqliteDatabaseSync(filePath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        shard_id INTEGER NOT NULL,
        durable_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        cwd TEXT NOT NULL,
        project_root TEXT,
        mesh_root TEXT,
        parent_id TEXT,
        root_id TEXT,
        status TEXT NOT NULL,
        model TEXT,
        thinking TEXT,
        full_code_mode INTEGER NOT NULL DEFAULT 1,
        turns INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        usage_json TEXT NOT NULL DEFAULT '{}',
        last_error TEXT,
        worktree_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conversations_cwd ON conversations(cwd, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conversations_kind ON conversations(kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conversations_shard ON conversations(shard_id);
      CREATE INDEX IF NOT EXISTS idx_conversations_shard_status ON conversations(shard_id, status);
      CREATE INDEX IF NOT EXISTS idx_conversations_parent ON conversations(parent_id);
      CREATE INDEX IF NOT EXISTS idx_conversations_root ON conversations(root_id, updated_at DESC);
    `);
    const cols = db.prepare("PRAGMA table_info(conversations)").all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === "worktree_json")) {
      db.exec("ALTER TABLE conversations ADD COLUMN worktree_json TEXT");
    }
    return new DaemonIndexDb(db);
  }

  upsert(summary: DaemonConversationSummary): void {
    this.#db.prepare(`
      INSERT INTO conversations (
        id, shard_id, durable_id, kind, name, cwd, project_root, mesh_root,
        parent_id, root_id, status, model, thinking, full_code_mode,
        turns, tool_calls, usage_json, last_error, worktree_json, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        shard_id = excluded.shard_id,
        durable_id = excluded.durable_id,
        kind = excluded.kind,
        name = excluded.name,
        cwd = excluded.cwd,
        project_root = excluded.project_root,
        mesh_root = excluded.mesh_root,
        parent_id = excluded.parent_id,
        root_id = excluded.root_id,
        status = excluded.status,
        model = excluded.model,
        thinking = excluded.thinking,
        full_code_mode = excluded.full_code_mode,
        turns = excluded.turns,
        tool_calls = excluded.tool_calls,
        usage_json = excluded.usage_json,
        last_error = excluded.last_error,
        worktree_json = COALESCE(excluded.worktree_json, conversations.worktree_json),
        updated_at = excluded.updated_at
    `).run(
      summary.id,
      summary.shardId,
      summary.durableId,
      summary.kind,
      summary.name,
      summary.cwd,
      summary.projectRoot ?? null,
      summary.meshRoot ?? null,
      summary.parentId ?? null,
      summary.rootId ?? null,
      summary.status,
      summary.model ?? null,
      summary.thinking ?? null,
      summary.fullCodeMode ? 1 : 0,
      summary.turns,
      summary.toolCalls,
      JSON.stringify(summary.usage ?? EMPTY_USAGE),
      summary.lastError ?? null,
      summary.worktree ? JSON.stringify(summary.worktree) : null,
      summary.createdAt,
      summary.updatedAt,
    );
  }

  setWorktree(
    id: string,
    worktree: DaemonConversationWorktreeMeta | null,
    options: { preserveUpdatedAt?: boolean } = {},
  ): void {
    const serialized = worktree ? JSON.stringify(worktree) : null;
    if (options.preserveUpdatedAt) {
      this.#db
        .prepare("UPDATE conversations SET worktree_json = ? WHERE id = ?")
        .run(serialized, id);
      return;
    }
    this.#db
      .prepare("UPDATE conversations SET worktree_json = ?, updated_at = ? WHERE id = ?")
      .run(serialized, Date.now(), id);
  }

  patch(
    id: string,
    update: Partial<Pick<
      DaemonConversationSummary,
      "name" | "cwd" | "status" | "model" | "thinking" | "fullCodeMode" | "turns" | "toolCalls" | "usage" | "lastError" | "updatedAt"
    >>,
  ): void {
    const existing = this.get(id);
    if (!existing) return;
    this.upsert({
      ...existing,
      ...(update.name !== undefined ? { name: update.name } : {}),
      ...(update.cwd !== undefined ? { cwd: update.cwd } : {}),
      ...(update.status !== undefined ? { status: update.status } : {}),
      ...(update.model !== undefined ? { model: update.model } : {}),
      ...(update.thinking !== undefined ? { thinking: update.thinking } : {}),
      ...(update.fullCodeMode !== undefined ? { fullCodeMode: update.fullCodeMode } : {}),
      ...(update.turns !== undefined ? { turns: update.turns } : {}),
      ...(update.toolCalls !== undefined ? { toolCalls: update.toolCalls } : {}),
      ...(update.usage !== undefined ? { usage: update.usage } : {}),
      ...(update.lastError !== undefined ? { lastError: update.lastError } : {}),
      updatedAt: update.updatedAt ?? Date.now(),
    });
  }

  get(id: string): DaemonConversationSummary | undefined {
    const row = this.#db
      .prepare("SELECT * FROM conversations WHERE id = ?")
      .get(id) as ConversationRow | undefined;
    return row ? rowToSummary(row) : undefined;
  }

  /** Prefix lookup (like Pi --session <prefix>). */
  resolve(idOrPrefix: string): DaemonConversationSummary | undefined {
    const exact = this.get(idOrPrefix);
    if (exact) return exact;
    const escaped = idOrPrefix.replace(/[\\_%]/g, "\\$&");
    const rows = this.#db
      .prepare("SELECT * FROM conversations WHERE id LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 2")
      .all(`${escaped}%`) as unknown as ConversationRow[];
    if (rows.length === 1) return rowToSummary(rows[0]!);
    return undefined;
  }

  latestForCwd(cwd: string, kind: DaemonConversationKind = "session"): DaemonConversationSummary | undefined {
    const row = this.#db
      .prepare("SELECT * FROM conversations WHERE cwd = ? AND kind = ? ORDER BY updated_at DESC LIMIT 1")
      .get(cwd, kind) as ConversationRow | undefined;
    return row ? rowToSummary(row) : undefined;
  }

  listTerminalWithWorktrees(options: { maxAgeMs?: number; now?: number } = {}): DaemonConversationSummary[] {
    const maxAgeMs = options.maxAgeMs;
    const now = options.now ?? Date.now();
    if (maxAgeMs !== undefined && Number.isFinite(maxAgeMs) && maxAgeMs >= 0) {
      const rows = this.#db
        .prepare(
          `SELECT * FROM conversations WHERE worktree_json IS NOT NULL AND status IN ${TERMINAL_STATUSES_SQL} AND updated_at < ? ORDER BY updated_at ASC`,
        )
        .all(now - maxAgeMs) as unknown as ConversationRow[];
      return rows.map(rowToSummary);
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM conversations WHERE worktree_json IS NOT NULL AND status IN ${TERMINAL_STATUSES_SQL} ORDER BY updated_at ASC`,
      )
      .all() as unknown as ConversationRow[];
    return rows.map(rowToSummary);
  }

  listWorktreesForGc(options: { maxAgeMs?: number; now?: number } = {}): DaemonConversationSummary[] {
    const maxAgeMs = options.maxAgeMs;
    const now = options.now ?? Date.now();
    const hasMaxAge = maxAgeMs !== undefined && Number.isFinite(maxAgeMs) && maxAgeMs >= 0;
    const rows = hasMaxAge
      ? (this.#db
          .prepare("SELECT * FROM conversations WHERE worktree_json IS NOT NULL AND updated_at < ? ORDER BY updated_at ASC")
          .all(now - maxAgeMs) as unknown as ConversationRow[])
      : (this.#db
          .prepare("SELECT * FROM conversations WHERE worktree_json IS NOT NULL ORDER BY updated_at ASC")
          .all() as unknown as ConversationRow[]);
    return rows
      .map(rowToSummary)
      .filter(
        (item) =>
          item.status === "completed" ||
          item.status === "failed" ||
          item.status === "stopped" ||
          (item.worktree?.parkReason !== undefined &&
            item.status !== "running" &&
            item.status !== "waiting" &&
            item.status !== "sleeping"),
      );
  }

  listWithWorktrees(): DaemonConversationSummary[] {
    const rows = this.#db
      .prepare("SELECT * FROM conversations WHERE worktree_json IS NOT NULL ORDER BY updated_at DESC")
      .all() as unknown as ConversationRow[];
    return rows.map(rowToSummary);
  }

  list(params: DaemonListConversationsParams = {}): DaemonConversationSummary[] {
    const clauses: string[] = [];
    const values: Array<string | number> = [];
    if (params.cwd) {
      clauses.push("cwd = ?");
      values.push(params.cwd);
    }
    if (params.kind) {
      clauses.push("kind = ?");
      values.push(params.kind);
    }
    if (params.parentId) {
      clauses.push("parent_id = ?");
      values.push(params.parentId);
    }
    if (params.rootId) {
      clauses.push("root_id = ?");
      values.push(params.rootId);
    }
    if (params.status) {
      clauses.push("status = ?");
      values.push(params.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(params.limit ?? 100, 5_000));
    const offset = Math.max(0, params.offset ?? 0);
    const rows = this.#db
      .prepare(`SELECT * FROM conversations ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
      .all(...values, limit, offset) as unknown as ConversationRow[];
    return rows.map(rowToSummary);
  }

  countByShard(): Map<number, number> {
    const rows = this.#db
      .prepare("SELECT shard_id, COUNT(*) as cnt FROM conversations GROUP BY shard_id")
      .all() as unknown as Array<{ shard_id: number; cnt: number }>;
    const counts = new Map<number, number>();
    for (const row of rows) counts.set(row.shard_id, Number(row.cnt));
    return counts;
  }

  /**
   * Count non-terminal conversations per shard so finished/failed/stopped
   * one-shot agent history never permanently saturates shard routing.
   */
  countLiveByShard(): Map<number, number> {
    const rows = this.#db
      .prepare(
        `SELECT shard_id, COUNT(*) as cnt FROM conversations WHERE status NOT IN ${TERMINAL_STATUSES_SQL} GROUP BY shard_id`,
      )
      .all() as unknown as Array<{ shard_id: number; cnt: number }>;
    const counts = new Map<number, number>();
    for (const row of rows) counts.set(row.shard_id, Number(row.cnt));
    return counts;
  }

  /**
   * Transition active conversations hosted on an exited shard to "failed" so
   * stale "running" rows cannot poison shard routing or hang waiters.
   */
  failActiveOnShard(shardId: number, reason: string, updatedAt = Date.now()): string[] {
    return this.#transaction(() => {
      const rows = this.#db
        .prepare(
          "SELECT id FROM conversations WHERE shard_id = ? AND status IN ('running', 'sleeping', 'waiting')",
        )
        .all(shardId) as unknown as Array<{ id: string }>;
      if (rows.length === 0) return [];
      const update = this.#db.prepare(
        "UPDATE conversations SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'sleeping', 'waiting')",
      );
      const failed: string[] = [];
      for (const row of rows) {
        if (Number(update.run(reason, updatedAt, row.id).changes ?? 0) > 0) failed.push(row.id);
      }
      return failed;
    });
  }

  /**
   * Bound index growth by deleting terminal (completed/failed/stopped) rows
   * beyond `maxTerminalRows` (newest by updated_at are kept) and/or older than
   * `maxAgeMs`. Non-terminal rows (idle/running/sleeping/waiting/...) and rows
   * still holding worktrees are never deleted.
   */
  pruneTerminal(
    options: { maxTerminalRows?: number; maxAgeMs?: number; now?: number; includeSessions?: boolean } = {},
  ): number {
    return this.pruneTerminalDetailed(options).total;
  }

  /**
   * Same pruning semantics as `pruneTerminal`, returning separate counts for
   * agent and session rows removed. Never deletes `actor` or active rows.
   */
  pruneTerminalDetailed(
    options: { maxTerminalRows?: number; maxAgeMs?: number; now?: number; includeSessions?: boolean } = {},
  ): { total: number; prunedAgents: number; prunedSessions: number } {
    const maxTerminalRows = Math.max(0, Math.floor(options.maxTerminalRows ?? DEFAULT_MAX_TERMINAL_ROWS));
    const maxAgeMs = options.maxAgeMs;
    const now = options.now ?? Date.now();
    const includeSessions = options.includeSessions === true;
    return this.#transaction(() => {
      const prunedAgents = this.#pruneKindInTx("agent", maxTerminalRows, maxAgeMs, now);
      const prunedSessions = includeSessions
        ? this.#pruneKindInTx("session", maxTerminalRows, maxAgeMs, now)
        : 0;
      return {
        total: prunedAgents + prunedSessions,
        prunedAgents,
        prunedSessions,
      };
    });
  }

  #pruneKindInTx(
    kind: "agent" | "session",
    maxTerminalRows: number,
    maxAgeMs: number | undefined,
    now: number,
  ): number {
    let removed = 0;
    if (maxAgeMs !== undefined && Number.isFinite(maxAgeMs) && maxAgeMs >= 0) {
      const res = this.#db
        .prepare(
          `DELETE FROM conversations WHERE kind = ? AND status IN ${TERMINAL_STATUSES_SQL} AND worktree_json IS NULL AND updated_at < ?`,
        )
        .run(kind, now - maxAgeMs);
      removed += Number(res.changes ?? 0);
    }
    const res = this.#db
      .prepare(
        `DELETE FROM conversations WHERE id IN (
          SELECT id FROM conversations WHERE kind = ? AND status IN ${TERMINAL_STATUSES_SQL} AND worktree_json IS NULL
          ORDER BY updated_at DESC, id DESC LIMIT -1 OFFSET ?
        )`,
      )
      .run(kind, maxTerminalRows);
    removed += Number(res.changes ?? 0);
    return removed;
  }

  countPrunableTerminal(
    options: {
      maxTerminalRows?: number;
      maxAgeMs?: number;
      now?: number;
      clearedWorktreeIds?: ReadonlySet<string>;
      includeSessions?: boolean;
    } = {},
  ): number {
    return this.countPrunableTerminalDetailed(options).total;
  }

  countPrunableTerminalDetailed(
    options: {
      maxTerminalRows?: number;
      maxAgeMs?: number;
      now?: number;
      clearedWorktreeIds?: ReadonlySet<string>;
      includeSessions?: boolean;
    } = {},
  ): { total: number; prunedAgents: number; prunedSessions: number } {
    const maxTerminalRows = Math.max(0, Math.floor(options.maxTerminalRows ?? DEFAULT_MAX_TERMINAL_ROWS));
    const maxAgeMs = options.maxAgeMs;
    const now = options.now ?? Date.now();
    const clearedIds = options.clearedWorktreeIds ? [...options.clearedWorktreeIds] : [];
    const prunedAgents = this.#countPrunableKind("agent", maxTerminalRows, maxAgeMs, now, clearedIds);
    const prunedSessions =
      options.includeSessions === true
        ? this.#countPrunableKind("session", maxTerminalRows, maxAgeMs, now, clearedIds)
        : 0;
    return {
      total: prunedAgents + prunedSessions,
      prunedAgents,
      prunedSessions,
    };
  }

  #countPrunableKind(
    kind: "agent" | "session",
    maxTerminalRows: number,
    maxAgeMs: number | undefined,
    now: number,
    clearedIds: readonly string[],
  ): number {
    const worktreeClearedSql =
      clearedIds.length > 0
        ? `(worktree_json IS NULL OR id IN (${clearedIds.map(() => "?").join(", ")}))`
        : "worktree_json IS NULL";
    const ids = new Set<string>();
    if (maxAgeMs !== undefined && Number.isFinite(maxAgeMs) && maxAgeMs >= 0) {
      const aged = this.#db
        .prepare(
          `SELECT id FROM conversations WHERE kind = ? AND status IN ${TERMINAL_STATUSES_SQL} AND ${worktreeClearedSql} AND updated_at < ?`,
        )
        .all(kind, ...clearedIds, now - maxAgeMs) as unknown as Array<{ id: string }>;
      for (const row of aged) ids.add(row.id);
    }
    const overflow = this.#db
      .prepare(
        `SELECT id FROM conversations WHERE kind = ? AND status IN ${TERMINAL_STATUSES_SQL} AND ${worktreeClearedSql}
         ORDER BY updated_at DESC, id DESC LIMIT -1 OFFSET ?`,
      )
      .all(kind, ...clearedIds, maxTerminalRows) as unknown as Array<{ id: string }>;
    for (const row of overflow) ids.add(row.id);
    return ids.size;
  }

  /** Truncate SQLite WAL into main database frames when no writers hold locks. */
  checkpointWal(): boolean {
    return checkpointSqliteWal(this.#db);
  }

  /**
   * Reconcile conversations left non-idle by an unclean daemon exit so sessions
   * and actors resume cleanly and interrupted one-shot agents fail loudly.
   */
  reconcileStaleActive(
    reason = "Recovered after daemon restart",
    updatedAt = Date.now(),
  ): { recoveredSessions: number; recoveredActors: number; failedAgents: number } {
    return this.#transaction(() => {
      const recoveredSessions = Number(
        this.#db
          .prepare(
            "UPDATE conversations SET status = 'idle', last_error = ?, updated_at = ? WHERE kind = 'session' AND status IN ('running', 'waiting', 'sleeping')",
          )
          .run(reason, updatedAt).changes ?? 0,
      );
      const recoveredActors = Number(
        this.#db
          .prepare(
            "UPDATE conversations SET status = 'idle', last_error = ?, updated_at = ? WHERE kind = 'actor' AND status IN ('running', 'waiting', 'sleeping')",
          )
          .run(reason, updatedAt).changes ?? 0,
      );
      const failedAgents = Number(
        this.#db
          .prepare(
            "UPDATE conversations SET status = 'failed', last_error = ?, updated_at = ? WHERE kind = 'agent' AND status IN ('running', 'waiting', 'sleeping')",
          )
          .run(reason, updatedAt).changes ?? 0,
      );
      return { recoveredSessions, recoveredActors, failedAgents };
    });
  }

  countActiveByRoot(rootId: string, kind: DaemonConversationKind = "agent"): number {
    const row = this.#db
      .prepare(
        "SELECT COUNT(*) as cnt FROM conversations WHERE root_id = ? AND kind = ? AND status IN ('running', 'waiting', 'sleeping', 'idle')",
      )
      .get(rootId, kind) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  sumCostByRoot(rootId: string): number {
    const rows = this.#db
      .prepare("SELECT usage_json FROM conversations WHERE root_id = ?")
      .all(rootId) as unknown as Array<{ usage_json: string }>;
    let total = 0;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.usage_json) as { cost?: unknown };
        if (typeof parsed.cost === "number" && Number.isFinite(parsed.cost)) {
          total += parsed.cost;
        }
      } catch {
        // Ignore malformed usage JSON.
      }
    }
    return total;
  }

  totalCount(): number {
    const row = this.#db.prepare("SELECT COUNT(*) as cnt FROM conversations").get() as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  remove(id: string): boolean {
    const res = this.#db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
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
