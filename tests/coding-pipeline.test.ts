import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  inferVerifyCommand,
  normalizeAutoMergeConfig,
  normalizeVerifyConfig,
  recordPipelineObservations,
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
      strategy: "squash",
      parkOnDirtyParent: true,
    });
  });

  it("runs bounded verify-and-fix loop through pass, repair, and exhaustion", async () => {
    const dir = makeTempDir("pf-verify-loop-");
    const target = path.join(dir, "gate.txt");
    fs.writeFileSync(target, "bad\n", "utf8");

    const cmd = `node -e "const fs = require('fs'); process.exit(fs.readFileSync('gate.txt','utf8').trim() === 'ok' ? 0 : 1)"`;
    const repaired = await runVerifyFixLoop({
      cwd: dir,
      config: { command: cmd, maxFixRounds: 2, timeoutMs: 10_000, maxOutputChars: 2048 },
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
      config: { command: cmd, maxFixRounds: 1, timeoutMs: 10_000, maxOutputChars: 2048 },
      requestFix: async () => true,
    });
    expect(exhausted.passed).toBe(false);
    expect(exhausted.fixRoundsUsed).toBe(1);
    expect(exhausted.attempts).toHaveLength(2);
    expect(exhausted.finalPhase).toBe("Failed");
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
});
