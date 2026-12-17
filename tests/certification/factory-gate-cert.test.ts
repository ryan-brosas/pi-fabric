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
] as const;

describe("Wave 1 and Wave 2 factory gate certification harness", () => {
  it("passes every runtime gate, breaker, sandbox, oracle, and speculative merge check", async () => {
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

    expect(["bwrap", "sandbox-exec", "env-only", "off"]).toContain(
      report.evidence.sandbox.measuredBackend,
    );
    expect(formatFactoryGateHumanReport(report)).toContain("PASS");
  });
});
