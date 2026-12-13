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

export interface MemoryFtsIndex {
  readonly dbPath: string;
  syncShards(shards: readonly Shard[]): void;
  search(query: string, limit?: number, match?: MemoryQueryMatch): FtsRankedEntry[];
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
       ORDER BY rank ASC, CAST(entry_index AS INTEGER) ASC
       LIMIT ?`,
    );
  }

  syncShards(shards: readonly Shard[]): void {
    if (shards.length === 0) return;
    this.db.exec("BEGIN");
    try {
      for (const shard of shards) {
        const existing = this.#selectSessionHash.get(shard.sessionFile) as
          | { source_hash?: unknown }
          | undefined;
        if (existing?.source_hash === shard.sourceHash) continue;
        this.#deleteSessionEntries.run(shard.sessionFile);
        this.#upsertSession.run(
          shard.sessionFile,
          shard.sessionId,
          shard.sourceHash,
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
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure after primary error.
      }
      throw error;
    }
  }

  search(query: string, limit = 50, match: MemoryQueryMatch = "any"): FtsRankedEntry[] {
    const matchExpr = buildFtsMatchQuery(query, match);
    if (!matchExpr) return [];
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.#searchEntries.all(matchExpr, safeLimit) as Array<{
      session_file: unknown;
      entry_index: unknown;
      rank: unknown;
    }>;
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

export const openMemoryFtsIndex = async (
  indexDir: string,
): Promise<MemoryFtsIndex | undefined> => {
  const ftsDir = path.join(indexDir, "fts");
  const dbPath = path.join(ftsDir, "index.sqlite");
  let db: DatabaseSync | undefined;
  try {
    const sqlite = await import("node:sqlite");
    fs.mkdirSync(ftsDir, { recursive: true });
    db = new sqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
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
