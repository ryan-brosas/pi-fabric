import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runProgramsCli, runStatusCli } from "../src/cli/inspect.js";
import { normalizeFabricConfig } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { runFabricProgramsCommand, runHostProgram, type ProgramHostDeps } from "../src/programs/host.js";
import {
  createGlobalProgramStore,
  globalProgramsDirectory,
  MAX_PROGRAM_CODE_CHARS,
  programDigest,
  programInputError,
  ProgramStore,
  programsDirectory,
  userGlobalProgramsDirectory,
} from "../src/programs/store.js";
import { ProgramsProvider } from "../src/providers/programs-provider.js";
import { rmTempSync } from "./fixtures/temp-cleanup.js";

const tempDirs: string[] = [];
const registries: ActionRegistry[] = [];

afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.close()));
  for (const dir of tempDirs.splice(0)) {
    rmTempSync(dir);
  }
});

const makeWorkspace = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-global-programs-"));
  tempDirs.push(root);
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  const runtimeDir = path.join(root, "runtime");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  return { root, cwd, agentDir, runtimeDir, stateDir };
};

const captureCli = async (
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

describe("global ~/.pi/agent/fabric-programs/ loader", () => {
  it("resolves userGlobalProgramsDirectory alongside globalProgramsDirectory", () => {
    const customAgent = path.join(os.tmpdir(), "custom-agent-dir");
    expect(userGlobalProgramsDirectory(customAgent)).toBe(path.join(customAgent, "fabric-programs"));
    expect(globalProgramsDirectory(customAgent)).toBe(path.join(customAgent, "fabric", "programs"));

    const previous = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = customAgent;
      expect(userGlobalProgramsDirectory()).toBe(path.join(customAgent, "fabric-programs"));
      delete process.env.PI_CODING_AGENT_DIR;
      expect(userGlobalProgramsDirectory()).toBe(path.join(os.homedir(), ".pi", "agent", "fabric-programs"));
    } finally {
      if (previous !== undefined) process.env.PI_CODING_AGENT_DIR = previous;
      else delete process.env.PI_CODING_AGENT_DIR;
    }
  });

  it("loads .ts and .py programs with manifest.json metadata, skips exclusions/invalid files, and tolerates missing source dirs", async () => {
    const { agentDir } = makeWorkspace();
    const missingDir = path.join(agentDir, "does-not-exist");
    const sourceDir = userGlobalProgramsDirectory(agentDir);
    const store = new ProgramStore(globalProgramsDirectory(agentDir), [missingDir, sourceDir]);

    expect(await store.list()).toEqual([]);
    await expect(store.resolve("absent")).rejects.toThrow(/Unknown program: absent/);

    fs.mkdirSync(sourceDir, { recursive: true });
    const tsCode = "return { doubled: (input?.n ?? 0) * 2 };\n";
    const pyCode = "return {'msg': 'hi'}\n";
    const schema = {
      type: "object",
      required: ["n"],
      properties: { n: { type: "number" } },
      additionalProperties: false,
    };
    fs.writeFileSync(path.join(sourceDir, "doubler.ts"), tsCode, "utf8");
    fs.writeFileSync(path.join(sourceDir, "py-greeter.py"), pyCode, "utf8");
    fs.writeFileSync(path.join(sourceDir, "types.d.ts"), "export type X = string;\n", "utf8");
    fs.writeFileSync(path.join(sourceDir, "doubler.test.ts"), "expect(1).toBe(1);\n", "utf8");
    fs.writeFileSync(path.join(sourceDir, "README.md"), "# docs\n", "utf8");
    fs.writeFileSync(path.join(sourceDir, "BadName.ts"), "return 1;\n", "utf8");
    fs.writeFileSync(path.join(sourceDir, "empty.ts"), "   \n", "utf8");
    fs.writeFileSync(path.join(sourceDir, "oversized.ts"), "x".repeat(MAX_PROGRAM_CODE_CHARS + 1), "utf8");
    fs.writeFileSync(
      path.join(sourceDir, "manifest.json"),
      JSON.stringify({
        doubler: { description: "Doubles input.n", inputSchema: schema },
        "py-greeter": { description: "Python greeter" },
      }),
      "utf8",
    );

    const listed = await store.list();
    expect(listed.map((item) => `${item.name}:${item.kernel}:${item.status}`)).toEqual([
      "doubler:typescript:promoted",
      "py-greeter:python:promoted",
    ]);
    expect(listed.find((item) => item.name === "doubler")?.description).toBe("Doubles input.n");
    expect(listed.find((item) => item.name === "py-greeter")?.description).toBe("Python greeter");

    const resolvedTs = await store.resolve("doubler", { requirePromoted: true });
    const expectedDigest = programDigest({
      kind: "fabric",
      kernel: "typescript",
      code: tsCode,
      inputSchema: schema,
    });
    expect(resolvedTs).toMatchObject({
      version: 1,
      name: "doubler",
      kind: "fabric",
      kernel: "typescript",
      code: tsCode,
      description: "Doubles input.n",
      inputSchema: schema,
      digest: expectedDigest,
      status: "promoted",
    });
    expect((await store.resolve(`doubler@${expectedDigest.slice(0, 12)}`)).digest).toBe(expectedDigest);
    expect((await store.resolve(expectedDigest)).digest).toBe(expectedDigest);
    expect(programInputError(resolvedTs, { n: "bad" })).toBeDefined();
    expect(programInputError(resolvedTs, { n: 5 })).toBeUndefined();

    await expect(store.resolve("types.d")).rejects.toThrow(/Unknown program/);
    await expect(store.resolve("doubler.test")).rejects.toThrow(/Unknown program/);
    await expect(store.resolve("oversized")).rejects.toThrow(/Unknown program/);
    await expect(store.resolve("empty")).rejects.toThrow(/Unknown program/);
  });

  it("lets structured JSON records in this.directory win over duplicate source-directory programs", async () => {
    const { agentDir } = makeWorkspace();
    const sourceDir = userGlobalProgramsDirectory(agentDir);
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "shared.ts"), "return 'from-source';\n", "utf8");

    const store = createGlobalProgramStore(agentDir);
    expect((await store.resolve("shared")).code).toBe("return 'from-source';\n");

    const saved = await store.save({ name: "shared", code: "return 'from-structured';" }, "typescript");
    const listed = await store.list({ name: "shared" });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.digest).toBe(saved.record.digest);
    expect(listed[0]?.status).toBe("candidate");

    const resolved = await store.resolve("shared");
    expect(resolved.code).toBe("return 'from-structured';");
    expect(resolved.digest).toBe(saved.record.digest);
  });

  it("surfaces ~/.pi/agent/fabric-programs in /fabric programs list, host runs, and CLI inspect", async () => {
    const { cwd, agentDir, runtimeDir, stateDir } = makeWorkspace();
    const userProgramsDir = userGlobalProgramsDirectory(agentDir);
    fs.mkdirSync(userProgramsDir, { recursive: true });
    fs.writeFileSync(path.join(userProgramsDir, "global-hi.ts"), "return { hi: input?.who ?? 'world' };\n", "utf8");
    fs.writeFileSync(
      path.join(userProgramsDir, "manifest.json"),
      JSON.stringify({ "global-hi": { description: "Global greeting helper" } }),
      "utf8",
    );

    const statusRes = await captureCli(runStatusCli, [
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
    expect(statusRes.code).toBe(0);
    expect(JSON.parse(statusRes.stdout).programs).toEqual({ project: 0, global: 1, total: 1 });

    const listRes = await captureCli(runProgramsCli, [
      "list",
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--json",
    ]);
    expect(listRes.code).toBe(0);
    expect(JSON.parse(listRes.stdout)).toMatchObject({
      count: 1,
      programs: [
        {
          name: "global-hi",
          scope: "global",
          status: "promoted",
          kernel: "typescript",
          description: "Global greeting helper",
        },
      ],
    });

    const showRes = await captureCli(runProgramsCli, [
      "show",
      "global-hi",
      "--cwd",
      cwd,
      "--agent-dir",
      agentDir,
      "--json",
    ]);
    expect(showRes.code).toBe(0);
    expect(JSON.parse(showRes.stdout)).toMatchObject({
      scope: "global",
      name: "global-hi",
      status: "promoted",
    });

    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const registry = new ActionRegistry();
      registries.push(registry);
      const config = normalizeFabricConfig({ fullCodeMode: false, executor: { kernel: "typescript" } });
      let service: FabricExecutionService | undefined;
      registry.register(
        new ProgramsProvider(
          new ProgramStore(programsDirectory(cwd)),
          () => "typescript",
          (id) => service?.nestedProgramRunner(id),
          createGlobalProgramStore(),
        ),
      );
      service = new FabricExecutionService(registry, config);
      const notify = vi.fn();
      const sendMessage = vi.fn();
      const context = {
        cwd,
        hasUI: false,
        sessionManager: { getSessionId: () => "global-loader-test", getSessionFile: () => undefined },
        ui: { notify },
      } as unknown as ExtensionContext;
      const deps: ProgramHostDeps = {
        state: { ensure: async () => undefined, config, execution: service, registry } as unknown as ProgramHostDeps["state"],
        pi: { sendMessage } as unknown as ProgramHostDeps["pi"],
      };

      const projectStore = new ProgramStore(programsDirectory(cwd));
      await projectStore.save({ name: "local-one", code: "return 1;" }, "typescript");

      await runFabricProgramsCommand(deps, context, "programs", "list");
      const listNotice = notify.mock.calls.at(-1)?.[0] as string;
      expect(listNotice).toContain("global-hi@");
      expect(listNotice).toContain("[promoted] fabric/typescript");
      expect(listNotice).toContain("local-one@");

      const runReply = await runHostProgram(deps, context, {
        ref: "global-hi",
        input: { who: "fabric" },
        requirePromoted: true,
      });
      expect(runReply).toMatchObject({ ok: true, value: { hi: "fabric" } });
    } finally {
      if (previousAgentDir !== undefined) process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      else delete process.env.PI_CODING_AGENT_DIR;
    }
  });
});
