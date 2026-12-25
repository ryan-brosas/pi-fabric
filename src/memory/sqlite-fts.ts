import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Shard } from "./index.js";
import { tokenizeLexical, type MemoryQueryMatch } from "./tokenize.js";

interface FtsRankedEntry {
  sessionFile: string;
  entryIndex: number;
  rank: number;
}

interface FtsSearchFilters {
  role?: string;
  tool?: string;
  ref?: string;
  sessionFiles?: readonly string[];
  entries?: readonly (readonly [string, number])[];
  corpus?: readonly Shard[];
}

export interface MemoryFtsIndex {
  readonly dbPath: string;
  syncShards(shards: readonly Shard[]): void;
  search(
    query: string,
    limit?: number,
    match?: MemoryQueryMatch,
    filters?: FtsSearchFilters,
  ): FtsRankedEntry[];
  close(): void;
}

export interface RrfScoredItem<T> {
  key: string;
  item: T;
  score: number;
}

/**
 * Deterministic Reciprocal Rank Fusion over one or more ordered candidate lists.
 * Deduplicates duplicate keys within each list by keeping the earliest rank.
 */
export const fuseRrfRankings = <T>(
  lists: ReadonlyArray<ReadonlyArray<{ key: string; item: T }>>,
  k = 60,
): Array<RrfScoredItem<T>> => {
  const safeK = Number.isFinite(k) && k > 0 ? k : 60;
  const scores = new Map<string, { item: T; score: number; order: number }>();
  let nextOrder = 0;
  for (const list of lists) {
    const seenInList = new Set<string>();
    let rank = 0;
    for (const candidate of list) {
      if (seenInList.has(candidate.key)) continue;
      seenInList.add(candidate.key);
      const contribution = 1 / (safeK + rank + 1);
      const existing = scores.get(candidate.key);
      if (existing) {
        existing.score += contribution;
      } else {
        scores.set(candidate.key, {
          item: candidate.item,
          score: contribution,
          order: nextOrder++,
        });
      }
      rank++;
    }
  }
  return [...scores.entries()]
    .map(([key, entry]) => ({ key, item: entry.item, score: entry.score, order: entry.order }))
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.order - right.order;
    })
    .map(({ key, item, score }) => ({ key, item, score }));
};

const FTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS fts_sessions (
  session_file TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  mtime REAL NOT NULL,
  cwd TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS fts_entries USING fts5(
  entry_key UNINDEXED,
  session_file UNINDEXED,
  entry_index UNINDEXED,
  role UNINDEXED,
  tool UNINDEXED,
  ref UNINDEXED,
  text,
  tokenize='unicode61'
);
`;

const buildFtsMatchQuery = (query: string, match: MemoryQueryMatch): string | undefined => {
  const tokens = [...new Set(tokenizeLexical(query))];
  if (tokens.length === 0) return undefined;
  const quoted = tokens.map((token) => `"${token.replaceAll('"', '""')}"`);
  return quoted.join(match === "all" ? " AND " : " OR ");
};

class SqliteMemoryFtsIndex implements MemoryFtsIndex {
  readonly #selectSessionHash;
  readonly #upsertSession;
  readonly #deleteSessionEntries;
  readonly #insertEntry;
  readonly #searchEntries;

  constructor(
    readonly dbPath: string,
    private readonly db: DatabaseSync,
  ) {
    this.#selectSessionHash = db.prepare(
      "SELECT source_hash FROM fts_sessions WHERE session_file = ?",
    );
    this.#upsertSession = db.prepare(
      `INSERT INTO fts_sessions (session_file, session_id, source_hash, mtime, cwd)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_file) DO UPDATE SET
         session_id = excluded.session_id,
         source_hash = excluded.source_hash,
         mtime = excluded.mtime,
         cwd = excluded.cwd`,
    );
    this.#deleteSessionEntries = db.prepare(
      "DELETE FROM fts_entries WHERE session_file = ?",
    );
    this.#insertEntry = db.prepare(
      `INSERT INTO fts_entries (entry_key, session_file, entry_index, role, tool, ref, text)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#searchEntries = db.prepare(
      `SELECT session_file, entry_index, bm25(fts_entries) AS rank
       FROM fts_entries
       WHERE fts_entries MATCH ?
       ORDER BY rank ASC, CAST(entry_index AS INTEGER) ASC, session_file ASC
       LIMIT ?`,
    );
  }

  syncShards(shards: readonly Shard[]): void {
    if (shards.length) this.#sync(shards);
  }

  #sync(shards: readonly Shard[], rank?: () => FtsRankedEntry[]): FtsRankedEntry[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (rank) {
        // BM25 reads table-wide statistics even with a WHERE filter. Keep only this
        // recall's corpus, and rank in the same transaction so another worker can't change it.
        const removed = this.db.prepare(
          "DELETE FROM fts_sessions WHERE session_file NOT IN (SELECT value FROM json_each(?))",
        ).run(JSON.stringify(shards.map(shard => shard.sessionFile)));
        if (removed.changes) {
          this.db.exec("DELETE FROM fts_entries WHERE session_file NOT IN (SELECT session_file FROM fts_sessions)");
        }
      }
      for (const shard of shards) {
        const existing = this.#selectSessionHash.get(shard.sessionFile) as
          | { source_hash?: unknown }
          | undefined;
        // The same file can be normalized for a different live leaf, privacy policy or entry range.
        const indexedSource = JSON.stringify([
          shard.sourceHash, shard.lineageFingerprint, shard.policy,
          shard.entries[0]?.index, shard.entries.at(-1)?.index, shard.entries.length,
        ]);
        if (existing?.source_hash === indexedSource) continue;
        this.#deleteSessionEntries.run(shard.sessionFile);
        this.#upsertSession.run(
          shard.sessionFile,
          shard.sessionId,
          indexedSource,
          shard.mtime,
          "",
        );
        for (const entry of shard.entries) {
          if (!entry.text) continue;
          this.#insertEntry.run(
            `${shard.sessionFile}\0${entry.index}`,
            shard.sessionFile,
            entry.index,
            entry.role ?? "",
            entry.toolName ?? "",
            entry.ref ?? "",
            entry.text,
          );
        }
      }
      const hits = rank?.() ?? [];
      this.db.exec("COMMIT");
      return hits;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure after primary error.
      }
      throw error;
    }
  }

  search(
    query: string,
    limit = 50,
    match: MemoryQueryMatch = "any",
    filters?: FtsSearchFilters,
  ): FtsRankedEntry[] {
    if (filters?.corpus) {
      const { corpus, ...eligible } = filters;
      return this.#sync(corpus, () => this.search(query, limit, match, eligible));
    }
    const matchExpr = buildFtsMatchQuery(query, match);
    if (!matchExpr) return [];
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    let rows: Array<{
      session_file: unknown;
      entry_index: unknown;
      rank: unknown;
    }>;
    const hasSqlFilters = Boolean(
      filters?.role !== undefined ||
        filters?.tool !== undefined ||
        filters?.ref !== undefined ||
        filters?.sessionFiles !== undefined || filters?.entries !== undefined,
    );
    if (!hasSqlFilters) {
      rows = this.#searchEntries.all(matchExpr, safeLimit) as typeof rows;
    } else {
      const clauses = ["fts_entries MATCH ?"];
      const params: Array<string | number> = [matchExpr];
      if (filters?.role !== undefined) {
        clauses.push("role = ?");
        params.push(filters.role);
      }
      if (filters?.tool !== undefined) {
        clauses.push("tool = ?");
        params.push(filters.tool);
      }
      if (filters?.ref !== undefined) {
        clauses.push("ref = ?");
        params.push(filters.ref);
      }
      if (filters?.sessionFiles) {
        clauses.push("session_file IN (SELECT value FROM json_each(?))");
        params.push(JSON.stringify(filters.sessionFiles));
      }
      if (filters?.entries) {
        clauses.push(`(session_file, CAST(entry_index AS INTEGER)) IN (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
        )`);
        params.push(JSON.stringify(filters.entries));
      }
      params.push(safeLimit);
      const stmt = this.db.prepare(
        `SELECT session_file, entry_index, bm25(fts_entries) AS rank
         FROM fts_entries
         WHERE ${clauses.join(" AND ")}
         ORDER BY rank ASC, CAST(entry_index AS INTEGER) ASC, session_file ASC
         LIMIT ?`,
      );
      rows = stmt.all(...params) as typeof rows;
    }
    const hits: FtsRankedEntry[] = [];
    for (const row of rows) {
      if (typeof row.session_file !== "string") continue;
      const entryIndex = typeof row.entry_index === "number"
        ? row.entry_index
        : Number(row.entry_index);
      const rank = typeof row.rank === "number" ? row.rank : Number(row.rank);
      if (!Number.isFinite(entryIndex) || !Number.isFinite(rank)) continue;
      hits.push({ sessionFile: row.session_file, entryIndex, rank });
    }
    return hits;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // Closing an already closed handle is harmless.
    }
  }
}

const MAX_POOLED_FTS_HANDLES = 8;
const FTS_POOL_IDLE_MS = 15_000;

interface PooledFtsEntry {
  key: string;
  index: SqliteMemoryFtsIndex;
  wrapper: MemoryFtsIndex;
  ino: number | undefined;
  timer: ReturnType<typeof setTimeout>;
}

const ftsPool = new Map<string, PooledFtsEntry>();

const statIno = (dbPath: string): number | undefined => {
  try {
    return fs.statSync(dbPath).ino;
  } catch {
    return undefined;
  }
};

const evictPooledFtsEntry = (key: string): void => {
  const existing = ftsPool.get(key);
  if (!existing) return;
  ftsPool.delete(key);
  clearTimeout(existing.timer);
  existing.index.close();
};

const schedulePoolIdleEviction = (entry: PooledFtsEntry): void => {
  clearTimeout(entry.timer);
  const timer = setTimeout(() => {
    if (ftsPool.get(entry.key) === entry) evictPooledFtsEntry(entry.key);
  }, FTS_POOL_IDLE_MS);
  timer.unref?.();
  entry.timer = timer;
};

const openRawSqliteMemoryFtsIndex = async (
  indexDir: string,
): Promise<SqliteMemoryFtsIndex | undefined> => {
  const ftsDir = path.join(indexDir, "fts");
  const dbPath = path.join(ftsDir, "index.sqlite");
  let db: DatabaseSync | undefined;
  try {
    const sqlite = await import("node:sqlite");
    fs.mkdirSync(ftsDir, { recursive: true });
    db = new sqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 1000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    db.exec(FTS_SCHEMA_SQL);
    return new SqliteMemoryFtsIndex(dbPath, db);
  } catch {
    try {
      db?.close();
    } catch {
      // Ignore close failure during fallback.
    }
    return undefined;
  }
};

export const openMemoryFtsIndex = async (
  indexDir: string,
): Promise<MemoryFtsIndex | undefined> => openRawSqliteMemoryFtsIndex(indexDir);

let registeredBeforeExit = false;

export const acquirePooledMemoryFtsIndex = async (
  indexDir: string,
): Promise<MemoryFtsIndex | undefined> => {
  if (!registeredBeforeExit) {
    registeredBeforeExit = true;
    process.once("beforeExit", closePooledMemoryFtsIndexes);
  }
  const key = path.resolve(indexDir, "fts", "index.sqlite");
  const existing = ftsPool.get(key);
  if (existing) {
    const currentIno = statIno(key);
    if (currentIno !== undefined && currentIno === existing.ino) {
      ftsPool.delete(key);
      ftsPool.set(key, existing);
      schedulePoolIdleEviction(existing);
      return existing.wrapper;
    }
    evictPooledFtsEntry(key);
  }
  const index = await openRawSqliteMemoryFtsIndex(indexDir);
  if (!index) return undefined;
  const entry: PooledFtsEntry = {
    key,
    index,
    wrapper: {
      dbPath: index.dbPath,
      syncShards: (shards) => index.syncShards(shards),
      search: (query, limit, match, filters) => index.search(query, limit, match, filters),
      close: () => {
        // Pooled handles stay open until idle eviction or directory replacement.
      },
    },
    ino: statIno(key),
    timer: undefined as unknown as ReturnType<typeof setTimeout>,
  };
  schedulePoolIdleEviction(entry);
  ftsPool.set(key, entry);
  while (ftsPool.size > MAX_POOLED_FTS_HANDLES) {
    const oldestKey = ftsPool.keys().next().value;
    if (oldestKey === undefined) break;
    evictPooledFtsEntry(oldestKey);
  }
  return entry.wrapper;
};

export const closePooledMemoryFtsIndexes = (): void => {
  for (const key of [...ftsPool.keys()]) evictPooledFtsEntry(key);
};
