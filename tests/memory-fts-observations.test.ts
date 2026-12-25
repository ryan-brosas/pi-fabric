import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_FABRIC_CONFIG, normalizeFabricConfig } from "../src/config.js";
import type { DigestShard, Shard } from "../src/memory/index.js";
import {
  appendObservation,
  listObservations,
  MAX_OBSERVATION_TAGS,
  recordAutoObservation,
  supersedeObservation,
} from "../src/memory/observations.js";
import { FABRIC_BUILTIN_READ_REFS } from "../src/core/host-policy.js";
import { searchMemoryIndex } from "../src/memory/search.js";
import { closePooledMemoryFtsIndexes, fuseRrfRankings, openMemoryFtsIndex } from "../src/memory/sqlite-fts.js";
import { memoryActionSchemas, MemoryProvider } from "../src/providers/memory-provider.js";
import type { FabricInvocationContext } from "../src/protocol.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  closePooledMemoryFtsIndexes();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const makeShard = (sessionFile: string, sourceHash: string, texts: string[]): Shard => {
  const sessionId = path.basename(sessionFile, ".jsonl");
  return {
    cacheVersion: 6,
    kind: "shard",
    sourceHash,
    lineageFingerprint: "a".repeat(64),
    branches: "active",
    policy: "default",
    sessionId,
    sessionFile,
    mtime: 1_700_000_000_000,
    size: 512,
    cacheBytes: 512,
    cacheSourceRatio: 1,
    totalEntryCount: texts.length,
    indexCoverage: { complete: true, reasons: [] },
    entries: texts.map((text, index) => ({
      sessionFile,
      sessionId,
      index,
      entryId: `e${index}`,
      parentId: index === 0 ? null : `e${index - 1}`,
      type: "message",
      role: "user",
      toolName: null,
      timestamp: 1_700_000_000_000 + index * 1000,
      text,
      isError: false,
      truncated: false,
    })),
  };
};

describe("pi-recall search parity fixes in src/memory/search.ts", () => {
  it("retains cold digests on phrase queries when a term is a substring of a longer token", async () => {
    const digest: DigestShard = {
      cacheVersion: 6,
      kind: "digest",
      sourceHash: "b".repeat(64),
      lineageFingerprint: "c".repeat(64),
      branches: "active",
      policy: "default",
      sessionId: "cold-1",
      file: "/tmp/cold-1.jsonl",
      cwd: "/project",
      mtime: 1_700_000_000_000,
      size: 256,
      cacheBytes: 256,
      cacheSourceRatio: 1,
      firstTs: 1_700_000_000_000,
      lastTs: 1_700_000_001_000,
      entryCount: 3,
      filesTouched: [],
      toolHistogram: {},
      errorCount: 0,
      vocabulary: ["authentication", "token"],
      addresses: [],
      indexCoverage: { complete: true, vocabularyBytes: 32, reasons: [] },
    };

    const result = await searchMemoryIndex([], [digest], {
      query: "auth token",
      queryMode: "phrase",
      filters: {},
    });

    expect(result.digestHits).toHaveLength(1);
    expect(result.digestHits[0]!.matchedTerms).toBe(2);
    expect(result.queryCoverage.reasons).toContain("cold_phrase_requires_hydration");
  });

  it("adds cold_regex_requires_hydration when unhydrated cold digests remain in regex mode", async () => {
    const digest: DigestShard = {
      cacheVersion: 6,
      kind: "digest",
      sourceHash: "d".repeat(64),
      lineageFingerprint: "e".repeat(64),
      branches: "active",
      policy: "default",
      sessionId: "cold-regex",
      file: "/tmp/cold-regex.jsonl",
      cwd: "/project",
      mtime: 1_700_000_000_000,
      size: 256,
      cacheBytes: 256,
      cacheSourceRatio: 1,
      firstTs: 1_700_000_000_000,
      lastTs: 1_700_000_001_000,
      entryCount: 2,
      filesTouched: [],
      toolHistogram: {},
      errorCount: 0,
      vocabulary: ["error", "42"],
      addresses: [],
      indexCoverage: { complete: true, vocabularyBytes: 32, reasons: [] },
    };

    const result = await searchMemoryIndex([], [digest], {
      query: "error\\s+42",
      queryMode: "regex",
      filters: {},
    });

    expect(result.queryCoverage.complete).toBe(false);
    expect(result.queryCoverage.reasons).toContain("cold_regex_requires_hydration");
  });
});

describe("SQLite FTS5 sidecar and Reciprocal Rank Fusion", () => {
  it("computes deterministic RRF scores and deduplicates keys per ranked list", () => {
    const fused = fuseRrfRankings([
      [
        { key: "a", item: "A" },
        { key: "b", item: "B" },
        { key: "a", item: "A-dup" },
      ],
      [
        { key: "b", item: "B" },
        { key: "c", item: "C" },
        { key: "a", item: "A" },
      ],
    ]);

    expect(fused.map((entry) => entry.key)).toEqual(["b", "a", "c"]);
    expect(fused[0]!.score).toBeCloseTo(1 / 62 + 1 / 61, 8);
    expect(fused[1]!.score).toBeCloseTo(1 / 61 + 1 / 63, 8);
  });

  it("syncs shards incrementally and ranks matching entries via SQLite FTS5", async () => {
    const indexDir = makeTempDir("pi-fabric-fts-");
    const fts = await openMemoryFtsIndex(indexDir);
    if (!fts) return;

    try {
      const s1 = makeShard("/sessions/s1.jsonl", "1".repeat(64), [
        "Investigate database locking in sqlite checkpoint",
        "Unrelated formatting update",
      ]);
      const s2 = makeShard("/sessions/s2.jsonl", "2".repeat(64), [
        "Sqlite wal checkpoint compaction and sqlite index",
      ]);

      fts.syncShards([s1, s2]);
      expect(fs.existsSync(path.join(indexDir, "fts", "index.sqlite"))).toBe(true);

      const hits = fts.search("sqlite checkpoint", 10, "all");
      expect(hits.length).toBe(2);
      expect(hits.map((h) => h.sessionFile).sort()).toEqual(["/sessions/s1.jsonl", "/sessions/s2.jsonl"]);

      // Re-sync unchanged hash is a no-op; updated hash refreshes entries.
      fts.syncShards([s1]);
      const updatedS1 = makeShard("/sessions/s1.jsonl", "3".repeat(64), [
        "Refactored postgres pooling layer",
      ]);
      fts.syncShards([updatedS1]);
      expect(fts.search("checkpoint", 10, "all").map((h) => h.sessionFile)).toEqual(["/sessions/s2.jsonl"]);
      expect(fts.search("postgres", 10, "all").map((h) => h.sessionFile)).toEqual(["/sessions/s1.jsonl"]);
    } finally {
      fts.close();
    }
  });

  it("resyncs when the indexed range or branch changes without a source rewrite", async () => {
    const fts = await openMemoryFtsIndex(makeTempDir("pi-fabric-fts-range-"));
    if (!fts) throw new Error("SQLite FTS5 required");
    try {
      const shard = makeShard("history", "1".repeat(64), ["first", "second"]);
      fts.syncShards([{ ...shard, entries: shard.entries.slice(1) }]);
      fts.syncShards([shard]);
      expect(fts.search("first")).toHaveLength(1);
      const branch = makeShard("history", shard.sourceHash, ["other", "branch"]);
      fts.syncShards([{ ...branch, lineageFingerprint: "b".repeat(64) }]);
      expect(fts.search("first")).toHaveLength(0);
      expect(fts.search("branch")).toHaveLength(1);
    } finally { fts.close(); }
  });

  it.each([199, 200, 201])("filters %i eligible sessions before the SQL limit", async count => {
    const fts = await openMemoryFtsIndex(makeTempDir("pi-fabric-fts-scope-"));
    if (!fts) throw new Error("SQLite FTS5 required");
    try {
      fts.syncShards([
        makeShard("outside", "1".repeat(64), Array(65).fill("nectar")),
        makeShard("inside", "2".repeat(64), ["nectar record from here"]),
      ]);
      const sessionFiles = Array.from({ length: count }, (_, i) => i ? `other-${i}` : "inside");
      expect(fts.search("nectar", 50, "all", { sessionFiles }).map(h => h.sessionFile)).toEqual(["inside"]);
      expect(fts.search("nectar", 50, "all", { sessionFiles: [] })).toEqual([]);
    } finally { fts.close(); }
  });

  it("integrates with MemoryProvider recall only when memory.fts is true", async () => {
    expect(Object.hasOwn(DEFAULT_FABRIC_CONFIG.memory, "fts")).toBe(false);
    expect(normalizeFabricConfig({ memory: { fts: true } }).memory.fts).toBe(true);

    const root = makeTempDir("pi-fabric-recall-fts-");
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "work");
    const indexDir = path.join(root, "index");
    const sessionDir = path.join(agentDir, "sessions", "--work--");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const sessionFile = path.join(sessionDir, "2026-01-01T00-00-00-000Z_s1.jsonl");
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd }),
        JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "Fix sqlite fts5 checkpoint ranking" } }),
        JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: "Updated sqlite fts5 index" } }),
      ].join("\n") + "\n",
    );

    const ctx: FabricInvocationContext = {
      cwd,
      signal: undefined,
      parentToolCallId: "t1",
      nestedToolCallId: "n1",
      extensionContext: {} as FabricInvocationContext["extensionContext"],
      update() {},
    };

    const offProvider = new MemoryProvider({
      agentDir,
      cwd,
      sessionId: "s1",
      sessionFile,
      config: { ...DEFAULT_FABRIC_CONFIG.memory, indexDir },
    });
    const offRes = (await offProvider.invoke("recall", { query: "sqlite checkpoint", scope: "session" }, ctx)) as { hits: unknown[] };
    expect(offRes.hits.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(indexDir, "fts", "index.sqlite"))).toBe(false);

    const onProvider = new MemoryProvider({
      agentDir,
      cwd,
      sessionId: "s1",
      sessionFile,
      config: { ...DEFAULT_FABRIC_CONFIG.memory, indexDir, fts: true },
    });
    const onRes = (await onProvider.invoke("recall", { query: "sqlite checkpoint", scope: "session" }, ctx)) as { hits: unknown[] };
    expect(onRes.hits.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(indexDir, "fts", "index.sqlite"))).toBe(true);
  });
});

describe("cross-session observational and correction memory", () => {
  it("appends, filters, scores, and supersedes project and global observations via MemoryProvider", async () => {
    const root = makeTempDir("pi-fabric-obs-");
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "work");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const first = appendObservation({
      agentDir,
      cwd,
      kind: "correction",
      scope: "project",
      content: "Never use pnpm in this repo; use bun instead.",
      tags: ["package-manager", "bun"],
      sourceSessionId: "s-1",
      timestamp: 1000,
    });
    appendObservation({
      agentDir,
      cwd,
      kind: "preference",
      scope: "global",
      content: "Prefer concise diff summaries.",
      tags: ["style"],
      timestamp: 2000,
    });
    const replacement = supersedeObservation({
      agentDir,
      cwd,
      targetId: first.id,
      kind: "correction",
      scope: "project",
      content: "Use bun exclusively (never npm or pnpm) for scripts.",
      tags: ["bun"],
      timestamp: 3000,
    });

    const active = listObservations({ agentDir, cwd, query: "bun" });
    expect(active.total).toBe(1);
    expect(active.observations[0]!.id).toBe(replacement.id);

    const allWithSuperseded = listObservations({ agentDir, cwd, includeSuperseded: true });
    expect(allWithSuperseded.total).toBe(3);

    const provider = new MemoryProvider({
      agentDir,
      cwd,
      sessionId: "s-2",
      config: DEFAULT_FABRIC_CONFIG.memory,
    });
    const ctx: FabricInvocationContext = {
      cwd,
      signal: undefined,
      parentToolCallId: "t1",
      nestedToolCallId: "n1",
      extensionContext: {} as FabricInvocationContext["extensionContext"],
      update() {},
    };
    const written = (await provider.invoke(
      "observe",
      { kind: "fact", scope: "project", content: "Startup graph limit is 41 files.", tags: ["build"] },
      ctx,
    )) as { observation: { id: string; sourceSessionId?: string } };
    expect(written.observation.sourceSessionId).toBe("s-2");

    const listed = (await provider.invoke(
      "observations",
      { scope: "project", kind: "fact" },
      ctx,
    )) as { total: number; observations: Array<{ content: string }> };
    expect(listed.total).toBe(1);
    expect(listed.observations[0]!.content).toContain("41 files");
  });

  it("deduplicates and caps recordAutoObservation and surfaces matching observations in memory.recall", async () => {
    const root = makeTempDir("pi-fabric-auto-obs-");
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "work");
    const indexDir = path.join(root, "index");
    const sessionDir = path.join(agentDir, "sessions", "--work--");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const sessionFile = path.join(sessionDir, "2026-01-01T00-00-00-000Z_s1.jsonl");
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd }),
        JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "Verify typecheck rules" } }),
      ].join("\n") + "\n",
    );

    const first = recordAutoObservation({
      agentDir,
      cwd,
      kind: "fact",
      scope: "project",
      content: "  Always run   bun run typecheck after edits.  ",
      tags: ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"],
      maxActiveAuto: 2,
    });
    expect(first).toBeDefined();
    expect(first!.tags).toContain("auto");
    expect(first!.tags!.length).toBeLessThanOrEqual(MAX_OBSERVATION_TAGS);

    const dup = recordAutoObservation({
      agentDir,
      cwd,
      kind: "fact",
      scope: "project",
      content: "always run bun run typecheck after edits.",
      maxActiveAuto: 2,
    });
    expect(dup).toBeUndefined();

    const second = recordAutoObservation({
      agentDir,
      cwd,
      kind: "pattern",
      scope: "project",
      content: "Keep compaction summaries deterministic.",
      maxActiveAuto: 2,
    });
    expect(second).toBeDefined();

    const third = recordAutoObservation({
      agentDir,
      cwd,
      kind: "fact",
      scope: "project",
      content: "Third auto observation exceeds cap.",
      maxActiveAuto: 2,
    });
    expect(third).toBeUndefined();

    expect(FABRIC_BUILTIN_READ_REFS.has("memory.observations")).toBe(true);
    expect(memoryActionSchemas.observe.inputSchema).toBeDefined();
    expect(memoryActionSchemas.observations.inputSchema).toBeDefined();

    const provider = new MemoryProvider({
      agentDir,
      cwd,
      sessionId: "s1",
      sessionFile,
      config: { ...DEFAULT_FABRIC_CONFIG.memory, indexDir },
    });
    const ctx: FabricInvocationContext = {
      cwd,
      signal: undefined,
      parentToolCallId: "t1",
      nestedToolCallId: "n1",
      extensionContext: {} as FabricInvocationContext["extensionContext"],
      update() {},
    };
    const recalled = (await provider.invoke("recall", { query: "typecheck", scope: "session" }, ctx)) as {
      hits: unknown[];
      observations?: Array<{ content: string }>;
    };
    expect(recalled.hits.length).toBeGreaterThan(0);
    expect(recalled.observations).toHaveLength(1);
    expect(recalled.observations![0]!.content).toContain("bun run typecheck");

    const recalledNoMatch = (await provider.invoke("recall", { query: "nonexistenttokenxyz", scope: "session" }, ctx)) as {
      observations?: unknown[];
    };
    expect(recalledNoMatch.observations).toBeUndefined();
  });
});
