import { describe, expect, it } from "vitest";
// @ts-expect-error Certification runner is ESM JavaScript executed by Bun/Vitest directly against src/.
import { formatFactoryGateHumanReport, runFactoryGateCert } from "../../scripts/certification/run-factory-gate-cert.mjs";

const EXPECTED_CHECK_IDS = [
  "oracle.tampering-detected",
  "oracle.clean-commit-allowed",
  "sandbox.env-secret-stripped",
  "sandbox.explicit-unavailable-fail-closed",
  "breaker.spend-cap-and-override-clamped",
  "breaker.failure-streak-opens-and-rejects-cooldown",
  "breaker.half-open-single-probe-and-reopen",
  "breaker.half-open-probe-resets-closed",
  "worktree.post-merge-verify-fail-parks-cleanly",
  "worktree.conflict-parks-cleanly-main-intact",
  "dag.waiting-deps-promotes-and-injects-upstream",
  "dag.failure-cascades-and-subtree-retry-revives",
  "dag.cycle-rejected-and-prune-preserves-active-upstream",
  "sandbox.worktree-bwrap-tmpfs-and-git-ro-binds",
  "gc.prunes-stale-closed-breakers-and-preserves-active",
  "backpressure.rss-watermark-pauses-claims-and-recovers",
  "dag.worktree-chaining-inherits-upstream-commit",
  "merge.auto-rebase-lands-disjoint-and-aborts-conflict",
  "learning.verify-failure-records-structured-observation",
  "events.factory-lifecycle-dispatches-actor-with-loop-guard",
  "resume.pipeline-checkpoint-resumes-after-crash-without-reset",
  "proofs.wave6-verified-kernels-enforce-hysteresis-breaker-rebase-cascade",
  "ops.operator-control-plane-events-decisions-and-actor-toggle",
] as const;

describe("Wave 1-6 factory gate certification harness", () => {
  it("passes every runtime gate, breaker, sandbox, oracle, speculative merge, event, resume, kernel, and control-plane check", async () => {
    const report = await runFactoryGateCert();

    expect(report.kind).toBe("pi-fabric.factory-gate-certification");
    expect(report.version).toBe(1);
    expect(report.evaluation.passed).toBe(true);
    expect(report.evaluation.failed).toEqual([]);

    const checkIds = report.evaluation.checks.map((entry: { id: string }) => entry.id);
    for (const expectedId of EXPECTED_CHECK_IDS) {
      expect(checkIds).toContain(expectedId);
    }

    const hasExplicitBwrapCheck =
      checkIds.includes("sandbox.explicit-bwrap-live") ||
      checkIds.includes("sandbox.explicit-bwrap-fail-closed");
    expect(hasExplicitBwrapCheck).toBe(true);

    const hasShardSandboxCheck =
      checkIds.includes("sandbox.daemon-shard-bwrap-enforces-ro-and-strips-secrets") ||
      checkIds.includes("sandbox.daemon-shard-bwrap-fail-closed");
    expect(hasShardSandboxCheck).toBe(true);
    expect(checkIds).toHaveLength(25);
    expect(report.evaluation.checks.filter((entry: { passed: boolean }) => !entry.passed)).toEqual([]);

    expect(["bwrap", "sandbox-exec", "env-only", "off"]).toContain(
      report.evidence.sandbox.measuredBackend,
    );
    expect(formatFactoryGateHumanReport(report)).toContain("PASS");
  }, 30_000);
});
