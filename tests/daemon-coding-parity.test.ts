import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { formatHashlines, lineHash } from "../src/core/hashline.js";
import { DaemonWorkspaceCache } from "../src/daemon/repo-index.js";
import {
  pickAttemptModel,
  resolveDaemonChildSkills,
  resolveDaemonModelSelection,
} from "../src/daemon/model-failover.js";
import { createSharedDaemonHostedRunner } from "../src/daemon/hosted-runner.js";
import { createDaemonCodingExtensions, createDaemonEditTool } from "../src/daemon/tools.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const textOf = (res: unknown): string =>
  (res as { output?: Array<{ type?: string; text?: string }> }).output?.find((p) => typeof p.text === "string")?.text ?? "";

const apiFor = (cwd: string, hashline?: boolean) =>
  ({
    env: new NodeExecutionEnv({ cwd }),
    ...(hashline === undefined
      ? {}
      : {
          conversationId: "conv-1",
          snapshot: async () => ({ externalId: "x", kind: "agent", name: "n", cwd, hashline }),
        }),
  }) as never;

const toolsOf = (options: Parameters<typeof createDaemonCodingExtensions>[0]) =>
  new Map(createDaemonCodingExtensions(options).flatMap((ext) => ext.tools ?? []).map((t) => [t.name, t]));

const ctx = {} as never;

describe("daemon hashline read", () => {
  const body = "alpha\nbeta\ngamma\ndelta\n";

  it("formats cached fast-path reads with the offset as the first line number", async () => {
    const dir = makeTempDir("fabric-hl-read-");
    fs.writeFileSync(path.join(dir, "a.txt"), body);
    const cache = new DaemonWorkspaceCache();
    try {
      const read = toolsOf({ workspaceCache: cache, defaultHashline: true }).get("read")!;
      const full = await read.execute({ path: "a.txt" }, apiFor(dir), ctx);
      expect(textOf(full)).toBe(formatHashlines(body, 1));
      const slice = await read.execute({ path: "a.txt", offset: 3, limit: 2 }, apiFor(dir), ctx);
      expect(textOf(slice)).toBe(`3:${lineHash("gamma")}|gamma\n4:${lineHash("delta")}|delta`);
    } finally {
      cache.dispose();
    }
  });

  it("formats the base fallback read (no cache) and honors the conversation meta flag", async () => {
    const dir = makeTempDir("fabric-hl-read-");
    fs.writeFileSync(path.join(dir, "a.txt"), body);
    const read = toolsOf({}).get("read")!;
    const on = await read.execute({ path: "a.txt", offset: 2 }, apiFor(dir, true), ctx);
    expect(textOf(on).split("\n")[0]).toBe(`2:${lineHash("beta")}|beta`);
    const off = await read.execute({ path: "a.txt" }, apiFor(dir, false), ctx);
    expect(textOf(off)).toBe(body);
  });

  it("lets meta.hashline=false override a hashline default", async () => {
    const dir = makeTempDir("fabric-hl-read-");
    fs.writeFileSync(path.join(dir, "a.txt"), body);
    const read = toolsOf({ defaultHashline: true }).get("read")!;
    expect(textOf(await read.execute({ path: "a.txt" }, apiFor(dir, false), ctx))).toBe(body);
    expect(textOf(await read.execute({ path: "a.txt" }, apiFor(dir), ctx))).toBe(formatHashlines(body, 1));
  });

  it("leaves text untouched when hashline is off by default", async () => {
    const dir = makeTempDir("fabric-hl-read-");
    fs.writeFileSync(path.join(dir, "a.txt"), body);
    const cache = new DaemonWorkspaceCache();
    try {
      const read = toolsOf({ workspaceCache: cache }).get("read")!;
      expect(textOf(await read.execute({ path: "a.txt" }, apiFor(dir), ctx))).toBe(body);
    } finally {
      cache.dispose();
    }
  });
});

describe("daemon edit tool", () => {
  it("registers the hashline-aware edit tool with and without a workspace cache", () => {
    for (const options of [{}, { workspaceCache: new DaemonWorkspaceCache() }]) {
      const edit = toolsOf(options).get("edit")!;
      const schema = edit.parameters as object;
      expect(Value.Check(schema, { path: "a", edits: [{ oldText: "a", newText: "b" }] })).toBe(true);
      expect(Value.Check(schema, { path: "a", edits: [{ op: "replace", anchor: "1:ab", content: "x" }] })).toBe(true);
      expect(Value.Check(schema, { path: "a", edits: [{ op: "explode", anchor: "1:ab" }] })).toBe(false);
      options.workspaceCache?.dispose();
    }
  });

  it("applies anchored edits, invalidates the cache, and returns text", async () => {
    const dir = makeTempDir("fabric-hl-edit-");
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "one\ntwo\nthree\n");
    const cache = new DaemonWorkspaceCache();
    try {
      const tools = toolsOf({ workspaceCache: cache, defaultHashline: true });
      // Warm the cache, then edit through anchors.
      await tools.get("read")!.execute({ path: "a.txt" }, apiFor(dir), ctx);
      const edit = tools.get("edit")!;
      const result = await edit.execute(
        { path: "a.txt", edits: [{ op: "replace", anchor: `2:${lineHash("two")}`, content: "TWO" }] },
        apiFor(dir),
        ctx,
      );
      expect(textOf(result)).toContain("Applied 1 hashline edit(s) to a.txt");
      expect(fs.readFileSync(file, "utf8")).toBe("one\nTWO\nthree\n");
      const reread = await tools.get("read")!.execute({ path: "a.txt" }, apiFor(dir), ctx);
      expect(textOf(reread)).toContain("|TWO");
    } finally {
      cache.dispose();
    }
  });

  it("serializes concurrent hashline edits so both persist", async () => {
    const dir = makeTempDir("fabric-hl-lock-");
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "one\ntwo\nthree\nfour\n");
    const edit = createDaemonEditTool({ defaultHashline: true });
    const run = (line: number, text: string, content: string) =>
      edit.execute(
        { path: "a.txt", edits: [{ op: "replace", anchor: `${line}:${lineHash(text)}`, content }] },
        apiFor(dir),
        ctx,
      );
    await Promise.all([run(2, "two", "TWO"), run(4, "four", "FOUR"), run(1, "one", "ONE"), run(3, "three", "THREE")]);
    expect(fs.readFileSync(file, "utf8")).toBe("ONE\nTWO\nTHREE\nFOUR\n");
  });

  it("serializes write and oldText edits behind an in-flight hashline edit of the same file", async () => {
    const dir = makeTempDir("fabric-hl-write-lock-");
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "one\ntwo\n");
    const link = path.join(dir, "link.txt");
    fs.symlinkSync(file, link);
    const env = new NodeExecutionEnv({ cwd: dir });
    const read = env.readTextFile.bind(env);
    let entered!: () => void;
    const hashlineReading = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    env.readTextFile = (async (...args: Parameters<typeof read>) => {
      entered();
      await gate;
      return read(...args);
    }) as typeof env.readTextFile;
    const api = { env } as never;
    const tools = toolsOf({ defaultHashline: true });
    const hashline = tools.get("edit")!.execute(
      { path: "a.txt", edits: [{ op: "replace", anchor: `2:${lineHash("two")}`, content: "TWO" }] },
      api,
      ctx,
    );
    await hashlineReading;
    // The write targets the same file through a symlink: it must wait for the hashline edit.
    const write = tools.get("write")!.execute({ path: "link.txt", content: "overwritten\n" }, api, ctx);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fs.readFileSync(file, "utf8")).toBe("one\ntwo\n");
    release();
    await Promise.all([hashline, write]);
    // Hashline edit lands first, then the write replaces the file: no lost, interleaved update.
    expect(fs.readFileSync(file, "utf8")).toBe("overwritten\n");

    fs.writeFileSync(file, "one\ntwo\n");
    let release2!: () => void;
    const gate2 = new Promise<void>((resolve) => (release2 = resolve));
    const read2Entered = new Promise<void>((resolve) => {
      env.readTextFile = (async (...args: Parameters<typeof read>) => {
        resolve();
        await gate2;
        return read(...args);
      }) as typeof env.readTextFile;
    });
    const hashline2 = tools.get("edit")!.execute(
      { path: "a.txt", edits: [{ op: "replace", anchor: `2:${lineHash("two")}`, content: "TWO" }] },
      api,
      ctx,
    );
    await read2Entered;
    env.readTextFile = read;
    const oldText = tools.get("edit")!.execute(
      { path: "link.txt", edits: [{ oldText: "one", newText: "ONE" }] },
      api,
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fs.readFileSync(file, "utf8")).toBe("one\ntwo\n");
    release2();
    await Promise.all([hashline2, oldText]);
    expect(fs.readFileSync(file, "utf8")).toBe("ONE\nTWO\n");
  });

  it("resolves file:// URLs and ~/ paths for hashline edits", async () => {
    const dir = makeTempDir("fabric-hl-path-");
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "one\ntwo\n");
    const edit = createDaemonEditTool({ defaultHashline: true });
    await edit.execute(
      { path: `file://${file}`, edits: [{ op: "replace", anchor: `1:${lineHash("one")}`, content: "ONE" }] },
      apiFor(dir),
      ctx,
    );
    expect(fs.readFileSync(file, "utf8")).toBe("ONE\ntwo\n");
    const homeFile = fs.mkdtempSync(path.join(os.homedir(), ".fabric-hl-home-"));
    tempDirs.push(homeFile);
    fs.writeFileSync(path.join(homeFile, "h.txt"), "x\ny\n");
    await edit.execute(
      {
        path: `~/${path.relative(os.homedir(), path.join(homeFile, "h.txt"))}`,
        edits: [{ op: "replace", anchor: `2:${lineHash("y")}`, content: "Y" }],
      },
      apiFor(dir),
      ctx,
    );
    expect(fs.readFileSync(path.join(homeFile, "h.txt"), "utf8")).toBe("x\nY\n");
  });

  it("rejects stale anchors without touching the file", async () => {
    const dir = makeTempDir("fabric-hl-edit-");
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "one\ntwo\n");
    const edit = createDaemonEditTool({ defaultHashline: true });
    await expect(
      edit.execute({ path: "a.txt", edits: [{ op: "delete", anchor: "1:00" }] }, apiFor(dir), ctx),
    ).rejects.toThrow(/Hashline mismatch/);
    expect(fs.readFileSync(file, "utf8")).toBe("one\ntwo\n");
  });

  it("errors on anchored edits when hashline is off, and on mixed forms", async () => {
    const dir = makeTempDir("fabric-hl-edit-");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    const edit = createDaemonEditTool({});
    const anchored = { op: "delete", anchor: `1:${lineHash("one")}` };
    await expect(edit.execute({ path: "a.txt", edits: [anchored] }, apiFor(dir), ctx)).rejects.toThrow(/not enabled/);
    const on = createDaemonEditTool({ defaultHashline: true });
    await expect(
      on.execute({ path: "a.txt", edits: [anchored, { oldText: "one", newText: "1" }] }, apiFor(dir), ctx),
    ).rejects.toThrow(/Cannot mix/);
  });

  it("keeps the oldText/newText path unchanged", async () => {
    const dir = makeTempDir("fabric-hl-edit-");
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "one\ntwo\n");
    const edit = createDaemonEditTool({ defaultHashline: true });
    const result = await edit.execute(
      { path: "a.txt", edits: [{ oldText: "two", newText: "2" }] },
      apiFor(dir),
      ctx,
    );
    expect(textOf(result)).toContain("Successfully replaced 1 block(s) in a.txt.");
    expect(fs.readFileSync(file, "utf8")).toBe("one\n2\n");
  });

  it("repairs a single anchored edit object in prepareArguments", () => {
    const edit = createDaemonEditTool({ defaultHashline: true });
    const anchored = { op: "delete", anchor: "1:ab" };
    expect(edit.prepareArguments!({ path: "a", edits: anchored })).toEqual({ path: "a", edits: [anchored] });
    expect(edit.prepareArguments!({ path: "a", edits: JSON.stringify([anchored]) })).toEqual({ path: "a", edits: [anchored] });
  });
});

describe("daemon model selection", () => {
  const available = [
    { provider: "anthropic", id: "claude-opus" },
    { provider: "openai", id: "gpt-5" },
    { provider: "google", id: "gemini-pro" },
  ];
  const aliases = {
    smart: { targets: ["anthropic/claude-opus", "openai/gpt-5", "missing/none", "google/gemini-pro"], thinking: "high" as const },
  };

  it("resolves an alias to its primary, thinking level, and available failover chain", () => {
    expect(resolveDaemonModelSelection({ selector: "smart", aliases, available })).toEqual({
      model: "anthropic/claude-opus",
      thinking: "high",
      fallbackModels: ["openai/gpt-5", "google/gemini-pro"],
    });
  });

  it("prefers explicit thinking and explicit fallbacks, excluding the primary", () => {
    expect(
      resolveDaemonModelSelection({
        selector: "smart",
        aliases,
        available,
        explicitThinking: "low",
        explicitFallbacks: ["openai/gpt-5", "anthropic/claude-opus", "openai/gpt-5"],
      }),
    ).toEqual({ model: "anthropic/claude-opus", thinking: "low", fallbackModels: ["openai/gpt-5"] });
  });

  it("resolves non-alias selectors with no failover", () => {
    expect(resolveDaemonModelSelection({ selector: "gpt-5", aliases, available })).toEqual({
      model: "openai/gpt-5",
      fallbackModels: [],
    });
  });

  it("exact mode ignores aliases, alias thinking, and failover", () => {
    expect(
      resolveDaemonModelSelection({
        selector: "openai/gpt-5",
        modelMatch: "exact",
        aliases,
        available,
        explicitFallbacks: ["google/gemini-pro"],
      }),
    ).toEqual({ model: "openai/gpt-5", fallbackModels: [] });
    expect(() => resolveDaemonModelSelection({ selector: "smart", modelMatch: "exact", aliases, available })).toThrow(
      /provider\/id/,
    );
    expect(() =>
      resolveDaemonModelSelection({ selector: "openai/gpt-9", modelMatch: "exact", aliases, available }),
    ).toThrow(/not available/);
  });

  it("pickAttemptModel returns the primary first, rotates fallbacks, and clamps", () => {
    const fallbacks = ["b", "c"];
    expect(pickAttemptModel("a", fallbacks, 0)).toBe("a");
    expect(pickAttemptModel("a", fallbacks, 1)).toBe("b");
    expect(pickAttemptModel("a", fallbacks, 2)).toBe("c");
    expect(pickAttemptModel("a", fallbacks, 9)).toBe("c");
    expect(pickAttemptModel("a", [], 3)).toBe("a");
    expect(pickAttemptModel("a", undefined, 3)).toBe("a");
    expect(pickAttemptModel("a", fallbacks, -2)).toBe("a");
  });
});

describe("daemon child skills", () => {
  const writeSkill = (root: string, name: string, body: string): void => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\n---\n${body}\n`);
  };

  it("discovers skills from paths, cwd/.pi/skills, and agentDir/skills", () => {
    const cwd = makeTempDir("fabric-skills-cwd-");
    const agentDir = makeTempDir("fabric-skills-agent-");
    const extra = makeTempDir("fabric-skills-extra-");
    writeSkill(path.join(cwd, ".pi", "skills"), "alpha", "ALPHA BODY");
    writeSkill(agentDir + "/skills", "beta", "BETA BODY");
    writeSkill(extra, "gamma", "GAMMA BODY");
    const launch = resolveDaemonChildSkills({
      skills: ["alpha", "beta", "gamma"],
      skillPaths: [extra],
      cwd,
      agentDir,
    })!;
    expect(launch.preload).toContain("ALPHA BODY");
    expect(launch.preload).toContain("BETA BODY");
    expect(launch.preload).toContain("GAMMA BODY");
    expect(launch.catalog.map((file) => path.basename(path.dirname(file))).sort()).toEqual(["alpha", "beta", "gamma"]);
  });

  it("returns undefined without a skills option and an empty launch for false", () => {
    const cwd = makeTempDir("fabric-skills-cwd-");
    expect(resolveDaemonChildSkills({ skills: undefined, cwd })).toBeUndefined();
    expect(resolveDaemonChildSkills({ skills: false, cwd })).toEqual({ catalog: [] });
  });

  it("throws for a required unknown skill and warns for an optional one", () => {
    const cwd = makeTempDir("fabric-skills-cwd-");
    writeSkill(path.join(cwd, ".pi", "skills"), "alpha", "ALPHA BODY");
    expect(() => resolveDaemonChildSkills({ skills: ["alhpa"], cwd })).toThrow(/Unknown skill "alhpa".*alpha/s);
    const warnings: string[] = [];
    const launch = resolveDaemonChildSkills({
      skills: { preload: ["alpha", { name: "nope", required: false }] },
      cwd,
      warn: (message) => warnings.push(message),
    })!;
    expect(launch.preload).toContain("ALPHA BODY");
    expect(warnings).toHaveLength(1);
  });
});

describe("shared daemon hosted runner failover request id", () => {
  const fakeClient = () => {
    const submits: Array<{ requestId?: string }> = [];
    const client = {
      closed: false,
      createConversation: async () => ({}),
      watch: async () => ({ stop: async () => undefined }),
      submit: async (params: { requestId?: string }) => {
        submits.push(params);
        return { submissionId: submits.length };
      },
      close: () => undefined,
    };
    return { client, submits };
  };
  const baseContext = {
    id: "run-1",
    idempotencyKey: "run-1",
    name: "child",
    task: "do it",
    cwd: process.cwd(),
    tools: [] as string[],
    lineage: {},
  } as never;
  const reporter = { usage: () => undefined, finish: () => undefined, fail: () => undefined, update: () => undefined } as never;

  it("uses the attempt idempotencyKey as the daemon requestId in prepare and start", async () => {
    const { client, submits } = fakeClient();
    const runner = createSharedDaemonHostedRunner({ client: client as never });
    const first = runner.prepare(baseContext) as { requestId: string };
    expect(first.requestId).toBe("run-1");
    const relaunch = { ...(baseContext as object), idempotencyKey: "run-1:attempt-2" } as never;
    const locator = runner.prepare(relaunch) as { requestId: string; conversationId: string };
    expect(locator.requestId).toBe("run-1:attempt-2");
    expect(locator.conversationId).toBe("run-1");
    await runner.start(locator, relaunch, reporter);
    expect(submits.map((s) => s.requestId)).toEqual(["run-1:attempt-2"]);
    // A stale locator written before the fix still submits under the attempt key.
    await runner.start({ ...locator, requestId: "run-1" }, relaunch, reporter);
    expect(submits[1]?.requestId).toBe("run-1:attempt-2");
    runner.close();
  });
});
