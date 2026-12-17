import { describe, expect, it } from "vitest";
import {
  STAGE_ORDER,
  buildCheckpoint,
  canResumeCheckpoint,
  deserializeOracleBaseline,
  serializeOracleBaseline,
  stageAtLeast,
} from "../src/daemon/pipeline-checkpoint.js";
import type { CodingPipelineCheckpointStage, DaemonFactoryJobCheckpoint } from "../src/daemon/protocol.js";
import type { OracleBaselineSnapshot } from "../src/agents/coding-pipeline.js";

const base = (over: Partial<DaemonFactoryJobCheckpoint> = {}): DaemonFactoryJobCheckpoint => ({
  version: 1,
  resumable: true,
  attempt: 1,
  stage: "initial_turn_done",
  conversationId: "conv-1",
  updatedAt: 100,
  ...over,
});

describe("pipeline checkpoint helpers", () => {
  it("orders stages", () => {
    expect(STAGE_ORDER).toEqual([
      "worktree_ready",
      "initial_turn_done",
      "verify_repair",
      "committed",
      "merged",
    ]);
  });

  it.each(
    STAGE_ORDER.flatMap((stage, i) =>
      STAGE_ORDER.map((min, j) => [stage, min, i >= j] as const),
    ),
  )("stageAtLeast(%s, %s) = %s", (stage, min, expected) => {
    expect(stageAtLeast(stage, min)).toBe(expected);
  });

  it("stageAtLeast rejects unknown stages", () => {
    expect(stageAtLeast("bogus" as CodingPipelineCheckpointStage, "worktree_ready")).toBe(false);
    expect(stageAtLeast("merged", "bogus" as CodingPipelineCheckpointStage)).toBe(false);
  });

  it.each([
    ["resumable, matching, worktree present", base(), { worktreeExists: true, conversationId: "conv-1" }, true],
    ["undefined checkpoint", undefined, { worktreeExists: true, conversationId: "conv-1" }, false],
    ["not resumable", base({ resumable: false }), { worktreeExists: true, conversationId: "conv-1" }, false],
    [
      "version mismatch",
      { ...base(), version: 2 } as unknown as DaemonFactoryJobCheckpoint,
      { worktreeExists: true, conversationId: "conv-1" },
      false,
    ],
    ["conversation mismatch", base(), { worktreeExists: true, conversationId: "conv-2" }, false],
    ["conversation missing", base(), { worktreeExists: true, conversationId: undefined }, false],
    ["worktree missing", base(), { worktreeExists: false, conversationId: "conv-1" }, false],
    [
      "merged with cleanedUp: true allows resume without worktree",
      base({
        stage: "merged",
        merge: { merged: true, branch: "feat", targetBranch: "main", strategy: "merge", cleanedUp: true },
      }),
      { worktreeExists: false, conversationId: "conv-1" },
      true,
    ],
    [
      "merged without cleanedUp still requires worktree",
      base({
        stage: "merged",
        merge: { merged: true, branch: "feat", targetBranch: "main", strategy: "merge", cleanedUp: false },
      }),
      { worktreeExists: false, conversationId: "conv-1" },
      false,
    ],
    [
      "unknown stage",
      base({ stage: "nope" as CodingPipelineCheckpointStage }),
      { worktreeExists: true, conversationId: "conv-1" },
      false,
    ],
  ] as const)("canResumeCheckpoint: %s", (_name, checkpoint, ctx, expected) => {
    expect(canResumeCheckpoint(checkpoint, ctx)).toBe(expected);
  });

  it("round-trips a git oracle baseline through JSON", () => {
    const baseline: OracleBaselineSnapshot = {
      cwd: "/w",
      isGitRepo: true,
      headSha: "abc123",
      capturedAt: 42,
      files: {},
    };
    const json = JSON.parse(JSON.stringify(serializeOracleBaseline(baseline)));
    expect(deserializeOracleBaseline(json)).toEqual(baseline);
  });

  it("round-trips a non-git baseline with file hashes", () => {
    const baseline: OracleBaselineSnapshot = {
      cwd: "/w",
      isGitRepo: false,
      capturedAt: 7,
      files: { "tests/b.test.ts": "bb", "tests/a.test.ts": "aa" },
    };
    const json = JSON.parse(JSON.stringify(serializeOracleBaseline(baseline)));
    expect(deserializeOracleBaseline(json)).toEqual(baseline);
    expect(Object.keys(json.files)).toEqual(["tests/a.test.ts", "tests/b.test.ts"]);
  });

  it("normalizes Map and Buffer file hashes into JSON-safe strings", () => {
    const exotic = {
      cwd: "/w",
      isGitRepo: false,
      capturedAt: 1,
      files: new Map<string, unknown>([
        ["a.test.ts", Buffer.from([0xde, 0xad])],
        ["b.test.ts", "plain"],
      ]),
    } as unknown as OracleBaselineSnapshot;
    const json = JSON.parse(JSON.stringify(serializeOracleBaseline(exotic)));
    expect(deserializeOracleBaseline(json)?.files).toEqual({
      "a.test.ts": "dead",
      "b.test.ts": "plain",
    });
  });

  it("serialize passes undefined through and deserialize fails closed on junk", () => {
    expect(serializeOracleBaseline(undefined)).toBeUndefined();
    for (const junk of [undefined, null, 3, "x", [], {}, { cwd: "/w" }, { cwd: "/w", isGitRepo: true, capturedAt: "1" }]) {
      expect(deserializeOracleBaseline(junk)).toBeUndefined();
    }
  });

  describe("buildCheckpoint", () => {
    it("fills version, attempt, updatedAt on first checkpoint", () => {
      const cp = buildCheckpoint(undefined, { stage: "worktree_ready", conversationId: "c" }, () => 5);
      expect(cp).toEqual({
        version: 1,
        resumable: false,
        attempt: 0,
        stage: "worktree_ready",
        conversationId: "c",
        updatedAt: 5,
      });
    });

    it("keeps earlier fields and advances stage", () => {
      const prev = base({ stage: "worktree_ready", worktreeSetupDone: true, attempt: 2 });
      const cp = buildCheckpoint(prev, { stage: "verify_repair", verify: { phase: "Repairing", fixRounds: 1, attempts: [] } }, () => 9);
      expect(cp).toMatchObject({
        stage: "verify_repair",
        worktreeSetupDone: true,
        attempt: 2,
        conversationId: "conv-1",
        resumable: true,
        updatedAt: 9,
        verify: { phase: "Repairing", fixRounds: 1 },
      });
    });

    it.each(STAGE_ORDER.flatMap((from, i) => STAGE_ORDER.slice(0, i).map((to) => [from, to] as const)))(
      "never moves stage backwards (%s -> %s)",
      (from, to) => {
        const cp = buildCheckpoint(base({ stage: from }), { stage: to, attempt: 3 });
        expect(cp.stage).toBe(from);
        expect(cp.attempt).toBe(3);
      },
    );

    it("ignores undefined patch values and requires stage/conversation on first call", () => {
      const prev = base({ firstTurn: { text: "hi" } });
      expect(buildCheckpoint(prev, { firstTurn: undefined, stage: undefined }).firstTurn).toEqual({ text: "hi" });
      expect(() => buildCheckpoint(undefined, { conversationId: "c" })).toThrow();
      expect(() => buildCheckpoint(undefined, { stage: "merged" })).toThrow();
    });
  });
});
