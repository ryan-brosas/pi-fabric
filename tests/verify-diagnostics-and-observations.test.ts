import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractVerifyDiagnostics,
  formatVerifyRepairPrompt,
  normalizeAutoMergeConfig,
  recordPipelineObservations,
  runVerifyFixLoop,
} from "../src/agents/coding-pipeline.js";
import { createDaemonMemoryProvider } from "../src/daemon/memory-bridge.js";
import { formatDaemonObservationsSection } from "../src/daemon/observations-section.js";
import { createDaemonPolicyExtension, FabricMetaDoc } from "../src/daemon/policy-extension.js";
import { appendObservation, listObservations } from "../src/memory/observations.js";
import type { CodingPipelineVerifyAttempt } from "../src/core/verify-types.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const failedAttempt = (outputTail: string, extra: Partial<CodingPipelineVerifyAttempt> = {}): CodingPipelineVerifyAttempt => ({
  round: 1,
  command: "bun run typecheck",
  exitCode: 2,
  passed: false,
  durationMs: 5,
  outputTail,
  ...extra,
});

describe("extractVerifyDiagnostics", () => {
  it("parses tsc paren and colon formats", () => {
    const out = extractVerifyDiagnostics(
      [
        "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        "src/b.ts:7:3 - error TS2304: Cannot find name 'foo'.",
        "Found 2 errors.",
      ].join("\n"),
    );
    expect(out).toEqual([
      "src/a.ts:12:5: error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/b.ts:7:3: error TS2304: Cannot find name 'foo'.",
    ]);
  });

  it("parses vitest/jest failures with locations", () => {
    const out = extractVerifyDiagnostics(
      [
        "\u001b[31m FAIL \u001b[39m tests/a.test.ts > suite > adds",
        "AssertionError: expected 1 to be 2",
        " ❯ tests/a.test.ts:10:15",
        "  ● math › subtracts",
      ].join("\n"),
    );
    expect(out[0]).toBe("tests/a.test.ts:10:15");
    expect(out).toContain("FAIL tests/a.test.ts > suite > adds");
    expect(out).toContain("AssertionError: expected 1 to be 2");
    expect(out).toContain("FAIL math › subtracts");
  });

  it("parses rustc errors joined with their location", () => {
    const out = extractVerifyDiagnostics(
      ["error[E0308]: mismatched types", " --> src/main.rs:12:5", "error: aborting due to 1 previous error"].join("\n"),
    );
    expect(out).toEqual(["src/main.rs:12:5: error[E0308]: mismatched types"]);
  });

  it("parses go build and test failures", () => {
    const out = extractVerifyDiagnostics(
      ["./main.go:12:5: undefined: foo", "--- FAIL: TestAdd (0.00s)", "    add_test.go:9: got 1, want 2"].join("\n"),
    );
    expect(out).toContain("./main.go:12:5: undefined: foo");
    expect(out).toContain("add_test.go:9: got 1, want 2");
    expect(out).toContain("--- FAIL: TestAdd (0.00s)");
  });

  it("parses pytest failures", () => {
    const out = extractVerifyDiagnostics(
      [
        "tests/test_x.py:12: AssertionError",
        "FAILED tests/test_x.py::test_a - AssertionError: assert 1 == 2",
        "FAILED tests/test_x.py::test_a - AssertionError: assert 1 == 2",
      ].join("\n"),
    );
    expect(out).toEqual([
      "tests/test_x.py:12: AssertionError",
      "FAILED tests/test_x.py::test_a - AssertionError: assert 1 == 2",
    ]);
  });

  it("parses generic path:line: error lines, dedups, caps length and count", () => {
    const long = "x".repeat(600);
    const lines = Array.from({ length: 30 }, (_, i) => `lib/mod${i}.c:${i + 1}:2: error: bad thing ${i}`);
    const out = extractVerifyDiagnostics([`lib/long.c:1: error: ${long}`, ...lines, lines[0]!].join("\n"));
    expect(out).toHaveLength(12);
    expect(out.every((d) => d.length <= 240)).toBe(true);
    expect(new Set(out).size).toBe(out.length);
    expect(extractVerifyDiagnostics(lines.join("\n"), 3)).toHaveLength(3);
    expect(extractVerifyDiagnostics("all good, nothing here")).toEqual([]);
  });
});

describe("formatVerifyRepairPrompt", () => {
  it("is unchanged without diagnostics and flags repeated ones", () => {
    const plain = formatVerifyRepairPrompt(failedAttempt("boom"), 1, 2);
    expect(plain).toContain("Output tail:\nboom");
    expect(plain).not.toContain("Diagnostics");

    const output = "src/a.ts(12,5): error TS2322: bad\nsrc/c.ts(1,1): error TS1005: new";
    const prompt = formatVerifyRepairPrompt(failedAttempt(output), 2, 3, {
      // Line numbers shift between rounds, so repeats are matched ignoring them.
      previousDiagnostics: ["src/a.ts:9:5: error TS2322: bad"],
      changedFiles: ["src/a.ts", "src/b.ts"],
    });
    expect(prompt).toContain("Diagnostics (2, 1 repeated");
    expect(prompt).toContain("src/a.ts:12:5: error TS2322: bad [REPEATED");
    expect(prompt).not.toMatch(/src\/c\.ts:1:1: error TS1005: new \[REPEATED/);
    expect(prompt).toContain("Files you changed so far: src/a.ts, src/b.ts");
    expect(prompt.indexOf("Diagnostics")).toBeLessThan(prompt.indexOf("Output tail:"));
  });

  it("stays within the prompt budget and keeps the oracle banner", () => {
    const noisy = Array.from({ length: 200 }, (_, i) => `src/f${i}.ts(${i + 1},1): error TS2322: ${"y".repeat(150)}`).join("\n");
    const prompt = formatVerifyRepairPrompt(
      failedAttempt(noisy, { oracleTampered: true, tamperedFiles: ["tests/x.test.ts"], diagnostics: extractVerifyDiagnostics(noisy) }),
      1,
      2,
      {
        previousDiagnostics: extractVerifyDiagnostics(noisy),
        changedFiles: Array.from({ length: 80 }, (_, i) => `packages/deep/path/file-${i}.ts`),
      },
    );
    expect(prompt.length).toBeLessThanOrEqual(3_000);
    expect(prompt.startsWith("ORACLE INTEGRITY VIOLATION")).toBe(true);
    expect(prompt).toContain("tests/x.test.ts");
    expect(prompt).toContain("[REPEATED");
  });
});

describe("runVerifyFixLoop diagnostics", () => {
  it("attaches diagnostics and flags repeats in the next repair prompt", async () => {
    const dir = makeTempDir("pf-diag-loop-");
    fs.writeFileSync(path.join(dir, "gate.txt"), "bad", "utf8");
    const cmd = `node -e "const fs=require('fs');if(fs.readFileSync('gate.txt','utf8').trim()==='ok')process.exit(0);console.log('src/a.ts(3,4): error TS2322: still broken');process.exit(1)"`;
    const prompts: string[] = [];
    const result = await runVerifyFixLoop({
      cwd: dir,
      config: {
        command: cmd,
        maxFixRounds: 2,
        timeoutMs: 20_000,
        maxOutputChars: 2_000,
        sandbox: "off",
        allowNetwork: false,
        protectTests: false,
      },
      requestFix: async (prompt, _attempt, round) => {
        prompts.push(prompt);
        if (round === 2) fs.writeFileSync(path.join(dir, "gate.txt"), "ok", "utf8");
        return true;
      },
    });
    expect(result.passed).toBe(true);
    expect(result.attempts[0]!.diagnostics).toEqual(["src/a.ts:3:4: error TS2322: still broken"]);
    expect(result.attempts[2]!.diagnostics).toBeUndefined();
    expect(prompts[0]).not.toContain("REPEATED");
    expect(prompts[1]).toContain("[REPEATED");
  });
});

describe("terminal verify-failed observation", () => {
  const verify = (over: Record<string, unknown> = {}) => ({
    command: "bun run typecheck",
    passed: false,
    fixRoundsUsed: 2,
    maxFixRounds: 2,
    finalPhase: "Failed" as const,
    attempts: [failedAttempt("src/a.ts(1,2): error TS2322: nope", { exitCode: 2 })],
    ...over,
  });

  it("records a bounded fact with command, exit code, rounds and diagnostics", async () => {
    const dir = makeTempDir("pf-vf-proj-");
    const agentDir = makeTempDir("pf-vf-agent-");
    const huge = Array.from({ length: 12 }, (_, i) => `src/f${i}.ts(${i + 1},1): error TS2322: ${"z".repeat(200)}`).join("\n");
    await recordPipelineObservations({
      cwd: dir,
      agentDir,
      sessionId: "s1",
      pipeline: { verify: verify({ attempts: [failedAttempt(huge)] }) as never },
    });
    const { observations } = listObservations({ agentDir, cwd: dir, scope: "project" });
    expect(observations).toHaveLength(1);
    const [obs] = observations;
    expect(obs!.kind).toBe("fact");
    expect(obs!.tags).toEqual(expect.arrayContaining(["pipeline", "verify-failed"]));
    expect(obs!.content).toContain('"bun run typecheck"');
    expect(obs!.content).toContain("exit 2");
    expect(obs!.content).toContain("2 repair round(s)");
    expect(obs!.content).toContain("src/f0.ts:1:1");
    expect(obs!.content.length).toBeLessThanOrEqual(1024);
  });

  it("skips passed and oracle-tampered verifies", async () => {
    const dir = makeTempDir("pf-vf-skip-");
    const agentDir = makeTempDir("pf-vf-skip-agent-");
    await recordPipelineObservations({ cwd: dir, agentDir, pipeline: { verify: verify({ passed: true }) as never } });
    await recordPipelineObservations({ cwd: dir, agentDir, pipeline: { verify: verify({ oracleTampered: true }) as never } });
    const kinds = listObservations({ agentDir, cwd: dir, scope: "project" }).observations.flatMap((o) => o.tags ?? []);
    expect(kinds).not.toContain("verify-failed");
  });
});

describe("autoRebase propagation", () => {
  it("defaults to true and propagates defaults and explicit input for both forms", () => {
    expect(normalizeAutoMergeConfig(true)?.autoRebase).toBe(true);
    expect(normalizeAutoMergeConfig(true, { autoRebase: false })?.autoRebase).toBe(false);
    expect(normalizeAutoMergeConfig({})?.autoRebase).toBe(true);
    expect(normalizeAutoMergeConfig({}, { autoRebase: false })?.autoRebase).toBe(false);
    expect(normalizeAutoMergeConfig({ autoRebase: true }, { autoRebase: false })?.autoRebase).toBe(true);
    expect(normalizeAutoMergeConfig({ autoRebase: false })?.autoRebase).toBe(false);
  });
});

const fakeApi = (meta: Record<string, unknown>) =>
  ({
    api: { conversationId: "conv-1", snapshot: async () => meta },
    context: { abortSignal: undefined },
  }) as never;

const baseMeta = (cwd: string, extra: Record<string, unknown> = {}) => ({
  externalId: "ext-1",
  kind: "agent",
  name: "worker",
  cwd,
  fullCodeMode: true,
  recursive: false,
  approvalMode: "allow",
  createdAt: 1,
  ...extra,
});

describe("daemon memory bridge", () => {
  it("resolves the real project root for worktree agents", async () => {
    const root = makeTempDir("pf-mb-root-");
    const worktree = makeTempDir("pf-mb-wt-");
    const agentDir = makeTempDir("pf-mb-agent-");
    const provider = createDaemonMemoryProvider({ agentDir, defaultCwd: makeTempDir("pf-mb-default-") });
    const observe = provider.actions.observe as { run: (a: never, c: never) => Promise<unknown>; repeatable?: boolean };
    const observations = provider.actions.observations as { run: (a: never, c: never) => Promise<{ observations: Array<{ content: string }> }> };
    expect(observe.repeatable).toBe(false);

    const call = fakeApi(baseMeta(worktree, { projectRoot: root }));
    await observe.run({ content: "worktree lesson", kind: "fact", scope: "project" } as never, call);
    expect(fs.existsSync(path.join(root, ".pi", "fabric", "observations.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(worktree, ".pi", "fabric", "observations.jsonl"))).toBe(false);
    const listed = await observations.run({ scope: "project" } as never, call);
    expect(listed.observations.map((o) => o.content)).toContain("worktree lesson");
  });

  it("falls back to meta.cwd then defaultCwd", async () => {
    const cwd = makeTempDir("pf-mb-cwd-");
    const fallback = makeTempDir("pf-mb-fallback-");
    const agentDir = makeTempDir("pf-mb-agent2-");
    const provider = createDaemonMemoryProvider({ agentDir, defaultCwd: fallback });
    const observe = provider.actions.observe as { run: (a: never, c: never) => Promise<unknown> };
    await observe.run({ content: "cwd lesson", scope: "project" } as never, fakeApi(baseMeta(cwd)));
    expect(fs.existsSync(path.join(cwd, ".pi", "fabric", "observations.jsonl"))).toBe(true);
    await observe.run({ content: "default lesson", scope: "project" } as never, fakeApi(baseMeta("")));
    expect(fs.existsSync(path.join(fallback, ".pi", "fabric", "observations.jsonl"))).toBe(true);
  });

  it("formats the observations section and refreshes when the store changes", () => {
    const root = makeTempDir("pf-obs-root-");
    const agentDir = makeTempDir("pf-obs-agent-");
    const input = { agentDir, cwd: path.join(root, "worktree"), projectRoot: root, maxItems: 5, maxChars: 800 };
    expect(formatDaemonObservationsSection(input)).toBeUndefined();

    appendObservation({ agentDir, cwd: root, kind: "correction", scope: "project", content: "Never edit generated files" });
    const first = formatDaemonObservationsSection(input);
    expect(first).toContain("<fabric_observations>");
    expect(first).toContain("[correction/project] Never edit generated files");
    expect(formatDaemonObservationsSection(input)).toBe(first);

    appendObservation({ agentDir, cwd: root, kind: "fact", scope: "global", content: "Prefer bun over npm" });
    const second = formatDaemonObservationsSection(input);
    expect(second).toContain("Prefer bun over npm");
    expect(second!.length).toBeLessThanOrEqual(800);
  });
});

describe("policy extension observations section", () => {
  const renderObservations = async (
    meta: Record<string, unknown> | undefined,
    agentDir: string | undefined,
  ): Promise<string | undefined> => {
    const ext = createDaemonPolicyExtension(agentDir ? { agentDir } : {});
    const sections = (ext as unknown as { sections: Array<{ key: string; render: (i: never, c: never) => Promise<string | undefined> }> }).sections;
    const keys = sections.map((s) => s.key);
    expect(keys.indexOf("observations")).toBe(keys.indexOf("project_context") + 1);
    const section = sections.find((s) => s.key === "observations")!;
    const input = {
      conversationId: `c-${Math.random()}`,
      agent: { cwd: undefined },
      read: { snapshot: async (doc: unknown) => (doc === FabricMetaDoc ? meta : undefined) },
    };
    return section.render(input as never, {} as never);
  };

  it("renders observations from the project root and honours opt-outs", async () => {
    const root = makeTempDir("pf-pol-root-");
    const agentDir = makeTempDir("pf-pol-agent-");
    appendObservation({ agentDir, cwd: root, kind: "pattern", scope: "project", content: "Run typecheck before commit" });
    const meta = baseMeta(path.join(root, "wt"), { projectRoot: root });

    expect(await renderObservations(meta, agentDir)).toContain("Run typecheck before commit");
    expect(await renderObservations(undefined, agentDir)).toBeUndefined();
    expect(await renderObservations({ ...meta, projectContext: false }, agentDir)).toBeUndefined();
    expect(await renderObservations(meta, undefined)).toBeUndefined();
  });
});
