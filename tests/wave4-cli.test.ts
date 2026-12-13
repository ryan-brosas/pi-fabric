import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatCliUsage, parseFabricCliArgs } from "../src/cli/args.js";
import { runDecisionsCli } from "../src/cli/decisions.js";
import {
  runDoctorCli,
  runMemoryCli,
  runProgramsCli,
  runStatusCli,
} from "../src/cli/inspect.js";
import { DecisionStore } from "../src/decisions/store.js";
import { MEMORY_CACHE_VERSION } from "../src/memory/index.js";
import { appendObservation } from "../src/memory/observations.js";
import { openMemoryFtsIndex } from "../src/memory/sqlite-fts.js";
import { MeshStore } from "../src/mesh/store.js";
import {
  globalProgramsDirectory,
  ProgramStore,
} from "../src/programs/store.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const makeWorkspace = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-wave4-cli-"));
  tempDirs.push(root);
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  const runtimeDir = path.join(root, "runtime");
  const stateDir = path.join(root, "state");
  const meshRoot = path.join(root, "mesh");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(meshRoot, { recursive: true });
  return { root, cwd, agentDir, runtimeDir, stateDir, meshRoot };
};

const capture = async (
  fn: (
    argv: string[],
    io: {
      stdout: { write: (chunk: string) => boolean };
      stderr: { write: (chunk: string) => boolean };
    },
  ) => Promise<number>,
  argv: string[],
) => {
  let stdout = "";
  let stderr = "";
  const code = await fn(argv, {
    stdout: {
      write: (chunk: string) => {
        stdout += chunk;
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        stderr += chunk;
        return true;
      },
    },
  });
  return { code, stdout, stderr };
};

describe("pi-fabric CLI inspect subcommands & args", () => {
  it("recognizes doctor, status, programs, memory in CLI arg parsing and usage", () => {
    for (const sub of ["doctor", "status", "programs", "memory"] as const) {
      const parsed = parseFabricCliArgs([sub, "--json"]);
      expect(parsed.subcommand).toBe(sub);
      expect(parsed.subcommandArgv).toEqual(["--json"]);
    }
    const usage = formatCliUsage();
    expect(usage).toContain("doctor");
    expect(usage).toContain("status");
    expect(usage).toContain("programs <list|show>");
    expect(usage).toContain("memory <status|observations>");
  });

  it("runDoctorCli checks node, sqlite fts5, config validity, daemon state, and rejects bad args", async () => {
    const { cwd, agentDir, runtimeDir, stateDir } = makeWorkspace();
    const ok = await capture(runDoctorCli, [
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--runtime-dir",
      runtimeDir,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(ok.code).toBe(0);
    const parsed = JSON.parse(ok.stdout) as {
      ok: boolean;
      checks: Array<{ name: string; ok: boolean; fts5?: boolean; running?: boolean }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.checks.find((c) => c.name === "node")?.ok).toBe(true);
    expect(parsed.checks.find((c) => c.name === "sqlite")).toMatchObject({ ok: true, fts5: true });
    expect(parsed.checks.find((c) => c.name === "daemon")).toMatchObject({ ok: true, running: false });

    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "fabric.json"), "{ invalid json", "utf8");
    const broken = await capture(runDoctorCli, [
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--runtime-dir",
      runtimeDir,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(broken.code).toBe(1);
    const brokenJson = JSON.parse(broken.stdout) as {
      ok: boolean;
      checks: Array<{ name: string; ok: boolean; status?: string }>;
    };
    expect(brokenJson.ok).toBe(false);
    expect(brokenJson.checks.find((c) => c.name === "projectConfig")).toMatchObject({
      ok: false,
      status: "invalid",
    });

    const badFlag = await capture(runDoctorCli, ["--bogus"]);
    expect(badFlag.code).toBe(2);
    expect(badFlag.stderr).toContain("Unknown option: --bogus");
  });

  it("runStatusCli reports offline daemon status and counts programs/observations", async () => {
    const { cwd, agentDir, runtimeDir, stateDir } = makeWorkspace();
    await new ProgramStore(path.join(cwd, ".pi", "fabric", "programs")).save(
      { name: "proj.helper", kind: "fabric", kernel: "typescript", code: "return 1;" },
      "typescript",
    );
    appendObservation({
      agentDir,
      cwd,
      kind: "fact",
      scope: "project",
      content: "Project uses vitest for incremental verification.",
    });

    const res = await capture(runStatusCli, [
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--runtime-dir",
      runtimeDir,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(res.code).toBe(0);
    const data = JSON.parse(res.stdout) as {
      daemon: { running: boolean };
      programs: { project: number; global: number; total: number };
      observations: { total: number };
      memoryFts: { exists: boolean };
    };
    expect(data.daemon.running).toBe(false);
    expect(data.programs).toEqual({ project: 1, global: 0, total: 1 });
    expect(data.observations.total).toBe(1);
    expect(data.memoryFts.exists).toBe(false);
  });

  it("runProgramsCli lists across project/global scopes, filters, and shows records", async () => {
    const { cwd, agentDir } = makeWorkspace();
    const projectStore = new ProgramStore(path.join(cwd, ".pi", "fabric", "programs"));
    const globalStore = new ProgramStore(globalProgramsDirectory(agentDir));
    const projSaved = await projectStore.save(
      { name: "alpha.check", kind: "fabric", kernel: "typescript", code: "return 'proj';" },
      "typescript",
    );
    await projectStore.promote(projSaved.record.digest);
    await globalStore.save(
      { name: "beta.util", kind: "fabric", kernel: "python", code: "return 'glob'" },
      "python",
    );

    const allRes = await capture(runProgramsCli, [
      "list",
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--json",
    ]);
    expect(allRes.code).toBe(0);
    const allJson = JSON.parse(allRes.stdout) as {
      count: number;
      programs: Array<{ name: string; scope: string; status: string }>;
    };
    expect(allJson.count).toBe(2);
    expect(allJson.programs.map((p) => `${p.scope}:${p.name}:${p.status}`)).toEqual([
      "project:alpha.check:promoted",
      "global:beta.util:candidate",
    ]);

    const filtered = await capture(runProgramsCli, [
      "list",
      "--scope",
      "global",
      "--status",
      "candidate",
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--json",
    ]);
    expect(filtered.code).toBe(0);
    expect(JSON.parse(filtered.stdout).programs.map((p: { name: string }) => p.name)).toEqual(["beta.util"]);

    const shown = await capture(runProgramsCli, [
      "show",
      "alpha.check",
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--json",
    ]);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      scope: "project",
      name: "alpha.check",
      status: "promoted",
      code: "return 'proj';",
    });

    const missing = await capture(runProgramsCli, [
      "show",
      "missing.prog",
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
    ]);
    expect(missing.code).toBe(1);

    const badSub = await capture(runProgramsCli, ["nope"]);
    expect(badSub.code).toBe(2);
  });

  it("runMemoryCli reports FTS index stats and filters observations", async () => {
    const { cwd, agentDir } = makeWorkspace();
    const indexDir = path.join(agentDir, "fabric", "memory-index");
    const fts = await openMemoryFtsIndex(indexDir);
    expect(fts).toBeDefined();
    fts!.syncShards([
      {
        cacheVersion: MEMORY_CACHE_VERSION,
        kind: "shard",
        mtime: Date.now(),
        size: 128,
        sourceHash: "h1",
        branches: "active",
        lineageFingerprint: "fp1",
        policy: "default",
        cacheBytes: 0,
        cacheSourceRatio: 0,
        sessionFile: "/tmp/s1.jsonl",
        sessionId: "s1",
        totalEntryCount: 1,
        indexCoverage: { complete: true, reasons: [] },
        entries: [
          {
            sessionFile: "/tmp/s1.jsonl",
            sessionId: "s1",
            index: 0,
            entryId: "e0",
            parentId: null,
            type: "message",
            role: "user",
            toolName: null,
            text: "Remember sqlite fts5 ranking fusion works offline",
            timestamp: Date.now(),
            isError: false,
            truncated: false,
          },
        ],
      },
    ]);
    fts!.close();

    appendObservation({
      agentDir,
      cwd,
      kind: "correction",
      scope: "project",
      content: "Never bypass prepack artifact verification.",
      tags: ["build"],
    });
    appendObservation({
      agentDir,
      cwd,
      kind: "preference",
      scope: "global",
      content: "Prefer bun run typecheck over tsc --watch.",
    });

    const statusRes = await capture(runMemoryCli, [
      "status",
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--json",
    ]);
    expect(statusRes.code).toBe(0);
    expect(JSON.parse(statusRes.stdout)).toMatchObject({
      fts: { exists: true, sessions: 1, entries: 1 },
      observations: { project: 1, global: 1, total: 2 },
    });

    const obsRes = await capture(runMemoryCli, [
      "observations",
      "--scope",
      "project",
      "--kind",
      "correction",
      "--query",
      "prepack",
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--json",
    ]);
    expect(obsRes.code).toBe(0);
    const obsJson = JSON.parse(obsRes.stdout) as {
      total: number;
      observations: Array<{ content: string; scope: string }>;
    };
    expect(obsJson.total).toBe(1);
    expect(obsJson.observations[0]?.content).toContain("prepack");

    expect((await capture(runMemoryCli, ["bogus"])).code).toBe(2);
  });
});

describe("pi-fabric decisions CLI --all batch triage", () => {
  const seedDecisions = async (meshRoot: string) => {
    const store = new DecisionStore(new MeshStore(meshRoot, 64 * 1024, 500), {
      id: "session:main",
      name: "main",
      kind: "main",
      sessionId: "main",
    });
    const d1 = await store.raise({
      kind: "approval",
      title: "Approve write A",
      holder: "user",
      options: [{ id: "approve", label: "Approve" }],
    });
    const d2 = await store.raise({
      kind: "approval",
      title: "Approve write B",
      holder: "supervisor:worker",
      options: [{ id: "approve", label: "Approve" }],
    });
    return { store, d1, d2 };
  };

  it("answers all matching open decisions and respects --holder", async () => {
    const { meshRoot } = makeWorkspace();
    const { store, d1, d2 } = await seedDecisions(meshRoot);

    const holderBatch = await capture(runDecisionsCli, [
      "answer",
      "--root",
      meshRoot,
      "--all",
      "--holder",
      "supervisor:worker",
      "--option",
      "approve",
      "--json",
    ]);
    expect(holderBatch.code).toBe(0);
    const parsedHolder = JSON.parse(holderBatch.stdout) as {
      count: number;
      records: Array<{ id: string; status: string }>;
    };
    expect(parsedHolder.count).toBe(1);
    expect(parsedHolder.records[0]?.id).toBe(d2.id);
    expect((await store.get(d1.id))?.status).toBe("open");

    const cancelRest = await capture(runDecisionsCli, [
      "cancel",
      "--root",
      meshRoot,
      "--all",
      "--json",
    ]);
    expect(cancelRest.code).toBe(0);
    const parsedCancel = JSON.parse(cancelRest.stdout) as {
      count: number;
      records: Array<{ id: string; status: string }>;
    };
    expect(parsedCancel.count).toBe(1);
    expect(parsedCancel.records[0]?.id).toBe(d1.id);
    expect(parsedCancel.records[0]?.status).toBe("cancelled");

    const empty = await capture(runDecisionsCli, [
      "answer",
      "--root",
      meshRoot,
      "--all",
      "--option",
      "approve",
    ]);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toBe("No open decisions\n");
  });

  it("rejects --all with positional id and atomically blocks --answerer agent on user-held decisions", async () => {
    const { meshRoot } = makeWorkspace();
    const { store, d1, d2 } = await seedDecisions(meshRoot);

    const conflict = await capture(runDecisionsCli, [
      "answer",
      "--root",
      meshRoot,
      "--all",
      d1.id,
      "--option",
      "approve",
    ]);
    expect(conflict.code).toBe(2);
    expect(conflict.stderr).toContain("answer --all takes no decision id");

    // Agent batch must fail BEFORE settling d2 if any matched open record (d1) is user-held.
    const blocked = await capture(runDecisionsCli, [
      "answer",
      "--root",
      meshRoot,
      "--all",
      "--option",
      "approve",
      "--answerer",
      "agent",
    ]);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("held by the user");
    expect((await store.get(d1.id))?.status).toBe("open");
    expect((await store.get(d2.id))?.status).toBe("open");
  });

  it("runDoctorCli emits non-failing warnings for legacy agents.runner and legacy daemon state dirs", async () => {
    const { cwd, agentDir, runtimeDir } = makeWorkspace();
    fs.writeFileSync(path.join(agentDir, "fabric.json"), JSON.stringify({ agents: { runner: "pi" } }), "utf8");
    const stateDir = path.join(agentDir, "fabric-daemon", "v1");
    const legacyDir = path.join(agentDir, "fabric-daemon", "old-state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(legacyDir, { recursive: true });

    const res = await capture(runDoctorCli, [
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--runtime-dir",
      runtimeDir,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    expect(res.code).toBe(0);
    const report = JSON.parse(res.stdout) as { ok: boolean; warnings?: string[] };
    expect(report.ok).toBe(true);
    expect(report.warnings?.some((w) => w.includes('agents.runner: "pi"'))).toBe(true);
    expect(report.warnings?.some((w) => w.includes("old-state"))).toBe(true);
  });
});
