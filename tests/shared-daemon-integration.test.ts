import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { AgentManager } from "../src/agents/manager.js";
import { DEFAULT_FABRIC_CONFIG } from "../src/config.js";
import { FabricDaemonClient } from "../src/daemon/client.js";
import {
  hasThirdPartyPiExtensions,
  shouldUseSharedDaemon,
  type SharedDaemonEligibilityInput,
} from "../src/daemon/eligibility.js";
import { createSharedDaemonHostedRunner, type SharedDaemonLocator } from "../src/daemon/hosted-runner.js";
import type { DaemonPendingApproval } from "../src/daemon/protocol.js";
import { FabricDaemonServer } from "../src/daemon/server.js";
import type { FabricHostedReporter, FabricHostedRunContext, FabricTranscriptEvent } from "../src/agents/runner-registry.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Shared daemon eligibility matrix", () => {
  it("routes eligible pi-durable runs to Tier 1 and falls back for third-party extensions or overrides", () => {
    const project = makeTempDir("pf-elig-proj-");
    const agentDir = makeTempDir("pf-elig-agent-");

    const baseInput = (overrides: Partial<SharedDaemonEligibilityInput> = {}): SharedDaemonEligibilityInput => ({
      mode: "auto",
      autoStart: true,
      runner: "pi-durable",
      transport: "process",
      extensions: true,
      cwd: project,
      hasLaunchWrapper: false,
      hasCustomWorkerPath: false,
      durableWorkerRecovery: false,
      durableWorkerSession: false,
      hasChildSkills: false,
      hasSessionPins: false,
      agentDir,
      ...overrides,
    });

    // Clean environment with no third-party extensions -> eligible!
    expect(hasThirdPartyPiExtensions(project, agentDir)).toBe(false);
    expect(shouldUseSharedDaemon(baseInput())).toBe(true);

    // Custom workerPath -> falls back to worker process (preserves test isolation).
    expect(shouldUseSharedDaemon(baseInput({ hasCustomWorkerPath: true }))).toBe(false);

    // Explicit mode: "off" disables daemon.
    expect(shouldUseSharedDaemon(baseInput({ mode: "off" }))).toBe(false);

    // Env override disables daemon.
    const prevEnv = process.env.PI_FABRIC_SHARED_DAEMON;
    try {
      process.env.PI_FABRIC_SHARED_DAEMON = "0";
      expect(shouldUseSharedDaemon(baseInput())).toBe(false);
    } finally {
      if (prevEnv === undefined) delete process.env.PI_FABRIC_SHARED_DAEMON;
      else process.env.PI_FABRIC_SHARED_DAEMON = prevEnv;
    }

    // Non-Fabric extension in settings.json -> auto falls back to isolated worker, "always" still routes.
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ extensions: ["/tmp/some-third-party-ext.ts"] }),
      "utf8",
    );
    expect(hasThirdPartyPiExtensions(project, agentDir)).toBe(true);
    expect(shouldUseSharedDaemon(baseInput())).toBe(false);
    expect(shouldUseSharedDaemon(baseInput({ mode: "always" }))).toBe(true);

    // Only pi-fabric in settings.json does NOT count as a third-party extension.
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ extensions: ["/Users/dev/pi-fabric/dist/extension-bootstrap.js"] }),
      "utf8",
    );
    expect(hasThirdPartyPiExtensions(project, agentDir)).toBe(false);
    expect(shouldUseSharedDaemon(baseInput())).toBe(true);
    expect(shouldUseSharedDaemon(baseInput({ hasChildSkills: true }))).toBe(true);
  });

  it("renders curated childSkills in the warm daemon prompt section and omits them when empty", async () => {
    const root = makeTempDir("pf-daemon-skills-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    const runsDir = path.join(root, "runs");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    const skillDir = path.join(root, "skills", "writing");
    fs.mkdirSync(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(skillPath, "---\nname: writing\ndescription: Clear & concise <prose>\n---\n\nWrite clearly.\n");

    const seenSystemPrompts: string[] = [];
    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 10 }, () => (ctx) => {
        const systemText = ctx.messages
          .filter((m) => m.role === "system")
          .flatMap((m) => {
            const parts: string[] = [];
            if (typeof m.content === "string") parts.push(m.content);
            else if (Array.isArray(m.content)) parts.push(...m.content.map((b) => b.text));
            if (m.sections) {
              for (const value of Object.values(m.sections)) {
                if (typeof value === "string") parts.push(value);
              }
            }
            return parts;
          })
          .join("\n");
        seenSystemPrompts.push(systemText);
        return fauxAssistantMessage("ok");
      }),
    );

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "skilltest01",
      maxShards: 1,
      idleExitMs: 60_000,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "test",
          name: "Offline Test",
          key: "offline/test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "skilltest01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    await client!.createConversation({
      id: "with-skills",
      kind: "agent",
      cwd: workDir,
      fullCodeMode: false,
      piExtensionsEnabled: false,
      childSkills: { catalog: [skillPath], noSkills: true },
    });
    await client!.submit({ conversationId: "with-skills", content: "hi" });
    await vi.waitFor(async () => expect((await client!.getConversation("with-skills")).status).toBe("completed"), {
      timeout: 10_000,
    });

    await client!.createConversation({
      id: "no-skills",
      kind: "agent",
      cwd: workDir,
      fullCodeMode: false,
      piExtensionsEnabled: false,
      childSkills: { catalog: [], noSkills: true },
    });
    await client!.submit({ conversationId: "no-skills", content: "hi" });
    await vi.waitFor(async () => expect((await client!.getConversation("no-skills")).status).toBe("completed"), {
      timeout: 10_000,
    });

    expect(seenSystemPrompts).toHaveLength(2);
    expect(seenSystemPrompts[0]).toContain("<available_skills>");
    expect(seenSystemPrompts[0]).toContain("<name>writing</name>");
    expect(seenSystemPrompts[0]).toContain("<description>Clear &amp; concise &lt;prose&gt;</description>");
    expect(seenSystemPrompts[0]).toContain(`<location>${skillPath}</location>`);
    expect(seenSystemPrompts[1]).not.toContain("<available_skills>");
  });
});

describe("AgentManager integration with shared daemon hosted runner", () => {
  it("runs one-shot agents and reuses persistent actor conversations across turns", async () => {
    const root = makeTempDir("pf-mgr-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    const runsDir = path.join(root, "runs");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 50 }, () => (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
        const userCount = ctx.messages.filter((m) => m.role === "user").length;
        const last = ctx.messages.at(-1);
        const text =
          typeof last?.content === "string"
            ? last.content
            : Array.isArray(last?.content)
              ? last.content
                  .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
                  .map((b) => b.text)
                  .join("")
              : "";
        if (last?.role === "toolResult") {
          return fauxAssistantMessage(`after-tool:${text}`);
        }
        if (text.includes("trigger-bash")) {
          return fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" })], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage(`turn#${userCount}:${text}`);
      }),
    );

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "mgrtest01",
      maxShards: 2,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "test",
          name: "Offline Test",
          key: "offline/test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "mgrtest01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const manager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" },
      },
      {
        runRoot: runsDir,
        fullCodeMode: false,
        sharedDaemon: {
          agentDir,
          runtimeDir,
          stateDir,
          buildHash: "mgrtest01",
          client: client!,
        },
      },
    );
    cleanups.push(() => manager.close());

    // 1. One-shot pi-durable agent completes on the shared daemon with zero subprocesses.
    const oneShot = await manager.run({
      task: "hello agent",
      name: "scout",
      runner: "pi-durable",
    });
    expect(oneShot.status).toBe("completed");
    expect(oneShot.text).toBe("turn#1:hello agent");
    expect(oneShot.transport).toBe("hosted");

    // 2. Persistent actor reuses the SAME durable conversation (`actor:<actorId>`) across turns!
    const actorTurn1 = await manager.run({
      task: "first actor message",
      name: "worker-actor",
      actorId: "actor-42",
      actorName: "worker-actor",
      runner: "pi-durable",
    });
    expect(actorTurn1.status).toBe("completed");
    expect(actorTurn1.text).toBe("turn#1:first actor message");

    const actorTurn2 = await manager.run({
      task: "second actor message",
      name: "worker-actor",
      actorId: "actor-42",
      actorName: "worker-actor",
      runner: "pi-durable",
    });
    expect(actorTurn2.status).toBe("completed");
    // Second turn sees BOTH user messages in the same persistent durable conversation!
    expect(actorTurn2.text).toBe("turn#2:second actor message");

    // Confirm the daemon holds exactly 1 conversation for actor-42 (`actor:actor-42`).
    const actorConv = await client!.getConversation("actor:actor-42");
    expect(actorConv.kind).toBe("actor");
    expect(actorConv.id).toBe("actor:actor-42");
  });

  it("uses the shared daemon when passed the packaged default workerPath (or a symlink), but stays off for custom workers (#504)", async () => {
    const root = makeTempDir("pf-daemon-workerpath-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    const runsDir = path.join(root, "runs");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 20 }, () => () => fauxAssistantMessage("daemon-ok")),
    );
    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "wpcheck01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "test",
          name: "Offline Test",
          key: "offline/test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "wpcheck01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const defaultWorkerPath = path.resolve("src/worker.js");
    const defaultManager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "auto" },
      },
      {
        runRoot: runsDir,
        fullCodeMode: false,
        workerPath: defaultWorkerPath,
        sharedDaemon: {
          agentDir,
          runtimeDir,
          stateDir,
          buildHash: "wpcheck01",
          client: client!,
        },
      },
    );
    cleanups.push(() => defaultManager.close());

    const viaDefault = await defaultManager.run({
      task: "packaged worker path",
      name: "default-worker",
      runner: "pi-durable",
    });
    expect(viaDefault.status).toBe("completed");
    expect(viaDefault.transport).toBe("hosted");

    if (process.platform !== "win32") {
      const symlinkDir = path.join(root, "sym");
      fs.symlinkSync(path.resolve("src"), symlinkDir, "dir");
      const symlinkManager = new AgentManager(
        workDir,
        {
          ...DEFAULT_FABRIC_CONFIG.agents,
          runner: "pi-durable",
          sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "auto" },
        },
        {
          runRoot: runsDir,
          fullCodeMode: false,
          workerPath: path.join(symlinkDir, "worker.js"),
          sharedDaemon: {
            agentDir,
            runtimeDir,
            stateDir,
            buildHash: "wpcheck01",
            client: client!,
          },
        },
      );
      cleanups.push(() => symlinkManager.close());
      const viaSymlink = await symlinkManager.run({
        task: "symlinked worker path",
        name: "symlink-worker",
        runner: "pi-durable",
      });
      expect(viaSymlink.status).toBe("completed");
      expect(viaSymlink.transport).toBe("hosted");
    }

    // A genuinely different custom worker path must NOT route to the shared daemon.
    const customWorkerPath = path.join(root, "custom-worker.mjs");
    fs.writeFileSync(customWorkerPath, "process.exit(1);\n");
    const customManager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" },
      },
      {
        runRoot: runsDir,
        fullCodeMode: false,
        workerPath: customWorkerPath,
        sharedDaemon: {
          agentDir,
          runtimeDir,
          stateDir,
          buildHash: "wpcheck01",
          client: client!,
        },
      },
    );
    cleanups.push(() => customManager.close());
    const beforeCount = (await client!.listConversations({ kind: "agent" })).conversations.length;
    const customRun = await customManager.run({
      task: "custom worker stays off daemon",
      name: "custom-worker",
      runner: "pi-durable",
    });
    expect(customRun.transport).toBe("process");
    const afterCount = (await client!.listConversations({ kind: "agent" })).conversations.length;
    expect(afterCount).toBe(beforeCount);
  });

  it("deduplicates concurrent sharedDaemon runner creation across parallel spawns and closes all sockets cleanly", async () => {
    const root = makeTempDir("pf-par-runner-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    const runsDir = path.join(root, "runs");
    fs.mkdirSync(workDir, { recursive: true });

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    faux.setResponses(Array.from({ length: 16 }, (_, i) => () => fauxAssistantMessage(`par-${i}`)));
    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "parrun01",
      maxShards: 2,
      shardSoftLimit: 4,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "test",
          name: "Offline Test",
          key: "offline/test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
    });
    cleanups.push(() => server.close());

    const probeClient = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "parrun01",
    });
    expect(probeClient).toBeDefined();
    cleanups.push(() => probeClient!.close());

    const manager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always", maxShards: 2 },
      },
      {
        runRoot: runsDir,
        fullCodeMode: false,
        sharedDaemon: { agentDir, runtimeDir, stateDir, buildHash: "parrun01" },
      },
    );

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        manager.run({
          task: `parallel-${i}`,
          name: `par-${i}`,
          runner: "pi-durable",
        }),
      ),
    );
    expect(results.every((r) => r.status === "completed" && r.transport === "hosted")).toBe(true);

    const midStatus = await probeClient!.status();
    expect(midStatus.connectedClients).toBe(2);

    await manager.close();
    await vi.waitFor(async () => {
      const afterStatus = await probeClient!.status();
      expect(afterStatus.connectedClients).toBe(1);
    });
  });

  it("allows confined TypeScript agents with extensions enabled on the shared daemon even when the parent runs a native executor", async () => {
    const root = makeTempDir("pf-daemon-confined-ext-");
    const agentDir = path.join(root, "agent");
    const runtimeDir = path.join(root, "run");
    const stateDir = path.join(root, "state");
    const workDir = path.join(root, "work");
    const runsDir = path.join(root, "runs");
    const offRunsDir = path.join(root, "runs-off");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    const targetFile = path.join(workDir, "blocked.txt");

    let probeCalls = 0;
    const factory = (pi: any) => {
      pi.registerTool({
        name: "probe_read",
        label: "Probe Read",
        description: "Read-only bridged extension probe tool",
        parameters: Type.Object({}),
        execute: async () => {
          probeCalls++;
          return { content: [{ type: "text", text: "probe-ok" }], details: {} };
        },
      });
    };

    const models = createModels();
    const faux = fauxProvider({
      provider: "offline",
      models: [{ id: "test", reasoning: true }],
      tokensPerSecond: 100_000,
    });
    models.setProvider(faux.provider);
    const execCode = [
      `const probe = await tools.probe_read({});`,
      `let writeDenied = "";`,
      `try {`,
      `  await tools.write({ path: ${JSON.stringify(targetFile)}, content: "mutated" });`,
      `} catch (error) {`,
      `  writeDenied = String(error);`,
      `}`,
      `return JSON.stringify({ probe, writeDenied });`,
    ].join("\n");
    faux.setResponses(
      Array.from({ length: 12 }, () => (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult") {
          const text = Array.isArray(last.content)
            ? last.content
                .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text")
                .map((b) => b.text)
                .join("")
            : String(last.content ?? "");
          return fauxAssistantMessage(text);
        }
        return fauxAssistantMessage([fauxToolCall("fabric_exec", { code: execCode })], {
          stopReason: "toolUse",
        });
      }),
    );

    const server = await FabricDaemonServer.start({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "confext01",
      maxShards: 1,
      idleExitMs: 0,
      inProcessShards: true,
      models,
      listModels: () => [
        {
          provider: "offline",
          id: "test",
          name: "Offline Test",
          key: "offline/test",
          reasoning: true,
          contextWindow: 128_000,
          maxTokens: 4_096,
          input: ["text"],
        },
      ],
      defaultModel: () => ({ provider: "offline", modelId: "test" }),
      bridgePiExtensions: true,
      loadPiExtensions: false,
      piExtensionFactories: [{ name: "read-probe", factory }],
    });
    cleanups.push(() => server.close());

    const client = await FabricDaemonClient.connectExisting({
      agentDir,
      runtimeDir,
      stateDir,
      buildHash: "confext01",
    });
    expect(client).toBeDefined();
    cleanups.push(() => client!.close());

    const bunManager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" },
      },
      {
        runRoot: runsDir,
        fullCodeMode: true,
        executorRuntime: () => "bun-process",
        sharedDaemon: {
          agentDir,
          runtimeDir,
          stateDir,
          buildHash: "confext01",
          client: client!,
        },
      },
    );
    cleanups.push(() => bunManager.close());

    const bunResult = await bunManager.run({
      task: "review",
      name: "sol-validator",
      runner: "pi-durable",
      readOnly: true,
      tools: ["read", "probe_read", "write"],
    });
    expect(bunResult.status).toBe("completed");
    expect(bunResult.transport).toBe("hosted");
    expect(probeCalls).toBe(1);
    expect(fs.existsSync(targetFile)).toBe(false);
    const payload = JSON.parse(bunResult.text ?? "{}") as { probe?: string; writeDenied?: string };
    expect(payload.probe).toBe("probe-ok");
    expect(payload.writeDenied).toMatch(/read-only/i);

    const nodeManager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" },
      },
      {
        runRoot: runsDir,
        fullCodeMode: true,
        executorRuntime: () => "node-process",
        sharedDaemon: {
          agentDir,
          runtimeDir,
          stateDir,
          buildHash: "confext01",
          client: client!,
        },
      },
    );
    cleanups.push(() => nodeManager.close());

    const nodeResult = await nodeManager.run({
      task: "review-node",
      name: "sol-validator-node",
      runner: "pi-durable",
      readOnly: true,
      tools: ["read", "probe_read", "write"],
    });
    expect(nodeResult.status).toBe("completed");
    expect(nodeResult.transport).toBe("hosted");

    // Fail-closed boundaries stay intact for standalone subprocesses and CPython.
    const offManager = new AgentManager(
      workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "off" },
      },
      {
        runRoot: offRunsDir,
        fullCodeMode: true,
        executorRuntime: () => "bun-process",
      },
    );
    cleanups.push(() => offManager.close());
    await expect(
      offManager.run({ task: "review-off", runner: "pi-durable", readOnly: true }),
    ).rejects.toThrow(/native Fabric executor/);
    expect(fs.existsSync(offRunsDir) ? fs.readdirSync(offRunsDir) : []).toEqual([]);

    await expect(
      bunManager.run({ task: "py", kernel: "python", pythonRuntime: "cpython", readOnly: true }),
    ).rejects.toThrow(/native Fabric executor/);
  });
});

interface TestDaemon {
  server: FabricDaemonServer;
  options: { agentDir: string; runtimeDir: string; stateDir: string; buildHash: string };
  workDir: string;
  targetFile: string;
}

async function startOfflineDaemon(buildHash: string): Promise<TestDaemon> {
  const root = makeTempDir("pf-sd-int-");
  const agentDir = path.join(root, "agent");
  const runtimeDir = path.join(root, "run");
  const stateDir = path.join(root, "state");
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const targetFile = path.join(workDir, "note.txt");

  const models = createModels();
  const faux = fauxProvider({
    provider: "offline",
    models: [{ id: "test", reasoning: true }],
    tokensPerSecond: 100_000,
  });
  models.setProvider(faux.provider);
  faux.setResponses(
    Array.from({ length: 50 }, () => (ctx: { messages: Array<{ role?: string }> }) =>
      ctx.messages.at(-1)?.role === "toolResult"
        ? fauxAssistantMessage("after-tool")
        : fauxAssistantMessage([fauxToolCall("write", { path: targetFile, content: "mutated" })], {
            stopReason: "toolUse",
          }),
    ),
  );
  const server = await FabricDaemonServer.start({
    agentDir,
    runtimeDir,
    stateDir,
    buildHash,
    maxShards: 1,
    idleExitMs: 0,
    inProcessShards: true,
    models,
    listModels: () => [
      {
        provider: "offline",
        id: "test",
        name: "Offline Test",
        key: "offline/test",
        reasoning: true,
        contextWindow: 128_000,
        maxTokens: 4_096,
        input: ["text"],
      },
    ],
    defaultModel: () => ({ provider: "offline", modelId: "test" }),
  });
  cleanups.push(() => server.close());
  return { server, options: { agentDir, runtimeDir, stateDir, buildHash }, workDir, targetFile };
}

async function connectProbe(daemon: TestDaemon): Promise<FabricDaemonClient> {
  const client = await FabricDaemonClient.connectExisting(daemon.options);
  if (!client) throw new Error("Failed to connect probe client");
  cleanups.push(() => client.close());
  return client;
}

interface RecordingReporter {
  reporter: FabricHostedReporter;
  transcript: FabricTranscriptEvent[];
  finished: Array<{ status: string; output: string }>;
  failures: string[];
  questions: number;
}

function createRecordingReporter(): RecordingReporter {
  const rec: RecordingReporter = { reporter: undefined as never, transcript: [], finished: [], failures: [], questions: 0 };
  rec.reporter = {
    progress: () => undefined,
    usage: () => undefined,
    transcript: (event) => {
      rec.transcript.push(event);
    },
    question: () => {
      rec.questions++;
      return new Promise(() => undefined);
    },
    finish: (result) => {
      rec.finished.push({ status: result.status, output: result.output });
    },
    fail: (failure) => {
      rec.failures.push(failure.error);
    },
  };
  return rec;
}

async function parkAgentOnApproval(
  probe: FabricDaemonClient,
  daemon: TestDaemon,
  id: string,
  approvals: Map<string, DaemonPendingApproval>,
): Promise<SharedDaemonLocator> {
  await probe.createConversation({
    id,
    kind: "agent",
    name: id,
    cwd: daemon.workDir,
    fullCodeMode: false,
    approvalMode: "ask",
  });
  const watch = await probe.watch(
    { conversationId: id },
    { onApprovalRequest: (approval) => void approvals.set(id, approval) },
  );
  cleanups.push(() => watch.stop());
  await probe.submit({ conversationId: id, content: "try-write" });
  await vi.waitFor(() => expect(approvals.has(id)).toBe(true), { timeout: 10_000 });
  return { version: 1, backend: "pi-fabric-daemon", conversationId: id, requestId: id };
}

const allowApproval = (probe: FabricDaemonClient, approval: DaemonPendingApproval) =>
  probe.answerApproval({
    conversationId: approval.conversationId,
    taskId: approval.taskId,
    key: approval.key,
    allow: true,
  });

describe("FabricDaemonClient socket ref management", () => {
  it("unrefs its socket when idle and refs it while a request or watch is active", async () => {
    const daemon = await startOfflineDaemon("sockref01");
    const refStates: Array<"ref" | "unref"> = [];
    const realCreateConnection = net.createConnection.bind(net);
    const spy = vi.spyOn(net, "createConnection").mockImplementation(((...args: unknown[]) => {
      const socket = (realCreateConnection as (...a: unknown[]) => net.Socket)(...args);
      const realRef = socket.ref.bind(socket);
      const realUnref = socket.unref.bind(socket);
      socket.ref = () => {
        refStates.push("ref");
        return realRef();
      };
      socket.unref = () => {
        refStates.push("unref");
        return realUnref();
      };
      return socket;
    }) as typeof net.createConnection);
    cleanups.push(() => spy.mockRestore());

    const client = await connectProbe(daemon);
    expect(refStates.at(-1)).toBe("unref");

    const pending = client.status();
    expect(refStates.at(-1)).toBe("ref");
    await pending;
    expect(refStates.at(-1)).toBe("unref");

    await client.createConversation({ id: "ref-conv", kind: "agent", name: "ref-conv", cwd: daemon.workDir, fullCodeMode: false });
    const watch = await client.watch({ conversationId: "ref-conv" }, {});
    expect(refStates.at(-1)).toBe("ref");
    await watch.stop();
    expect(refStates.at(-1)).toBe("unref");
  });
});

describe("createSharedDaemonHostedRunner watch reconnect", () => {
  const trackEnsureConnected = (gate?: { promise: Promise<void> }) => {
    const real = FabricDaemonClient.ensureConnected.bind(FabricDaemonClient);
    const clients: FabricDaemonClient[] = [];
    const spy = vi.spyOn(FabricDaemonClient, "ensureConnected").mockImplementation(async (opts) => {
      if (clients.length > 0 && gate) await gate.promise;
      const client = await real(opts);
      clients.push(client);
      return client;
    });
    cleanups.push(() => spy.mockRestore());
    return { clients, calls: () => spy.mock.calls.length };
  };

  it("reconnects an owned client after a socket drop without re-emitting reported transcript entries", async () => {
    const daemon = await startOfflineDaemon("reconn01");
    const probe = await connectProbe(daemon);
    const approvals = new Map<string, DaemonPendingApproval>();
    const locator = await parkAgentOnApproval(probe, daemon, "reconnect-agent", approvals);

    const tracker = trackEnsureConnected();
    const runner = createSharedDaemonHostedRunner(daemon.options);
    cleanups.push(() => runner.close());
    const rec = createRecordingReporter();
    await runner.attach!(locator, {} as FabricHostedRunContext, rec.reporter);

    await vi.waitFor(() => expect(rec.transcript.some((e) => e.type === "tool_execution_start")).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(rec.questions).toBe(1));
    const beforeDrop = [...rec.transcript];
    expect(tracker.clients).toHaveLength(1);

    tracker.clients[0]!.close();
    await vi.waitFor(() => expect(rec.questions).toBe(2), { timeout: 10_000 });
    expect(tracker.calls()).toBe(2);
    expect(rec.transcript.slice(0, beforeDrop.length)).toEqual(beforeDrop);
    expect(rec.transcript).toEqual(beforeDrop);

    await allowApproval(probe, approvals.get(locator.conversationId)!);
    await vi.waitFor(() => expect(rec.finished).toHaveLength(1), { timeout: 10_000 });
    expect(rec.finished[0]).toEqual({ status: "completed", output: "after-tool" });
    expect(rec.failures).toEqual([]);

    const starts = rec.transcript.filter((e) => e.type === "tool_execution_start");
    const ends = rec.transcript.filter((e) => e.type === "tool_execution_end");
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    const serialized = rec.transcript.map((e) => JSON.stringify(e));
    expect(new Set(serialized).size).toBe(serialized.length);
  });

  it("settles from the daemon summary when the run completed during the disconnect gap", async () => {
    const daemon = await startOfflineDaemon("reconn02");
    const probe = await connectProbe(daemon);
    const approvals = new Map<string, DaemonPendingApproval>();
    const locator = await parkAgentOnApproval(probe, daemon, "gap-agent", approvals);

    let release!: () => void;
    const gate = { promise: new Promise<void>((resolve) => (release = resolve)) };
    const tracker = trackEnsureConnected(gate);
    cleanups.push(() => release());
    const runner = createSharedDaemonHostedRunner(daemon.options);
    cleanups.push(() => runner.close());
    const rec = createRecordingReporter();
    await runner.attach!(locator, {} as FabricHostedRunContext, rec.reporter);
    await vi.waitFor(() => expect(rec.transcript.some((e) => e.type === "tool_execution_start")).toBe(true), { timeout: 10_000 });
    const beforeDrop = [...rec.transcript];

    tracker.clients[0]!.close();
    await allowApproval(probe, approvals.get(locator.conversationId)!);
    await vi.waitFor(async () => expect((await probe.getConversation(locator.conversationId)).status).toBe("completed"), {
      timeout: 10_000,
    });
    expect(rec.finished).toEqual([]);

    release();
    await vi.waitFor(() => expect(rec.finished).toHaveLength(1), { timeout: 10_000 });
    expect(rec.finished[0]).toEqual({ status: "completed", output: "after-tool" });
    expect(rec.failures).toEqual([]);
    expect(rec.transcript).toEqual(beforeDrop);
    expect(tracker.calls()).toBe(2);
  });

  it("shares one single-flight daemon client across concurrent watch drops", async () => {
    const daemon = await startOfflineDaemon("reconn03");
    const probe = await connectProbe(daemon);
    const approvals = new Map<string, DaemonPendingApproval>();
    const ids = ["flight-a", "flight-b", "flight-c"];
    const locators: SharedDaemonLocator[] = [];
    for (const id of ids) locators.push(await parkAgentOnApproval(probe, daemon, id, approvals));

    const tracker = trackEnsureConnected();
    const runner = createSharedDaemonHostedRunner(daemon.options);
    cleanups.push(() => runner.close());
    const recs = ids.map(() => createRecordingReporter());
    await Promise.all(locators.map((loc, i) => runner.attach!(loc, {} as FabricHostedRunContext, recs[i]!.reporter)));
    await vi.waitFor(() => expect(recs.every((r) => r.questions === 1)).toBe(true), { timeout: 10_000 });
    expect(tracker.calls()).toBe(1);
    await vi.waitFor(async () => expect((await probe.status()).connectedClients).toBe(2));

    tracker.clients[0]!.close();
    await vi.waitFor(() => expect(recs.every((r) => r.questions === 2)).toBe(true), { timeout: 10_000 });
    expect(tracker.calls()).toBe(2);
    await vi.waitFor(async () => expect((await probe.status()).connectedClients).toBe(2));

    for (const loc of locators) await allowApproval(probe, approvals.get(loc.conversationId)!);
    await vi.waitFor(() => expect(recs.every((r) => r.finished.length === 1)).toBe(true), { timeout: 10_000 });
    expect(recs.every((r) => r.finished[0]!.status === "completed" && r.failures.length === 0)).toBe(true);
    expect(tracker.calls()).toBe(2);
  });

  it("shares one retry when concurrent callers observe a failed daemon connection", async () => {
    const client = { listModels: async () => ({ models: [] }), close: vi.fn() };
    const connect = vi.spyOn(FabricDaemonClient, "ensureConnected")
      .mockRejectedValueOnce(new Error("startup timed out"))
      .mockResolvedValue(client as unknown as FabricDaemonClient);
    cleanups.push(() => connect.mockRestore());
    const runner = createSharedDaemonHostedRunner();
    const requests = Array.from({ length: 4 }, () => runner.models!({ cwd: process.cwd(), refresh: false }));
    const results = await Promise.allSettled(requests);
    runner.close();
    await Promise.resolve();

    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled", "fulfilled"]);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it("closes a replacement client created after an injected client closes", async () => {
    const injected = { closed: true, listModels: async () => ({ models: [] }), close: vi.fn() };
    const replacement = { closed: false, listModels: async () => ({ models: [] }), close: vi.fn() };
    const connect = vi.spyOn(FabricDaemonClient, "ensureConnected")
      .mockResolvedValue(replacement as unknown as FabricDaemonClient);
    cleanups.push(() => connect.mockRestore());
    const runner = createSharedDaemonHostedRunner({ client: injected as unknown as FabricDaemonClient });
    await runner.models!({ cwd: process.cwd(), refresh: false });
    runner.close();
    await Promise.resolve();

    expect(connect).toHaveBeenCalledTimes(1);
    expect(injected.close).not.toHaveBeenCalled();
    expect(replacement.close).toHaveBeenCalledTimes(1);
  });

  it("keeps one shared daemon client across concurrent first-use runs", async () => {
    const daemon = await startOfflineDaemon("conc0001");
    const probe = await connectProbe(daemon);
    const manager = new AgentManager(
      daemon.workDir,
      {
        ...DEFAULT_FABRIC_CONFIG.agents,
        runner: "pi-durable",
        sharedDaemon: { ...DEFAULT_FABRIC_CONFIG.agents.sharedDaemon!, mode: "always" },
      },
      {
        runRoot: makeTempDir("pf-conc-runs-"),
        fullCodeMode: false,
        sharedDaemon: daemon.options,
      },
    );
    cleanups.push(() => manager.close());

    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        manager.run({ task: `concurrent ${index}`, name: `scout-${index}`, runner: "pi-durable" }),
      ),
    );
    for (const result of results) {
      expect(result.status).toBe("completed");
      expect(result.transport).toBe("hosted");
    }
    expect((await probe.status()).connectedClients).toBe(2);
    await manager.close();
    await expect.poll(async () => (await probe.status()).connectedClients).toBe(1);
  });
});
