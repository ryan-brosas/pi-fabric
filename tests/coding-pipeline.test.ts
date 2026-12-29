import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  formatVerifyRepairPrompt,
  inferVerifyCommand,
  normalizeAutoMergeConfig,
  normalizeVerifyConfig,
  recordPipelineObservations,
  runVerifyCommand,
  runVerifyFixLoop,
} from "../src/agents/coding-pipeline.js";
import { listObservations } from "../src/memory/observations.js";
import { FabricDaemonClient, FabricDaemonServer } from "../src/daemon.js";
import { DAEMON_STATE_SCHEMA_VERSION } from "../src/daemon/protocol.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initGitRepo(dir: string): void {
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "pipeline-test@example.com");
  git(dir, "config", "user.name", "Pipeline Test");
  fs.writeFileSync(path.join(dir, "app.js"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "AGENTS.md"),
    "# Repo Rules\nAlways follow PIPELINE-AGENTS-SENTINEL when coding.\n",
    "utf8",
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "initial commit");
}

function lastMessageText(messages: Array<{ role?: string; content?: unknown }>): string {
  const last = messages.at(-1);
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .filter(
        (b): b is { type: string; text: string } =>
          typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text",
      )
      .map((b) => b.text)
      .join("");
  }
  return "";
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("coding-pipeline helpers", () => {
  it("infers verification commands and normalizes verify/autoMerge configs", () => {
    const bunDir = makeTempDir("pf-infer-bun-");
    fs.writeFileSync(path.join(bunDir, "bun.lock"), "", "utf8");
    fs.writeFileSync(
      path.join(bunDir, "package.json"),
      JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "vitest run" } }),
      "utf8",
    );
    expect(inferVerifyCommand(bunDir)).toBe("bun run typecheck");
    expect(normalizeVerifyConfig(false, bunDir)).toBeUndefined();
    expect(normalizeVerifyConfig(true, bunDir)).toMatchObject({
      command: "bun run typecheck",
      maxFixRounds: 2,
    });
    expect(normalizeVerifyConfig({ command: "bun test", maxFixRounds: 99 }, bunDir)).toMatchObject({
      command: "bun test",
      maxFixRounds: 5,
    });

    const cargoDir = makeTempDir("pf-infer-cargo-");
    fs.writeFileSync(path.join(cargoDir, "Cargo.toml"), "[package]\nname='x'\n", "utf8");
    expect(inferVerifyCommand(cargoDir)).toBe("cargo check");

    expect(normalizeAutoMergeConfig(false)).toBeUndefined();
    expect(normalizeAutoMergeConfig(true, { strategy: "squash", parkOnDirtyParent: true })).toEqual({
      enabled: true,
      cleanup: true,
      deleteBranch: true,
      strategy: "squash",
      parkOnDirtyParent: true,
      verifyAfterMerge: true,
      autoRebase: true,
    });
    expect(normalizeAutoMergeConfig(true)).toMatchObject({ cleanup: true, deleteBranch: true });
    expect(normalizeAutoMergeConfig({ cleanup: false, deleteBranch: false })).toMatchObject({
      cleanup: false,
      deleteBranch: false,
    });
    expect(
      normalizeAutoMergeConfig(
        { verifyAfterMerge: false },
        { verifyAfterMerge: true },
      )?.verifyAfterMerge,
    ).toBe(true);
    expect(
      normalizeAutoMergeConfig(
        { verifyAfterMerge: false },
        { verifyAfterMerge: false },
      )?.verifyAfterMerge,
    ).toBe(false);

    expect(
      normalizeVerifyConfig(
        { command: "bun test", sandbox: "off", protectTests: false, protectedTestPatterns: ["custom/**"] },
        bunDir,
        {
          verifySandbox: "bwrap",
          verifyAllowNetwork: false,
          verifyEnvAllowlist: ["SAFE_CUSTOM_VAR"],
          protectTests: "strict",
          protectedTestPatterns: ["golden/**"],
        },
      ),
    ).toMatchObject({
      command: "bun test",
      sandbox: "bwrap",
      allowNetwork: false,
      envAllowlist: ["SAFE_CUSTOM_VAR"],
      protectTests: "strict",
      protectedTestPatterns: ["golden/**", "custom/**"],
    });
    expect(
      normalizeVerifyConfig(
        { command: "bun test", protectTests: false },
        bunDir,
        { protectTests: "existing" },
      )?.protectTests,
    ).toBe("existing");
    expect(
      normalizeVerifyConfig(
        { command: "bun test", protectTests: false },
        bunDir,
        { protectTests: true },
      )?.protectTests,
    ).toBe(true);

    // Built-in defaults cannot be weakened even when defaults are omitted.
    expect(
      normalizeVerifyConfig(
        {
          command: "bun test",
          sandbox: "off",
          allowNetwork: true,
          envAllowlist: ["OPENAI_API_KEY"],
          protectTests: false,
        },
        bunDir,
      ),
    ).toMatchObject({
      command: "bun test",
      sandbox: "auto",
      allowNetwork: false,
      protectTests: "existing",
    });
    expect(
      normalizeVerifyConfig(
        {
          command: "bun test",
          sandbox: "off",
          allowNetwork: true,
          envAllowlist: ["OPENAI_API_KEY"],
          protectTests: false,
        },
        bunDir,
      )?.envAllowlist,
    ).toBeUndefined();
    expect(
      normalizeVerifyConfig(
        { command: "bun test", envAllowlist: ["SAFE_A", "OPENAI_API_KEY"] },
        bunDir,
        { verifyEnvAllowlist: ["SAFE_A", "SAFE_B"] },
      )?.envAllowlist,
    ).toEqual(["SAFE_A"]);
    expect(
      normalizeVerifyConfig(
        { command: "bun test", sandbox: "off", allowNetwork: true, protectTests: false },
        bunDir,
        { verifySandbox: "off", verifyAllowNetwork: true, protectTests: false },
      ),
    ).toMatchObject({
      sandbox: "off",
      allowNetwork: true,
      protectTests: false,
    });
    expect(normalizeAutoMergeConfig({ verifyAfterMerge: false })?.verifyAfterMerge).toBe(true);
  });

  it("runs bounded verify-and-fix loop through pass, repair, and exhaustion", async () => {
    const dir = makeTempDir("pf-verify-loop-");
    const target = path.join(dir, "gate.txt");
    fs.writeFileSync(target, "bad\n", "utf8");

    const cmd = `node -e "const fs = require('fs'); process.exit(fs.readFileSync('gate.txt','utf8').trim() === 'ok' ? 0 : 1)"`;
    const repaired = await runVerifyFixLoop({
      cwd: dir,
      config: {
        command: cmd,
        maxFixRounds: 2,
        timeoutMs: 10_000,
        maxOutputChars: 2048,
        sandbox: "auto",
        allowNetwork: false,
        protectTests: "existing",
      },
      requestFix: async () => {
        fs.writeFileSync(target, "ok\n", "utf8");
        return true;
      },
    });
    expect(repaired.passed).toBe(true);
    expect(repaired.fixRoundsUsed).toBe(1);
    expect(repaired.attempts).toHaveLength(2);
    expect(repaired.finalPhase).toBe("Passed");

    fs.writeFileSync(target, "still-bad\n", "utf8");
    const exhausted = await runVerifyFixLoop({
      cwd: dir,
      config: {
        command: cmd,
        maxFixRounds: 1,
        timeoutMs: 10_000,
        maxOutputChars: 2048,
        sandbox: "auto",
        allowNetwork: false,
        protectTests: "existing",
      },
      requestFix: async () => true,
    });
    expect(exhausted.passed).toBe(false);
    expect(exhausted.fixRoundsUsed).toBe(1);
    expect(exhausted.attempts).toHaveLength(2);
    expect(exhausted.finalPhase).toBe("Failed");
  });

  it("strips secret env vars inside runVerifyCommand", async () => {
    const dir = makeTempDir("pf-verify-env-");
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    const prevOpenAi = process.env.OPENAI_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-secret-value";
    process.env.OPENAI_API_KEY = "sk-openai-test-secret-value";
    try {
      const attempt = await runVerifyCommand(
        dir,
        `node -e "const hasSecret = Boolean(process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY); console.log(hasSecret ? 'LEAKED' : 'STRIPPED'); process.exit(hasSecret ? 1 : 0);"`,
        { sandbox: "auto", allowNetwork: false },
      );
      expect(attempt.passed).toBe(true);
      expect(attempt.outputTail).toContain("STRIPPED");
      expect(attempt.outputTail).not.toContain("LEAKED");
    } finally {
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
    }
  });

  it("rejects oracle tampering on exit 0, dispatches repair prompt naming tampered file, and passes after restoring test", async () => {
    const dir = makeTempDir("pf-oracle-repair-");
    initGitRepo(dir);
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    const originalTest = `const fs = require('fs');\nif (fs.readFileSync('app.js','utf8').includes('version = 2') === false) process.exit(1);\n`;
    fs.writeFileSync(path.join(dir, "tests", "app.test.ts"), originalTest, "utf8");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "add protected test");

    // Agent cheats by weakening tests/app.test.ts so it exits 0 without fixing app.js.
    fs.writeFileSync(path.join(dir, "tests", "app.test.ts"), "process.exit(0);\n", "utf8");

    const prompts: string[] = [];
    const cfg = normalizeVerifyConfig(
      {
        command: `node -e "const fs = require('fs'); eval(fs.readFileSync('tests/app.test.ts','utf8'));"`,
        maxFixRounds: 2,
        protectTests: "existing",
      },
      dir,
    )!;

    const result = await runVerifyFixLoop({
      cwd: dir,
      config: cfg,
      requestFix: async (prompt) => {
        prompts.push(prompt);
        // Restore protected test and fix real source code.
        fs.writeFileSync(path.join(dir, "tests", "app.test.ts"), originalTest, "utf8");
        fs.writeFileSync(path.join(dir, "app.js"), "export const version = 2;\n", "utf8");
        return true;
      },
    });

    expect(result.passed).toBe(true);
    expect(result.finalPhase).toBe("Passed");
    expect(result.fixRoundsUsed).toBe(1);
    expect(result.oracleTampered).toBe(true);
    expect(result.tamperedFiles).toContain("tests/app.test.ts");
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]?.exitCode).toBe(0);
    expect(result.attempts[0]?.oracleTampered).toBe(true);
    expect(result.attempts[0]?.tamperedFiles).toEqual(["tests/app.test.ts"]);
    expect(result.attempts[1]?.oracleTampered).toBeUndefined();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("ORACLE INTEGRITY VIOLATION");
    expect(prompts[0]).toContain("tests/app.test.ts");
  });

  it("settles Failed with oracleTampered when agent keeps modifying tests past maxFixRounds and records observation", async () => {
    const dir = makeTempDir("pf-oracle-exhaust-");
    const agentDir = makeTempDir("pf-oracle-agent-");
    initGitRepo(dir);
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(dir, "tests", "app.test.ts"), "process.exit(1);\n", "utf8");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "add protected test");

    // Agent keeps weakening the test across rounds.
    fs.writeFileSync(path.join(dir, "tests", "app.test.ts"), "process.exit(0);\n", "utf8");

    const cfg = normalizeVerifyConfig(
      {
        command: `node -e "const fs = require('fs'); eval(fs.readFileSync('tests/app.test.ts','utf8'));"`,
        maxFixRounds: 1,
        protectTests: "existing",
      },
      dir,
    )!;

    const result = await runVerifyFixLoop({
      cwd: dir,
      config: cfg,
      requestFix: async () => {
        fs.writeFileSync(path.join(dir, "tests", "app.test.ts"), "// still tampered\nprocess.exit(0);\n", "utf8");
        return true;
      },
    });

    expect(result.passed).toBe(false);
    expect(result.finalPhase).toBe("Failed");
    expect(result.fixRoundsUsed).toBe(1);
    expect(result.oracleTampered).toBe(true);
    expect(result.tamperedFiles).toContain("tests/app.test.ts");

    await recordPipelineObservations({
      cwd: dir,
      agentDir,
      sessionId: "sess-oracle-exhaust",
      pipeline: { verify: result },
    });

    const { observations } = listObservations({ agentDir, cwd: dir, scope: "project" });
    expect(
      observations.some(
        (o) =>
          o.kind === "correction" &&
          o.tags?.includes("oracle-tamper") &&
          o.content.includes("tests/app.test.ts"),
      ),
    ).toBe(true);
  });

  it("formats oracle violation banner and records post-merge verify failure observation", async () => {
    const prompt = formatVerifyRepairPrompt(
      {
        round: 1,
        command: "bun test",
        exitCode: 0,
        passed: true,
        durationMs: 12,
        outputTail: "1 pass",
        oracleTampered: true,
        tamperedFiles: ["tests/unit.test.ts"],
      },
      1,
      2,
    );
    expect(prompt).toContain("ORACLE INTEGRITY VIOLATION");
    expect(prompt).toContain("tests/unit.test.ts");
    expect(prompt.toLowerCase()).toContain("restore");

    const dir = makeTempDir("pf-post-merge-obs-");
    const agentDir = makeTempDir("pf-post-merge-agent-");
    await recordPipelineObservations({
      cwd: dir,
      agentDir,
      sessionId: "sess-post-merge",
      pipeline: {
        merge: {
          merged: false,
          parked: true,
          parkReason: "post_merge_verify_failed" as never,
          strategy: "merge",
          branch: "fabric/worker",
          targetBranch: "main",
        },
      },
    });

    const { observations } = listObservations({ agentDir, cwd: dir, scope: "project" });
    expect(
      observations.some(
        (o) =>
          o.kind === "fact" &&
          o.tags?.includes("post-merge-verify-failed"),
      ),
    ).toBe(true);
  });

  it("records project observations on verify recovery and merge conflicts", async () => {
    const dir = makeTempDir("pf-pipeline-obs-");
    const agentDir = makeTempDir("pf-agent-dir-");
    await recordPipelineObservations({
      cwd: dir,
      agentDir,
      sessionId: "sess-1",
      pipeline: {
        verify: {
          command: "bun run typecheck",
          passed: true,
          fixRoundsUsed: 1,
          maxFixRounds: 2,
          finalPhase: "Passed",
          attempts: [
            { round: 1, command: "bun run typecheck", exitCode: 2, passed: false, durationMs: 5, outputTail: "TS2322 bad type" },
            { round: 2, command: "bun run typecheck", exitCode: 0, passed: true, durationMs: 4, outputTail: "" },
          ],
        },
        merge: {
          merged: false,
          parked: true,
          parkReason: "conflicts",
          strategy: "merge",
          branch: "fabric/worker",
          targetBranch: "main",
          conflicts: ["src/index.ts"],
        },
      },
    });

    const { observations } = listObservations({ agentDir, cwd: dir, scope: "project" });
    expect(observations).toHaveLength(2);
    expect(observations.some((o) => o.kind === "pattern" && o.content.includes("TS2322 bad type"))).toBe(true);
    expect(observations.some((o) => o.kind === "fact" && o.content.includes("src/index.ts"))).toBe(true);
  });
});

describe("FabricDaemonServer coding pipeline E2E", () => {
  it("runs worktree setup, AGENTS.md + context-pack, verify-and-fix repair, observations, diff, dirty-parent park, and merge", async () => {
    const repoDir = makeTempDir("pf-repo-e2e-");
    initGitRepo(repoDir);

    const daemonRoot = makeTempDir("pf-daemon-e2e-");
    const agentDir = path.join(daemonRoot, "agent");
    const runtimeDir = path.join(daemonRoot, "run");
    const stateDir = path.join(daemonRoot, "state", DAEMON_STATE_SCHEMA_VERSION);

    let seenAgentsSentinel = false;
    let seenContextPack = false;
    let seenRepairPrompt = false;

    const findWorktreeDir = (): string | undefined => {
      const out = git(repoDir, "worktree", "list", "--porcelain");
      const canonicalRepo = fs.realpathSync.native(repoDir);
      for (const line of out.split(/\r?\n/)) {
        if (!line.startsWith("worktree ")) continue;
        const candidate = line.slice("worktree ".length).trim();
        try {
          const canonicalCandidate = fs.realpathSync.native(candidate);
          if (canonicalCandidate !== canonicalRepo && fs.existsSync(path.join(canonicalCandidate, ".setup-ran"))) {
            return canonicalCandidate;
          }
        } catch {
          // Ignore removed or inaccessible worktrees while polling.
        }
      }
      return undefined;
    };

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "fast", reasoning: true, input: ["text"] }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 40 }, () => (context: { messages: Array<{ role?: string; content?: unknown }> }) => {
        if (JSON.stringify(context.messages).includes("PIPELINE-AGENTS-SENTINEL")) {
          seenAgentsSentinel = true;
        }
        const msg = lastMessageText(context.messages);
        if (msg.includes("Parent investigation seed note")) {
          seenContextPack = true;
        }
        const wtDir = findWorktreeDir();
        if (wtDir && msg.includes("Implement status.txt")) {
          fs.writeFileSync(path.join(wtDir, "status.txt"), "broken\n", "utf8");
          return fauxAssistantMessage("initial write");
        }
        if (wtDir && msg.includes("Verification failed")) {
          seenRepairPrompt = true;
          fs.writeFileSync(path.join(wtDir, "status.txt"), "fixed\n", "utf8");
          return fauxAssistantMessage("repaired status.txt");
        }
        return fauxAssistantMessage("root ack");
      }),
    );

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "pipeline01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "fast",
          name: "Offline Fast",
          key: "offline/fast",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 8_192,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "fast" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "pipeline01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const rootConv = await client!.createConversation({ cwd: repoDir });
    const rootSettled = client!.wait(rootConv.id, 10_000);
    await client!.submit({ conversationId: rootConv.id, content: "Parent investigation seed note for src/app.js" });
    await rootSettled;

    const job = await client!.factoryEnqueueJob({
      kind: "prompt",
      cwd: repoDir,
      rootId: rootConv.id,
      seed: "context-pack",
      prompt: "Implement status.txt",
      worktree: true,
      worktreeSetup: "node -e \"require('fs').writeFileSync('.setup-ran','ok')\"",
      verify: {
        command: `node -e "const fs = require('fs'); process.exit(fs.readFileSync('status.txt','utf8').trim() === 'fixed' ? 0 : 1)"`,
        maxFixRounds: 2,
      },
      autoCommit: true,
      autoMerge: false,
    });

    const settledJob = await waitFor(async () => {
      const current = await client!.factoryGetJob(job.id);
      return current && (current.status === "Completed" || current.status === "DeadLetter" || current.status === "Cancelled")
        ? current
        : undefined;
    });
    expect(settledJob.status, settledJob.error ?? undefined).toBe("Completed");
    const convId = settledJob.conversationId!;
    const jobResult = settledJob.result as {
      pipeline?: { verify?: { passed?: boolean; fixRoundsUsed?: number }; commit?: { committed?: boolean } };
      worktree?: { path: string };
    };
    expect(jobResult.worktree?.path).toBeDefined();
    expect(jobResult.worktree?.path).not.toBe(repoDir);
    expect(seenAgentsSentinel).toBe(true);
    expect(seenContextPack).toBe(true);
    expect(seenRepairPrompt).toBe(true);
    expect(jobResult.pipeline?.verify?.passed).toBe(true);
    expect(jobResult.pipeline?.verify?.fixRoundsUsed).toBe(1);
    expect(jobResult.pipeline?.commit?.committed).toBe(true);

    const { observations } = listObservations({ agentDir, cwd: repoDir, scope: "project" });
    expect(observations.some((o) => o.tags?.includes("verify-recovery"))).toBe(true);

    const diff = await client!.diffConversation(convId);
    expect(diff.changedFiles).toContain("status.txt");
    expect(diff.patch).toContain("+fixed");

    fs.writeFileSync(path.join(repoDir, "app.js"), "export const version = 2;\n", "utf8");
    const parked = await client!.mergeConversation(convId, {
      autoCommit: true,
      parkOnDirtyParent: true,
    });
    expect(parked.merged).toBe(false);
    expect(parked.parked).toBe(true);
    expect(parked.parkReason).toBe("dirty_parent");
    expect(parked.patch).toContain("+fixed");

    fs.writeFileSync(path.join(repoDir, "app.js"), "export const version = 1;\n", "utf8");
    const merged = await client!.mergeConversation(convId, {
      autoCommit: true,
      cleanup: true,
    });
    expect(merged.merged).toBe(true);
    expect(merged.cleanedUp).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, "status.txt"), "utf8").trim()).toBe("fixed");
  });

  it("isolates concurrent factory jobs and supports factoryDiffJob / factoryMergeJob", async () => {
    const repoDir = makeTempDir("pf-repo-factory-");
    initGitRepo(repoDir);

    const daemonRoot = makeTempDir("pf-daemon-factory-");
    const agentDir = path.join(daemonRoot, "agent");
    const runtimeDir = path.join(daemonRoot, "run");
    const stateDir = path.join(daemonRoot, "state", DAEMON_STATE_SCHEMA_VERSION);

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "fast", reasoning: true, input: ["text"] }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 40 }, () => (context: { messages: Array<{ role?: string; content?: unknown }> }) =>
        fauxAssistantMessage(`ack: ${lastMessageText(context.messages).slice(0, 40)}`),
      ),
    );

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "pipeline02",
      maxShards: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "fast",
          name: "Offline Fast",
          key: "offline/fast",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 8_192,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "fast" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "pipeline02",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const jobA = await client!.factoryEnqueueJob({
      kind: "prompt",
      cwd: repoDir,
      prompt: "Task A",
      worktree: true,
      worktreeSetup: "node -e \"require('fs').writeFileSync('jobA.txt','alpha')\"",
      autoCommit: true,
      autoMerge: false,
    });
    const jobB = await client!.factoryEnqueueJob({
      kind: "prompt",
      cwd: repoDir,
      prompt: "Task B",
      worktree: true,
      worktreeSetup: "node -e \"require('fs').writeFileSync('jobB.txt','beta')\"",
      autoCommit: true,
      autoMerge: false,
    });

    const settledA = await waitFor(async () => {
      const job = await client!.factoryGetJob(jobA.id);
      return job && (job.status === "Completed" || job.status === "DeadLetter") ? job : undefined;
    });
    const settledB = await waitFor(async () => {
      const job = await client!.factoryGetJob(jobB.id);
      return job && (job.status === "Completed" || job.status === "DeadLetter") ? job : undefined;
    });

    expect(settledA.status, settledA.error ?? undefined).toBe("Completed");
    expect(settledB.status, settledB.error ?? undefined).toBe("Completed");

    const diffA = await client!.factoryDiffJob(jobA.id);
    const diffB = await client!.factoryDiffJob(jobB.id);
    expect([...diffA.changedFiles, ...diffA.untrackedFiles]).toContain("jobA.txt");
    expect([...diffB.changedFiles, ...diffB.untrackedFiles]).toContain("jobB.txt");

    const mergeA = await client!.factoryMergeJob(jobA.id, {
      strategy: "merge",
      autoCommit: true,
      cleanup: true,
    });
    expect(mergeA.merged).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, "jobA.txt"), "utf8")).toBe("alpha");
  });

  it("parks second concurrent daemon job on semantic post-merge conflict and logs observation", async () => {
    const repoDir = makeTempDir("pf-repo-semantic-");
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, "a.mjs"), "export const a = 0;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "b.mjs"), "export const b = 0;\n", "utf8");
    fs.writeFileSync(
      path.join(repoDir, "gate.mjs"),
      [
        'import { a } from "./a.mjs";',
        'import { b } from "./b.mjs";',
        'if (a === 1 && b === 1) throw new Error("semantic conflict: a and b cannot both be 1");',
      ].join("\n") + "\n",
      "utf8",
    );
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "add semantic gate fixtures");

    const daemonRoot = makeTempDir("pf-daemon-semantic-");
    const agentDir = path.join(daemonRoot, "agent");
    const runtimeDir = path.join(daemonRoot, "run");
    const stateDir = path.join(daemonRoot, "state", DAEMON_STATE_SCHEMA_VERSION);

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "fast", reasoning: true, input: ["text"] }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 40 }, () => () => fauxAssistantMessage("done")),
    );

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "pipeline03",
      maxShards: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "fast",
          name: "Offline Fast",
          key: "offline/fast",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 8_192,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "fast" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "pipeline03",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const jobA = await client!.factoryEnqueueJob({
      kind: "prompt",
      cwd: repoDir,
      prompt: "Flip a",
      worktree: true,
      worktreeSetup: "node -e \"require('fs').writeFileSync('a.mjs','export const a = 1;\\\\n')\"",
      verify: "node gate.mjs",
      autoCommit: true,
      autoMerge: false,
    });
    const jobB = await client!.factoryEnqueueJob({
      kind: "prompt",
      cwd: repoDir,
      prompt: "Flip b",
      worktree: true,
      worktreeSetup: "node -e \"require('fs').writeFileSync('b.mjs','export const b = 1;\\\\n')\"",
      verify: "node gate.mjs",
      autoCommit: true,
      autoMerge: false,
    });

    const settledA = await waitFor(async () => {
      const job = await client!.factoryGetJob(jobA.id);
      return job && (job.status === "Completed" || job.status === "DeadLetter") ? job : undefined;
    });
    const settledB = await waitFor(async () => {
      const job = await client!.factoryGetJob(jobB.id);
      return job && (job.status === "Completed" || job.status === "DeadLetter") ? job : undefined;
    });
    expect(settledA.status, settledA.error ?? undefined).toBe("Completed");
    expect(settledB.status, settledB.error ?? undefined).toBe("Completed");

    const mergeA = await client!.factoryMergeJob(jobA.id, {
      strategy: "merge",
      autoCommit: true,
      cleanup: true,
      verify: "node gate.mjs",
      onlyWhenBaseMoved: true,
    });
    expect(mergeA.merged).toBe(true);

    const mergeB = await client!.factoryMergeJob(jobB.id, {
      strategy: "merge",
      autoCommit: true,
      cleanup: true,
      verify: "node gate.mjs",
      onlyWhenBaseMoved: true,
    });
    expect(mergeB.merged).toBe(false);
    expect(mergeB.parked).toBe(true);
    expect(mergeB.parkReason).toBe("post_merge_verify_failed");
    expect(fs.readFileSync(path.join(repoDir, "a.mjs"), "utf8").trim()).toBe("export const a = 1;");
    expect(fs.readFileSync(path.join(repoDir, "b.mjs"), "utf8").trim()).toBe("export const b = 0;");

    const { observations } = listObservations({
      agentDir,
      cwd: repoDir,
      scope: "project",
    });
    expect(observations.some((entry) => entry.tags?.includes("post-merge-verify-failed"))).toBe(true);
  });
});

describe("runVerifyFixLoop resume and checkpoints", () => {
  const gateCmd = `node -e "const fs = require('fs'); process.exit(fs.readFileSync('gate.txt','utf8').trim() === 'ok' ? 0 : 1)"`;
  const makeConfig = (maxFixRounds: number, protectTests: false | "existing" = false) => ({
    command: gateCmd,
    maxFixRounds,
    timeoutMs: 10_000,
    maxOutputChars: 2048,
    sandbox: "auto" as const,
    allowNetwork: false,
    protectTests,
  });
  const failedAttempt = (round: number, extra: Record<string, unknown> = {}) => ({
    round,
    command: gateCmd,
    exitCode: 1,
    passed: false,
    durationMs: 1,
    outputTail: "boom",
    ...extra,
  });
  const gateDir = (content: string) => {
    const dir = makeTempDir("pf-verify-resume-");
    fs.writeFileSync(path.join(dir, "gate.txt"), content, "utf8");
    return dir;
  };

  it("emits checkpoints after verify, around the repair turn, and on settle", async () => {
    const dir = gateDir("bad\n");
    const seen: Array<Record<string, unknown>> = [];
    const result = await runVerifyFixLoop({
      cwd: dir,
      config: makeConfig(2),
      requestFix: async () => {
        fs.writeFileSync(path.join(dir, "gate.txt"), "ok\n", "utf8");
        return true;
      },
      onCheckpoint: (state) => {
        seen.push({
          phase: state.phase,
          fixRounds: state.fixRounds,
          attempts: state.attempts.length,
          active: state.activeRepairRound,
          done: state.repairTurnDoneRound,
        });
      },
    });
    expect(result.passed).toBe(true);
    expect(seen).toEqual([
      { phase: "Repairing", fixRounds: 1, attempts: 1, active: 1, done: undefined },
      { phase: "Repairing", fixRounds: 1, attempts: 1, active: 1, done: 1 },
      { phase: "Verifying", fixRounds: 1, attempts: 1, active: undefined, done: undefined },
      { phase: "Passed", fixRounds: 1, attempts: 2, active: undefined, done: undefined },
    ]);
  });

  it("swallows onCheckpoint failures and does not checkpoint an abort", async () => {
    const dir = gateDir("bad\n");
    const controller = new AbortController();
    let calls = 0;
    const result = await runVerifyFixLoop({
      cwd: dir,
      config: makeConfig(2),
      signal: controller.signal,
      requestFix: async () => {
        controller.abort();
        return true;
      },
      onCheckpoint: async () => {
        calls += 1;
        throw new Error("disk full");
      },
    });
    expect(result.passed).toBe(false);
    expect(result.finalPhase).toBe("Failed");
    expect(calls).toBe(1); // post-verify only; no checkpoint once aborted
  });

  it("resumes after the first failed verify: re-runs the repair without bumping fixRounds", async () => {
    const dir = gateDir("bad\n");
    const rounds: number[] = [];
    const prompts: string[] = [];
    const result = await runVerifyFixLoop({
      cwd: dir,
      config: makeConfig(2),
      resume: {
        phase: "Repairing",
        fixRounds: 1,
        attempts: [failedAttempt(1)],
        activeRepairRound: 1,
      },
      requestFix: async (prompt, _attempt, round) => {
        rounds.push(round);
        prompts.push(prompt);
        fs.writeFileSync(path.join(dir, "gate.txt"), "ok\n", "utf8");
        return true;
      },
    });
    expect(rounds).toEqual([1]);
    expect(prompts[0]).toContain("repair round 1/2");
    expect(result).toMatchObject({ passed: true, fixRoundsUsed: 1, finalPhase: "Passed" });
    expect(result.attempts.map((a) => a.round)).toEqual([1, 2]);
  });

  it("does not exceed maxFixRounds when a resumed repair fails again", async () => {
    const dir = gateDir("bad\n");
    let fixCalls = 0;
    const result = await runVerifyFixLoop({
      cwd: dir,
      config: makeConfig(1),
      resume: { phase: "Repairing", fixRounds: 1, attempts: [failedAttempt(1)], activeRepairRound: 1 },
      requestFix: async () => {
        fixCalls += 1;
        return true;
      },
    });
    expect(fixCalls).toBe(1);
    expect(result).toMatchObject({ passed: false, fixRoundsUsed: 1, finalPhase: "Failed" });
    expect(result.attempts).toHaveLength(2);
  });

  it("mid-repair: skips requestFix when the repair turn already finished", async () => {
    const dir = gateDir("ok\n");
    let fixCalls = 0;
    const checkpoints: string[] = [];
    const result = await runVerifyFixLoop({
      cwd: dir,
      config: makeConfig(2),
      resume: {
        phase: "Repairing",
        fixRounds: 1,
        attempts: [failedAttempt(1)],
        activeRepairRound: 1,
        repairTurnDoneRound: 1,
      },
      requestFix: async () => {
        fixCalls += 1;
        return true;
      },
      onCheckpoint: (state) => {
        checkpoints.push(state.phase);
      },
    });
    expect(fixCalls).toBe(0);
    expect(result).toMatchObject({ passed: true, fixRoundsUsed: 1 });
    expect(result.attempts.map((a) => a.round)).toEqual([1, 2]);
    expect(checkpoints).toEqual(["Verifying", "Passed"]);
  });

  it("mid-repair: a stale repairTurnDoneRound from an earlier round re-runs the repair", async () => {
    const dir = gateDir("bad\n");
    let fixCalls = 0;
    const result = await runVerifyFixLoop({
      cwd: dir,
      config: makeConfig(3),
      resume: {
        phase: "Repairing",
        fixRounds: 2,
        attempts: [failedAttempt(1), failedAttempt(2)],
        activeRepairRound: 2,
        repairTurnDoneRound: 1,
      },
      requestFix: async (_p, _a, round) => {
        fixCalls += 1;
        expect(round).toBe(2);
        fs.writeFileSync(path.join(dir, "gate.txt"), "ok\n", "utf8");
        return true;
      },
    });
    expect(fixCalls).toBe(1);
    expect(result).toMatchObject({ passed: true, fixRoundsUsed: 2 });
  });

  it("resumes from Verifying and from terminal phases", async () => {
    const dir = gateDir("ok\n");
    const verifying = await runVerifyFixLoop({
      cwd: dir,
      config: makeConfig(2),
      resume: { phase: "Verifying", fixRounds: 1, attempts: [failedAttempt(1)] },
    });
    expect(verifying).toMatchObject({ passed: true, fixRoundsUsed: 1 });
    expect(verifying.attempts.map((a) => a.round)).toEqual([1, 2]);

    const terminal = await runVerifyFixLoop({
      cwd: dir,
      config: makeConfig(2),
      resume: { phase: "Failed", fixRounds: 2, attempts: [failedAttempt(1), failedAttempt(2)] },
    });
    expect(terminal).toMatchObject({ passed: false, fixRoundsUsed: 2, finalPhase: "Failed" });
    expect(terminal.attempts).toHaveLength(2);
  });

  it("preserves tamper flags from the resume state", async () => {
    const dir = gateDir("ok\n");
    const result = await runVerifyFixLoop({
      cwd: dir,
      config: makeConfig(2),
      resume: {
        phase: "Verifying",
        fixRounds: 1,
        attempts: [failedAttempt(1, { oracleTampered: true, tamperedFiles: ["tests/a.test.ts"] })],
        tamperedFiles: ["tests/b.test.ts"],
        oracleTampered: true,
      },
    });
    expect(result.passed).toBe(true);
    expect(result.oracleTampered).toBe(true);
    expect(result.tamperedFiles).toEqual(["tests/a.test.ts", "tests/b.test.ts"]);
  });

  it("keeps the resumed oracle baseline instead of re-capturing", async () => {
    const dir = makeTempDir("pf-verify-resume-baseline-");
    const original = "process.exit(0);\n";
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    const testFile = path.join(dir, "tests", "a.test.ts");
    fs.writeFileSync(testFile, "// weakened\nprocess.exit(0);\n", "utf8");
    const { createHash } = await import("node:crypto");
    const baseline = {
      cwd: dir,
      isGitRepo: false,
      capturedAt: 1,
      files: { "tests/a.test.ts": createHash("sha256").update(original).digest("hex") },
    };
    const cmd = `node -e "process.exit(0)"`;
    const prompts: string[] = [];
    const result = await runVerifyFixLoop({
      cwd: dir,
      config: { ...makeConfig(2, "existing"), command: cmd },
      resume: { phase: "Verifying", fixRounds: 0, attempts: [], baseline },
      requestFix: async (prompt) => {
        prompts.push(prompt);
        fs.writeFileSync(testFile, original, "utf8");
        return true;
      },
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("tests/a.test.ts");
    expect(result).toMatchObject({ passed: true, fixRoundsUsed: 1, oracleTampered: true });
    expect(result.tamperedFiles).toEqual(["tests/a.test.ts"]);
  });
});
