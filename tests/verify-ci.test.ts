import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
  exceedsThreshold,
  renderAuditSummaryMarkdown,
  summarizeAuditReport,
} from "../scripts/check-audit-summary.mjs";
import {
  compareRatchet,
  extractKnipEntries,
  formatGithubAnnotation,
} from "../scripts/check-dead-exports-ratchet.mjs";
import { checkNativeRust } from "../scripts/check-native-rust.mjs";

type WorkflowStep = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  "continue-on-error"?: boolean;
  with?: Record<string, unknown>;
};

type WorkflowJob = {
  name?: string;
  "runs-on"?: string;
  steps?: WorkflowStep[];
};

type WorkflowDoc = {
  name?: string;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: string | boolean };
  jobs: Record<string, WorkflowJob>;
};

const root = new URL("../", import.meta.url);
const verifyWorkflow = parse(
  fs.readFileSync(new URL(".github/workflows/verify.yml", root), "utf8"),
) as WorkflowDoc;

describe("CI verify workflow", () => {
  it("uses least-privilege permissions and PR-only concurrency cancellation", () => {
    expect(verifyWorkflow.permissions).toEqual({ contents: "read" });
    expect(verifyWorkflow.concurrency?.group).toContain("github.event.pull_request.number");
    expect(verifyWorkflow.concurrency?.group).toContain("github.run_id");
    expect(verifyWorkflow.concurrency?.["cancel-in-progress"]).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
  });

  it("enforces oxlint, build, lazy graph, structural knip, and dead-export ratchet in lint job", () => {
    const steps = verifyWorkflow.jobs.lint?.steps ?? [];
    const commands = steps.map((step) => step.run ?? "");
    expect(commands).toContain("bun run lint:ci");
    expect(commands).toContain("bun run build");
    expect(commands).toContain("bun run assert:lazy-graph");
    expect(commands).toContain("bun run lint:dead:structural");
    expect(commands).toContain("bun run lint:dead:ratchet");

    const buildIdx = commands.indexOf("bun run build");
    expect(commands.indexOf("bun run assert:lazy-graph")).toBeGreaterThan(buildIdx);
    expect(commands.indexOf("bun run lint:dead:structural")).toBeGreaterThan(buildIdx);

    const summaryStep = steps.find((step) => step.run?.includes("GITHUB_STEP_SUMMARY"));
    expect(summaryStep?.if).toBe("always()");
  });

  it("runs pinned locked Rust checks and writes a summary", () => {
    const steps = verifyWorkflow.jobs.native?.steps ?? [];
    expect(steps.some((step) => step.uses === "dtolnay/rust-toolchain@1.101.0")).toBe(true);
    expect(steps.some((step) => step.run === "node scripts/check-native-rust.mjs")).toBe(true);
    const pkg = JSON.parse(fs.readFileSync(new URL("package.json", root), "utf8"));
    expect(pkg.scripts["lint:native"]).toBe("node scripts/check-native-rust.mjs");
    expect(pkg.files.filter((file: string) => file.startsWith("native/"))).toEqual([
      "native/Cargo.toml", "native/Cargo.lock", "native/src/",
    ]);
    const summaryStep = steps.find((step) => step.run?.includes("GITHUB_STEP_SUMMARY"));
    expect(summaryStep?.if).toBe("always()");
  });

  it("pins actionlint and gitleaks with sha256sum and scans workflows, working tree, and git range", () => {
    const steps = verifyWorkflow.jobs.hygiene?.steps ?? [];
    const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["fetch-depth"]).toBe(0);

    const installer = steps.find((step) => step.run?.includes("actionlint.tar.gz"));
    expect(installer?.run).toContain("sha256sum -c -");
    expect(installer?.run).toContain("gitleaks.tar.gz");

    const actionlintStep = steps.find((step) => step.id === "actionlint");
    expect(actionlintStep?.run).toContain("actionlint");

    const dirScan = steps.find((step) => step.id === "gitleaks_dir");
    expect(dirScan?.run).toContain("--redact");
    expect(dirScan?.run).toContain("--config .gitleaks.toml");

    const gitScan = steps.find((step) => step.id === "gitleaks_git");
    expect(gitScan?.run).toContain("gitleaks git");
    expect(gitScan?.run).toContain("--redact");
    expect(gitScan?.run).toContain("--config .gitleaks.toml");

    const summaryStep = steps.find((step) => step.run?.includes("GITHUB_STEP_SUMMARY"));
    expect(summaryStep?.if).toBe("always()");
  });

  it("runs advisory dependency review on PRs and bun audit summary", () => {
    const steps = verifyWorkflow.jobs.security?.steps ?? [];
    const depReview = steps.find((step) => step.uses?.startsWith("actions/dependency-review-action@"));
    expect(depReview?.if).toBe("github.event_name == 'pull_request'");
    expect(depReview?.["continue-on-error"]).toBe(true);
    expect(steps.some((step) => step.run === "bun run audit:summary")).toBe(true);
  });

  it("keeps knip.baseline.json sorted, unique, and count-consistent", () => {
    const baseline = JSON.parse(
      fs.readFileSync(new URL("knip.baseline.json", root), "utf8"),
    ) as { version: number; count: number; entries: string[] };
    expect(baseline.version).toBe(1);
    expect(Array.isArray(baseline.entries)).toBe(true);
    expect(baseline.count).toBe(baseline.entries.length);
    expect([...new Set(baseline.entries)].sort()).toEqual(baseline.entries);
  });
});

describe("dead-export ratchet helpers", () => {
  it("normalizes exports, types, and duplicate groups independent of line numbers", () => {
    const { keys, byKey } = extractKnipEntries({
      issues: [
        {
          file: "src\\core\\demo.ts",
          exports: [{ name: "unusedFn", line: 12, col: 14 }],
          types: [{ name: "UnusedType", line: 3, col: 13 }],
          duplicates: [[{ name: "b", line: 20, col: 1 }, { name: "a", line: 10, col: 1 }]],
        },
      ],
    });
    expect(keys).toEqual([
      "duplicate:src/core/demo.ts:a|b",
      "export:src/core/demo.ts:unusedFn",
      "type:src/core/demo.ts:UnusedType",
    ]);
    expect(byKey.get("export:src/core/demo.ts:unusedFn")).toEqual({
      kind: "export",
      file: "src/core/demo.ts",
      name: "unusedFn",
      line: 12,
      col: 14,
    });
  });

  it("rejects malformed knip reports", () => {
    expect(() => extractKnipEntries(null)).toThrow(/missing `issues` array/i);
  });

  it("flags added dead exports and allows resolved ones", () => {
    const diff = compareRatchet(
      ["export:src/a.ts:kept", "export:src/b.ts:brandNew"],
      ["export:src/a.ts:kept", "export:src/c.ts:removed"],
    );
    expect(diff.added).toEqual(["export:src/b.ts:brandNew"]);
    expect(diff.resolved).toEqual(["export:src/c.ts:removed"]);
  });

  it("formats GitHub inline error annotations safely", () => {
    const line = formatGithubAnnotation({
      kind: "export",
      file: "src/foo.ts",
      name: "bar",
      line: 42,
      col: 14,
    });
    expect(line).toMatch(/^::error file=src\/foo\.ts,line=42,col=14,title=knip dead-export ratchet::/);
    expect(line).toContain("`bar`");
  });
});

describe("native Rust checks", () => {
  it("runs locked checks and tests for all native crate targets with warnings denied", () => {
    const run = vi.fn().mockReturnValue({ status: 0 });
    checkNativeRust(run);
    expect(run).toHaveBeenCalledTimes(2);
    for (const [index, command] of ["check", "test"].entries()) {
      expect(run.mock.calls[index]?.[0]).toBe("cargo");
      expect(run.mock.calls[index]?.[1]).toEqual([
        command, "--locked", "--all-targets", "--manifest-path", "native/Cargo.toml",
      ]);
      expect(run.mock.calls[index]?.[2]).toMatchObject({
        stdio: "inherit", env: { RUSTFLAGS: expect.stringContaining("-Dwarnings") },
      });
    }
  });

  it.each([1, null])("fails closed for unsuccessful Cargo status %s", (status) => {
    const run = vi.fn().mockReturnValue({ status });
    expect(() => checkNativeRust(run)).toThrow(/cargo check failed/);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("fails when Cargo is absent and when native tests fail", () => {
    expect(() => checkNativeRust(vi.fn().mockReturnValue({ error: new Error("ENOENT") }))).toThrow("ENOENT");
    const run = vi.fn().mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 1 });
    expect(() => checkNativeRust(run)).toThrow(/cargo test failed/);
  });
});

describe("Rust release prerequisites", () => {
  it("retains the fork release guard, hosted runner, dry-run and root-only package scope", () => {
    const publish = parse(fs.readFileSync(new URL(".github/workflows/publish.yml", root), "utf8"));
    const job = publish.jobs.publish;
    expect(Object.keys(publish.jobs)).toEqual(["publish"]);
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job.if).toBe("github.repository == 'fabric-runtime/pi-fabric' || (github.event_name == 'workflow_dispatch' && inputs.dry_run)");
    expect(publish.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(publish.concurrency).toEqual({ group: "publish", "cancel-in-progress": false });
    expect(publish.on.push.paths).toEqual(["package.json"]);
    const steps = job.steps as Array<WorkflowStep & { env?: Record<string, string> }>;
    const release = steps.findIndex((step) => step.id === "release");
    for (const action of ["dtolnay/rust-toolchain@1.101.0", "messense/setup-cargo-portable@a5d27f52155066817f33984aeae56dbe3a4477b4"]) {
      const index = steps.findIndex((step) => step.uses === action);
      expect(index).toBeGreaterThan(release);
      expect(steps[index]?.if).toBe("steps.release.outputs.mode != 'skip'");
      expect(String(steps[index]?.with?.targets).split(",")).toEqual([
        "aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-unknown-linux-musl",
        "aarch64-unknown-linux-musl", "x86_64-pc-windows-gnullvm", "aarch64-pc-windows-gnullvm",
      ]);
    }
    expect(steps.find((step) => step.uses === "messense/setup-cargo-portable@a5d27f52155066817f33984aeae56dbe3a4477b4")?.with?.prepare).toBe("true");
    expect(steps.find((step) => step.name === "Pack")?.env?.PI_FABRIC_REQUIRE_NATIVE_ALL).toBe("1");
    expect(steps.find((step) => step.name === "Publish")?.run).toContain('if [ "$MODE" = "dry-run" ]');
    expect(steps.find((step) => step.name === "Publish")?.run).toContain("--provenance");
    for (const step of steps) {
      expect(step.run ?? "").not.toContain("packages/pi-recall");
      expect(step.uses ?? "").not.toContain("setup-zig");
    }
  });
});

describe("dependency audit summary helpers", () => {
  it("deduplicates advisories, counts severities, and renders Markdown summary", () => {
    const summary = summarizeAuditReport({
      alpha: [
        { id: 1, url: "https://example.test/1", title: "Critical bug", severity: "critical", vulnerable_versions: "<1.0.0" },
        { id: 1, url: "https://example.test/1", title: "Critical bug", severity: "critical", vulnerable_versions: "<1.0.0" },
      ],
      beta: [
        { id: 2, url: "https://example.test/2", title: "High | bug", severity: "high", vulnerable_versions: "<2.0.0" },
        { id: 3, url: "https://example.test/3", title: "Mod bug", severity: "moderate", vulnerable_versions: "<2.0.0" },
      ],
    });

    expect(summary.total).toBe(3);
    expect(summary.counts).toEqual({ critical: 1, high: 1, moderate: 1, low: 0, other: 0 });
    expect(summary.items[0]?.severity).toBe("critical");

    const md = renderAuditSummaryMarkdown(summary, "Advisory");
    expect(md).toContain("| Critical | 1 |");
    expect(md).toContain("High \\| bug");
    expect(exceedsThreshold(summary.counts, "critical")).toBe(true);
    expect(exceedsThreshold({ critical: 0, high: 0, moderate: 1, low: 0, other: 0 }, "high")).toBe(false);
    expect(() => exceedsThreshold(summary.counts, "bogus")).toThrow(/Invalid --fail-on/);
  });
});
