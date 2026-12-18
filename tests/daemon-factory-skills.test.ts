import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runDaemonCli } from "../src/cli/daemon.js";
import { FabricDaemonClient } from "../src/daemon/client.js";
import { DaemonFactoryHealer } from "../src/daemon/factory-healer.js";
import { reconcileRepoManifest } from "../src/daemon/factory-manifest.js";
import type { DaemonFactoryJob } from "../src/daemon/protocol.js";
import { DaemonFactoryStore } from "../src/daemon/factory-store.js";
import { resolveDaemonChildSkills } from "../src/daemon/model-failover.js";
import { FabricDaemonServer, type DaemonServerOptions } from "../src/daemon/server.js";
import { DecisionStore } from "../src/decisions/store.js";
import { MeshStore } from "../src/mesh/store.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initGitRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "README.md"), "root\n", "utf8");
  git(dir, "add", "README.md");
  git(dir, "commit", "-q", "-m", "init");
  return git(dir, "rev-parse", "HEAD");
}

function writeSkill(root: string, name: string, body: string, description = `${name} description`): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "SKILL.md");
  fs.writeFileSync(filePath, `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`, "utf8");
  return filePath;
}

function extractSystemText(ctx: { messages: ReadonlyArray<{ role: string; content?: unknown; sections?: Record<string, unknown> }> }): string {
  return ctx.messages
    .filter((m) => m.role === "system")
    .flatMap((m) => {
      const parts: string[] = [];
      if (typeof m.content === "string") parts.push(m.content);
      else if (Array.isArray(m.content)) {
        for (const block of m.content as Array<{ text?: unknown }>) {
          if (typeof block?.text === "string") parts.push(block.text);
        }
      }
      if (m.sections) {
        for (const value of Object.values(m.sections)) {
          if (typeof value === "string") parts.push(value);
        }
      }
      return parts;
    })
    .join("\n");
}

function createTwoProviderOfflineModels() {
  const models = createModels();
  const primary = fauxProvider({ provider: "offline", models: [{ id: "primary", reasoning: true }], tokensPerSecond: 100_000 });
  const fallback = fauxProvider({ provider: "backup", models: [{ id: "fallback", reasoning: true }], tokensPerSecond: 100_000 });
  models.setProvider(primary.provider);
  models.setProvider(fallback.provider);
  const catalog = [
    {
      provider: "offline",
      id: "primary",
      name: "Offline Primary",
      key: "offline/primary",
      reasoning: true,
      contextWindow: 128_000,
      maxTokens: 4_096,
      input: ["text"] as ["text"],
    },
    {
      provider: "backup",
      id: "fallback",
      name: "Backup Fallback",
      key: "backup/fallback",
      reasoning: true,
      contextWindow: 128_000,
      maxTokens: 4_096,
      input: ["text"] as ["text"],
    },
  ];
  return {
    models,
    primary,
    fallback,
    listModels: () => catalog,
    defaultModel: () => ({ provider: "offline", modelId: "primary" }),
  };
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 15_000, label = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function settledJob(client: FabricDaemonClient, jobId: string): Promise<DaemonFactoryJob> {
  return waitFor(async () => {
    const job = await client.factoryGetJob(jobId);
    if (!job) return undefined;
    return job.status === "Completed" || job.status === "DeadLetter" || job.status === "Cancelled" ? job : undefined;
  }, 20_000, `job ${jobId} to settle`);
}

async function startServerHarness(
  options: {
    initRepo?: boolean;
    fabricConfig?: Record<string, unknown>;
    serverOptions?: Partial<DaemonServerOptions>;
    onSystemPrompt?: (info: { provider: string; systemText: string; promptText: string }) => void;
    failPrimaryOnce?: boolean;
  } = {},
) {
  const root = makeTempDir("pf-fskills-");
  const agentDir = path.join(root, "agent");
  const runtimeDir = path.join(root, "run");
  const stateDir = path.join(root, "state");
  const repoDir = path.join(root, "repo");
  const buildHash = `fs-${path.basename(root).slice(-6)}`;
  fs.mkdirSync(agentDir, { recursive: true });
  if (options.initRepo !== false) initGitRepo(repoDir);
  else fs.mkdirSync(repoDir, { recursive: true });
  if (options.fabricConfig) {
    fs.writeFileSync(path.join(agentDir, "fabric.json"), JSON.stringify(options.fabricConfig, null, 2), "utf8");
  }

  const offline = createTwoProviderOfflineModels();
  let primaryFailPending = Boolean(options.failPrimaryOnce);
  const recordAndRespond = (providerName: string) => (ctx: Context) => {
    const systemText = extractSystemText(ctx as never);
    const last = ctx.messages.at(-1);
    const promptText = last ? JSON.stringify(last.content) : "";
    options.onSystemPrompt?.({ provider: providerName, systemText, promptText });
    if (providerName === "offline/primary" && primaryFailPending) {
      primaryFailPending = false;
      throw new Error("primary offline transient fail");
    }
    return fauxAssistantMessage(`done:${providerName}`);
  };
  offline.primary.setResponses(Array.from({ length: 24 }, () => recordAndRespond("offline/primary")));
  offline.fallback.setResponses(Array.from({ length: 24 }, () => recordAndRespond("backup/fallback")));

  const server = await FabricDaemonServer.start({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash,
    maxShards: 1,
    idleExitMs: 0,
    inProcessShards: true,
    models: offline.models,
    listModels: offline.listModels,
    defaultModel: offline.defaultModel,
    skillHomeDir: "",
    ...options.serverOptions,
  });
  cleanups.push(() => server.close());
  const client = await FabricDaemonClient.connectExisting({ agentDir, runtimeDir, stateDir, buildHash });
  expect(client).toBeDefined();
  cleanups.push(() => client!.close());
  return { root, agentDir, runtimeDir, stateDir, repoDir, buildHash, offline, server, client: client! };
}

describe("daemon Pi-native skill discovery and pack expansion", () => {
  it("resolves Pi-native roots in precedence order, including homeDir/.agents/skills and direct SKILL.md paths", () => {
    const cwd = makeTempDir("pf-skill-cwd-");
    const agentDir = makeTempDir("pf-skill-agent-");
    const homeDir = makeTempDir("pf-skill-home-");
    const extRoot = makeTempDir("pf-skill-ext-");

    // Precedence check for shared skill name `shared`:
    // cwd/.pi/skills > cwd/.agents/skills > agentDir/skills > homeDir/.agents/skills > skillPaths
    writeSkill(path.join(cwd, ".pi", "skills"), "shared", "FROM_CWD_PI");
    writeSkill(path.join(cwd, ".agents", "skills"), "shared", "FROM_CWD_AGENTS");
    writeSkill(path.join(agentDir, "skills"), "shared", "FROM_AGENT_DIR");
    writeSkill(path.join(homeDir, ".agents", "skills"), "shared", "FROM_HOME_AGENTS");
    const extDirect = writeSkill(extRoot, "ext-direct", "FROM_EXT_DIRECT");
    writeSkill(path.join(homeDir, ".agents", "skills"), "home-only", "FROM_HOME_ONLY");
    writeSkill(path.join(cwd, ".agents", "skills"), "cwd-agent-only", "FROM_CWD_AGENTS_ONLY");

    // Omitting homeDir ignores homeDir/.agents/skills.
    expect(() => resolveDaemonChildSkills({ skills: ["home-only"], cwd, agentDir })).toThrow(/Unknown skill "home-only"/);

    const launch = resolveDaemonChildSkills({
      skills: ["shared", "cwd-agent-only", "home-only", "ext-direct"],
      skillPaths: [extDirect],
      cwd,
      agentDir,
      homeDir,
    })!;
    expect(launch.preload).toContain("FROM_CWD_PI");
    expect(launch.preload).not.toContain("FROM_CWD_AGENTS\n");
    expect(launch.preload).not.toContain("FROM_AGENT_DIR");
    expect(launch.preload).toContain("FROM_CWD_AGENTS_ONLY");
    expect(launch.preload).toContain("FROM_HOME_ONLY");
    expect(launch.preload).toContain("FROM_EXT_DIRECT");
    expect(launch.catalog).toEqual(
      expect.arrayContaining([
        path.join(cwd, ".pi", "skills", "shared", "SKILL.md"),
        path.join(cwd, ".agents", "skills", "cwd-agent-only", "SKILL.md"),
        path.join(homeDir, ".agents", "skills", "home-only", "SKILL.md"),
        extDirect,
      ]),
    );
  });

  it("expands @pack and { pack, preload, inherit }, handles optional entries, and fails closed on unknown packs", () => {
    const cwd = makeTempDir("pf-pack-cwd-");
    writeSkill(path.join(cwd, ".pi", "skills"), "tdd", "TDD_BODY");
    writeSkill(path.join(cwd, ".pi", "skills"), "review", "REVIEW_BODY");
    writeSkill(path.join(cwd, ".pi", "skills"), "ambient", "AMBIENT_BODY");

    const packs = {
      builder: { preload: ["tdd", { name: "optional-missing", required: false }], inherit: false },
    };
    const warnings: string[] = [];
    const fromPack = resolveDaemonChildSkills({
      skills: "@builder",
      packs,
      cwd,
      warn: (m) => warnings.push(m),
    })!;
    expect(fromPack.preload).toContain("TDD_BODY");
    expect(fromPack.catalog).toEqual([]);
    expect(warnings.some((w) => w.includes("optional-missing"))).toBe(true);

    // Caller override: explicit { required: true } overrides pack's { required: false } and fails closed.
    expect(() =>
      resolveDaemonChildSkills({
        skills: { pack: "builder", preload: ["review", { name: "optional-missing", required: true }], inherit: true },
        packs: { builder: { preload: ["tdd", { name: "optional-missing", required: false }], inherit: false } },
        cwd,
      }),
    ).toThrow(/Unknown skill "optional-missing"/);

    const extendedOk = resolveDaemonChildSkills({
      skills: { pack: "builder", preload: ["review"], inherit: true },
      packs,
      cwd,
    })!;
    expect(extendedOk.preload).toContain("TDD_BODY");
    expect(extendedOk.preload).toContain("REVIEW_BODY");
    expect(extendedOk.catalog.map((f) => path.basename(path.dirname(f))).sort()).toEqual(["ambient", "review", "tdd"]);

    expect(() => resolveDaemonChildSkills({ skills: "@unknown", packs, cwd })).toThrow(/Unknown skill pack "unknown"/);
  });
});

describe("FabricDaemonServer factory skills integration", () => {
  it("fails closed on startup when defaultSkills or healerSkills reference an unknown pack and cleanly releases DBs", async () => {
    const root = makeTempDir("pf-start-bad-pack-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(agentDir, { recursive: true });
    const offline = createTwoProviderOfflineModels();

    await expect(
      FabricDaemonServer.start({
        agentDir,
        runtimeDir,
        stateDir,
        buildHash: "badstart-1",
        maxShards: 1,
        idleExitMs: 0,
        inProcessShards: true,
        models: offline.models,
        listModels: offline.listModels,
        defaultModel: offline.defaultModel,
        skillHomeDir: "",
        skillPacks: { builder: { preload: ["tdd"], inherit: false } },
        factoryDefaultSkills: "@missing",
      }),
    ).rejects.toThrow(/Unknown skill pack "missing"/);

    // State directory SQLite handles were closed cleanly so a valid restart succeeds immediately.
    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "badstart-2",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models: offline.models,
      listModels: offline.listModels,
      defaultModel: offline.defaultModel,
      skillHomeDir: "",
      skillPacks: { builder: { preload: ["tdd"], inherit: false } },
      factoryDefaultSkills: "@builder",
    });
    cleanups.push(() => server.close());
    expect((await server.status()).buildHash).toBe("badstart-2");
  });

  it("resolves worktree effectiveCwd skills over repo root/agentDir, bridged extension skillPaths, and skillHomeDir", async () => {
    const prompts: string[] = [];
    const extRoot = makeTempDir("pf-ext-root-");
    const extSkillFile = writeSkill(extRoot, "ext-skill", "FROM_BRIDGED_EXT");
    const fakeHome = makeTempDir("pf-fake-home-");
    writeSkill(path.join(fakeHome, ".agents", "skills"), "home-skill", "FROM_FAKE_HOME");

    const h = await startServerHarness({
      onSystemPrompt: ({ systemText }) => prompts.push(systemText),
      serverOptions: {
        skillHomeDir: fakeHome,
        piExtensionFactories: [
          {
            name: "ext-skill-provider",
            factory: (pi: ExtensionAPI) => {
              pi.on("resources_discover", () => ({ skillPaths: [extSkillFile] }));
            },
          },
        ],
      },
    });

    // Repo main branch has REPO_SHARED; wt-branch has WORKTREE_SHARED.
    writeSkill(path.join(h.agentDir, "skills"), "shared", "FROM_AGENT_SHARED");
    writeSkill(path.join(h.repoDir, ".pi", "skills"), "shared", "FROM_REPO_SHARED");
    git(h.repoDir, "add", ".pi/skills");
    git(h.repoDir, "commit", "-q", "-m", "add repo skill");

    git(h.repoDir, "checkout", "-q", "-b", "wt-branch");
    writeSkill(path.join(h.repoDir, ".pi", "skills"), "shared", "FROM_WORKTREE_SHARED");
    git(h.repoDir, "add", ".pi/skills");
    git(h.repoDir, "commit", "-q", "-m", "override skill on branch");
    git(h.repoDir, "checkout", "-q", "main");

    const job = await h.client.factoryEnqueueJob({
      prompt: "Run with worktree skills",
      cwd: h.repoDir,
      worktree: true,
      autoMerge: false,
      baseRef: "wt-branch",
      skills: ["shared", "home-skill", "ext-skill"],
    });
    const done = await settledJob(h.client, job.id);
    expect(done.status).toBe("Completed");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("FROM_WORKTREE_SHARED");
    expect(prompts[0]).not.toContain("FROM_REPO_SHARED");
    expect(prompts[0]).not.toContain("FROM_AGENT_SHARED");
    expect(prompts[0]).toContain("FROM_FAKE_HOME");
    expect(prompts[0]).toContain("FROM_BRIDGED_EXT");
  }, 60_000);

  it("applies factoryDefaultSkills, isolates pack catalog on inherit:false, and honors explicit skills:false", async () => {
    const prompts: string[] = [];
    const h = await startServerHarness({
      onSystemPrompt: ({ systemText }) => prompts.push(systemText),
      serverOptions: {
        skillPacks: {
          builder: { preload: ["role-skill"], inherit: false },
        },
        factoryDefaultSkills: "@builder",
      },
    });
    writeSkill(path.join(h.repoDir, ".pi", "skills"), "role-skill", "ROLE_SKILL_BODY");
    writeSkill(path.join(h.repoDir, ".pi", "skills"), "workspace-ambient", "AMBIENT_BODY");

    // 1. Job omits skills -> inherits @builder (inherit: false -> no <available_skills> catalog bloat).
    const j1 = await h.client.factoryEnqueueJob({ prompt: "job-default", cwd: h.repoDir, worktree: false });
    expect((await settledJob(h.client, j1.id)).status).toBe("Completed");
    expect(prompts[0]).toContain("ROLE_SKILL_BODY");
    expect(prompts[0]).not.toContain("<available_skills>");
    expect(prompts[0]).not.toContain("workspace-ambient");

    // 2. Job passes skills: false -> overrides factoryDefaultSkills and strips skills completely.
    const j2 = await h.client.factoryEnqueueJob({ prompt: "job-none", cwd: h.repoDir, worktree: false, skills: false });
    expect((await settledJob(h.client, j2.id)).status).toBe("Completed");
    expect(prompts[1]).not.toContain("ROLE_SKILL_BODY");
    expect(prompts[1]).not.toContain("<available_skills>");

    // 3. Job overrides inherit: true -> keeps pack preload AND exposes ambient workspace skills in <available_skills>.
    const j3 = await h.client.factoryEnqueueJob({
      prompt: "job-inherit",
      cwd: h.repoDir,
      worktree: false,
      skills: { pack: "builder", inherit: true },
    });
    expect((await settledJob(h.client, j3.id)).status).toBe("Completed");
    expect(prompts[2]).toContain("ROLE_SKILL_BODY");
    expect(prompts[2]).toContain("<available_skills>");
    expect(prompts[2]).toContain("workspace-ambient");
  }, 60_000);

  it("rejects unknown packs, conflicting skills+payload.skills, and path separators on RPC and guest bridge", async () => {
    const bridgeErrors: unknown[] = [];
    const h = await startServerHarness({
      serverOptions: {
        skillPacks: { known: { preload: ["role-skill"], inherit: false } },
      },
    });
    writeSkill(path.join(h.repoDir, ".pi", "skills"), "role-skill", "ROLE_SKILL_BODY");

    // RPC fail-closed checks
    await expect(
      h.client.factoryEnqueueJob({ prompt: "bad", cwd: h.repoDir, skills: "@missing" }),
    ).rejects.toThrow(/Unknown skill pack "missing"/);
    await expect(
      h.client.factoryEnqueueJob({
        prompt: "dup",
        cwd: h.repoDir,
        skills: ["role-skill"],
        payload: { prompt: "dup", skills: "@known" },
      }),
    ).rejects.toThrow(/both skills and payload\.skills/);
    await expect(
      h.client.factoryEnqueueJob({ prompt: "path", cwd: h.repoDir, skills: ["dir/skill"] }),
    ).rejects.toThrow(/is a path/);
    await expect(
      h.client.factoryUpsertSchedule({
        id: "sched-bad-top",
        name: "sched-bad-top",
        kind: "interval",
        intervalMs: 60_000,
        skills: "@missing",
        payload: { prompt: "hi" },
        cwd: h.repoDir,
      }),
    ).rejects.toThrow(/Unknown skill pack "missing"/);
    await expect(
      h.client.factoryUpsertSchedule({
        id: "sched-bad-payload",
        name: "sched-bad-payload",
        kind: "interval",
        intervalMs: 60_000,
        payload: { prompt: "hi", skills: "@missing" },
        cwd: h.repoDir,
      }),
    ).rejects.toThrow(/Unknown skill pack "missing"/);
    await expect(
      h.client.factoryUpsertSchedule({
        id: "sched-dup",
        name: "sched-dup",
        kind: "interval",
        intervalMs: 60_000,
        skills: "@known",
        payload: { prompt: "hi", skills: "@known" },
        cwd: h.repoDir,
      }),
    ).rejects.toThrow(/both skills and payload\.skills/);
    await expect(
      h.client.factoryUpsertActor({
        name: "bad-actor",
        cwd: h.repoDir,
        definition: { instructions: "hi", skills: "@missing" },
      }),
    ).rejects.toThrow(/Unknown skill pack "missing"/);

    // Guest bridge (fabric_exec inside daemon shard) fail-closed checks
    h.offline.primary.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall("fabric_exec", {
              code: `
                const out = {};
                try {
                  await factory.enqueue({ prompt: "x", skills: "@missing" });
                } catch (e) { out.enqueue = String(e.message || e); }
                try {
                  await factory.schedule({ id: "b-sched", name: "b-sched", kind: "interval", intervalMs: 60000, skills: "@missing", payload: { prompt: "x" } });
                } catch (e) { out.schedule = String(e.message || e); }
                try {
                  await factory.upsertActor({ name: "b-actor", definition: { instructions: "hi", skills: "@missing" } });
                } catch (e) { out.actor = String(e.message || e); }
                return out;
              `,
            }),
          ],
          { stopReason: "toolUse" },
        ),
      (ctx) => {
        bridgeErrors.push(ctx.messages.at(-1));
        return fauxAssistantMessage("bridge-checked");
      },
    ]);
    const bridgeJob = await h.client.factoryEnqueueJob({
      prompt: "probe bridge",
      cwd: h.repoDir,
      worktree: false,
      skills: false,
    });
    const bridgeDone = await settledJob(h.client, bridgeJob.id);
    expect(bridgeDone.status).toBe("Completed");
    const toolText = JSON.stringify(bridgeErrors[0] ?? "");
    expect(toolText).toContain("Fabric action factory.enqueue failed");
    expect(toolText).toContain("Fabric action factory.schedule failed");
    expect(toolText).toContain("Fabric action factory.upsertActor failed");
    expect((await h.client.factoryListSchedules()).schedules.some((s) => s.id === "b-sched")).toBe(false);
    expect((await h.client.factoryListActors(h.repoDir)).actors.some((a) => a.name === "b-actor")).toBe(false);
  }, 60_000);

  it("gives actors defaultModel alias failover, defaultSkills, frozen prompt-cache hits across turns, and invalidates on upsert", async () => {
    const calls: Array<{ provider: string; systemText: string }> = [];
    const h = await startServerHarness({
      initRepo: true,
      failPrimaryOnce: true,
      onSystemPrompt: ({ provider, systemText }) => calls.push({ provider, systemText }),
      fabricConfig: {
        models: {
          aliases: {
            smart: ["offline/primary", "backup/fallback"],
          },
        },
        agents: {
          factory: {
            defaultModel: "smart",
            defaultSkills: "@reviewer",
          },
        },
        skills: {
          packs: {
            reviewer: { preload: ["rev-skill"], inherit: false },
          },
        },
      },
    });
    const revSkillFile = writeSkill(path.join(h.repoDir, ".pi", "skills"), "rev-skill", "REV_V1_BODY");

    await h.client.factoryUpsertActor({
      name: "rev-actor",
      cwd: h.repoDir,
      definition: { instructions: "You review diffs." },
    });

    // Turn 1: primary throws once -> failover retries on backup/fallback with @reviewer preloaded.
    const t1 = await h.client.factoryAskActor("rev-actor", "Review diff 1", undefined, 15_000, h.repoDir);
    expect((t1.result as { text?: string }).text).toBe("done:backup/fallback");
    expect(calls.map((c) => c.provider)).toEqual(["offline/primary", "backup/fallback"]);
    expect(calls[1]?.systemText).toContain("REV_V1_BODY");
    expect(calls[1]?.systemText).not.toContain("<available_skills>");

    // Mutate SKILL.md on disk WITHOUT updating actor: Turn 2 must serve the frozen cached prompt verbatim.
    fs.writeFileSync(revSkillFile, "---\nname: rev-skill\ndescription: rev-skill description\n---\nREV_V2_BODY\n", "utf8");
    const t2 = await h.client.factoryAskActor("rev-actor", "Review diff 2", undefined, 15_000, h.repoDir);
    expect((t2.result as { text?: string }).text).toBe("done:offline/primary");
    expect(calls[2]?.systemText).toBe(calls[1]?.systemText);
    expect(calls[2]?.systemText).toContain("REV_V1_BODY");
    expect(calls[2]?.systemText).not.toContain("REV_V2_BODY");

    // Upsert actor (bumps updatedAt and evicts actor skills cache): Turn 3 observes REV_V2_BODY.
    await h.client.factoryUpsertActor({
      name: "rev-actor",
      cwd: h.repoDir,
      definition: { instructions: "You review diffs thoroughly." },
    });
    const t3 = await h.client.factoryAskActor("rev-actor", "Review diff 3", undefined, 15_000, h.repoDir);
    expect((t3.result as { text?: string }).text).toBe("done:offline/primary");
    expect(calls[3]?.systemText).toContain("REV_V2_BODY");
    expect(calls[3]?.systemText).toContain("You review diffs thoroughly.");
  }, 60_000);

  it("reconciles .pi/factory.json schedules[].skills and actors[].definition.skills and fails closed on conflicts or unknown packs", async () => {
    const root = makeTempDir("pf-manifest-skills-");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
    cleanups.push(() => store.close());

    const writeManifest = (doc: unknown) => {
      fs.writeFileSync(path.join(repoDir, ".pi", "factory.json"), JSON.stringify(doc, null, 2), "utf8");
    };

    writeManifest({
      version: 1,
      schedules: [
        {
          id: "nightly",
          kind: "cron",
          cronExpr: "0 * * * *",
          prompt: "Check repo",
          skills: "@builder",
        },
      ],
      actors: [
        {
          id: "triage",
          definition: {
            instructions: "Triage incoming work.",
            skills: { pack: "builder", preload: ["extra"] },
          },
        },
      ],
    });

    const okSync = reconcileRepoManifest(store, repoDir, { knownSkillPacks: new Set(["builder"]) });
    expect(okSync.synced).toBe(true);
    expect(okSync.error).toBeUndefined();
    const sched = store.listSchedules().find((s) => s.name === "nightly")!;
    expect(sched.payload.skills).toBe("@builder");
    const actor = store.getActor("triage", repoDir)!;
    expect(actor.definition.skills).toEqual({ pack: "builder", preload: ["extra"] });

    // Conflict: both skills and payload.skills fails closed and preserves existing DB entries.
    writeManifest({
      version: 1,
      schedules: [
        {
          id: "nightly",
          kind: "cron",
          cronExpr: "0 * * * *",
          skills: "@builder",
          payload: { prompt: "Check repo", skills: ["tdd"] },
        },
      ],
    });
    const dupSync = reconcileRepoManifest(store, repoDir, { knownSkillPacks: new Set(["builder"]) });
    expect(dupSync.synced).toBe(false);
    expect(dupSync.error).toContain("cannot specify both skills and payload.skills");
    expect(store.listSchedules().find((s) => s.name === "nightly")?.payload.skills).toBe("@builder");
    expect(store.getRepo(repoDir)?.lastError).toContain("cannot specify both skills and payload.skills");

    // Unknown pack fails closed and preserves existing DB entries.
    writeManifest({
      version: 1,
      actors: [
        {
          id: "triage",
          definition: { instructions: "Updated", skills: "@does-not-exist" },
        },
      ],
    });
    const unknownPackSync = reconcileRepoManifest(store, repoDir, { knownSkillPacks: new Set(["builder"]) });
    expect(unknownPackSync.synced).toBe(false);
    expect(unknownPackSync.error).toContain('Unknown skill pack "does-not-exist"');
    expect(store.getActor("triage", repoDir)?.definition.instructions).toBe("Triage incoming work.");
  });

  it("forwards healerSkills (including explicit false override) into EnqueueLlmHeal payloads", async () => {
    const runHealerCase = async (healerSkills: "@healer" | false) => {
      const root = makeTempDir("pf-healer-skills-");
      const store = await DaemonFactoryStore.open(path.join(root, "factory.sqlite"));
      cleanups.push(() => store.close());
      const decisionStore = new DecisionStore(
        new MeshStore(path.join(root, ".pi", "fabric", "mesh"), 256 * 1024, 1_000),
        { id: "healer", name: "healer", kind: "main" },
      );
      const enqueued: Array<Record<string, unknown>> = [];
      const healer = new DaemonFactoryHealer({
        store,
        enabled: true,
        allowLlmHeal: true,
        maxDeterministicAttempts: 0,
        maxLlmAttempts: 1,
        baseRetryDelayMs: 10,
        healerSkills,
        isBreakerOpen: () => false,
        mergeWorktree: async () => ({
          merged: false,
          strategy: "merge",
          branch: "b",
          targetBranch: "main",
          cleanedUp: false,
        }),
        retryJob: (jobId) => store.retryJob(jobId),
        enqueueHealJob: (params) => {
          if (params.payload) enqueued.push(params.payload);
          return store.enqueueJob(params);
        },
        raiseDecision: ({ title, body, options }) =>
          decisionStore.raise({ kind: "question", title, body, ...(options ? { options } : {}) }),
        emitEvent: () => undefined,
      });
      cleanups.push(() => healer.close());

      healer.handleEvent({
        seq: 1,
        id: "ev-park",
        topic: "factory.worktree.parked",
        source: "server",
        jobId: "orig-1",
        conversationId: "job:orig-1",
        cwd: root,
        payload: { parkReason: "conflicts", conflicts: ["conflict.ts"] },
        createdAt: Date.now(),
      });

      await waitFor(() => (enqueued.length > 0 ? enqueued[0] : undefined), 5_000, "LLM heal job enqueued");
      return enqueued[0]!;
    };

    const withPack = await runHealerCase("@healer");
    expect(withPack.origin).toBe("healer");
    expect(withPack.skills).toBe("@healer");

    const withFalse = await runHealerCase(false);
    expect(withFalse.origin).toBe("healer");
    expect(withFalse.skills).toBe(false);
  });
});

describe("daemon CLI skill pack and inherit flags", () => {
  const mockCliClient = () => {
    const client = {
      factoryEnqueueJob: vi.fn(async () => ({ id: "job-1", status: "Queued", pool: "default" })),
      factoryUpsertSchedule: vi.fn(async (p: unknown) => ({ id: "s1", ...(p as object) })),
      factoryUpsertActor: vi.fn(async (p: unknown) => ({ id: "a1", name: "a1", ...(p as object) })),
      factoryGetActor: vi.fn(async () => ({
        id: "actor-1",
        name: "reviewer",
        enabled: true,
        cwd: "/tmp/repo",
        definition: {
          instructions: "Review",
          model: "smart",
          skills: "@builder",
        },
      })),
      close: vi.fn(),
    };
    vi.spyOn(FabricDaemonClient, "connectExisting").mockResolvedValue(client as unknown as FabricDaemonClient);
    let stdout = "";
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stdout += String(chunk);
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as typeof process.stderr.write);
    return { client, getStdout: () => stdout };
  };

  it("forwards --skill, --skill-pack, and --no-inherit-skills across enqueue, schedule, actor upsert, and actor get", async () => {
    const m = mockCliClient();

    await runDaemonCli(["jobs", "enqueue", "run pack", "--skill-pack", "builder"]);
    expect(m.client.factoryEnqueueJob).toHaveBeenLastCalledWith(expect.objectContaining({ skills: "@builder" }));

    await runDaemonCli(["jobs", "enqueue", "combo", "--skill-pack", "@builder", "--skill", "extra", "--no-inherit-skills"]);
    expect(m.client.factoryEnqueueJob).toHaveBeenLastCalledWith(
      expect.objectContaining({ skills: { pack: "builder", preload: ["extra"], inherit: false } }),
    );

    await runDaemonCli(["jobs", "enqueue", "strip", "--no-inherit-skills"]);
    expect(m.client.factoryEnqueueJob).toHaveBeenLastCalledWith(expect.objectContaining({ skills: false }));

    await runDaemonCli([
      "schedules",
      "upsert",
      "sched-1",
      "--cron",
      "0 * * * *",
      "--prompt",
      "p",
      "--skill-pack",
      "builder",
      "--no-inherit-skills",
    ]);
    expect(m.client.factoryUpsertSchedule).toHaveBeenLastCalledWith(
      expect.objectContaining({ skills: { pack: "builder", inherit: false } }),
    );

    await runDaemonCli(["actors", "upsert", "rev", "--system-prompt", "hi", "--skill", "a", "--no-inherit-skills"]);
    expect(m.client.factoryUpsertActor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        definition: expect.objectContaining({ skills: { preload: ["a"], inherit: false } }),
      }),
    );

    await runDaemonCli(["actors", "get", "reviewer"]);
    expect(m.getStdout()).toContain('Skills:  "@builder"');

    await expect(runDaemonCli(["jobs", "enqueue", "bad", "--skill", "dir/name"])).rejects.toThrow(/not a path/);
    await expect(runDaemonCli(["jobs", "enqueue", "bad", "--skill-pack", "__proto__"])).rejects.toThrow(
      /Invalid --skill-pack/,
    );
  });
});
