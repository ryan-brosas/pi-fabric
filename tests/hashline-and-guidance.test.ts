import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeFabricConfig } from "../src/config.js";
import { builtinModelGuidance } from "../src/components/builtin-guidance.js";
import { resolveFabricModelGuidance } from "../src/components/model-guidance.js";
import { applyHashlineEdits, formatHashlines, lineHash } from "../src/core/hashline.js";
import {
  formatDeclareEnumSchemaPatch,
  materializeSequenceFuseProgram,
} from "../src/entropy/passes.js";
import { ProgramStore } from "../src/programs/store.js";
import type { FabricInvocationContext } from "../src/protocol.js";
import { PiToolsProvider } from "../src/providers/pi-tools-provider.js";
import { ProgramsProvider } from "../src/providers/programs-provider.js";

const invocationContext = (cwd: string): FabricInvocationContext => ({
  cwd,
  signal: undefined,
  parentToolCallId: "outer",
  nestedToolCallId: "inner",
  extensionContext: { cwd } as unknown as ExtensionContext,
  update() {},
});

describe("hashline, model guidance, global programs, and entropy materializers", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats and applies hashline edits safely while failing closed on stale hashes", () => {
    const original = "alpha\nbeta\ngamma\ndelta\n";
    const h1 = lineHash("alpha");
    const h2 = lineHash("beta");
    const h3 = lineHash("gamma");
    const h4 = lineHash("delta");

    expect(formatHashlines(original)).toBe(
      `1:${h1}|alpha\n2:${h2}|beta\n3:${h3}|gamma\n4:${h4}|delta\n`,
    );

    const edited = applyHashlineEdits(original, [
      { op: "replace", anchor: `2:${h2}`, endAnchor: `3:${h3}`, content: "BETA\nGAMMA" },
      { op: "insert_after", anchor: `4:${h4}`, content: "epsilon" },
    ]);
    expect(edited).toEqual({
      applied: 2,
      content: "alpha\nBETA\nGAMMA\ndelta\nepsilon\n",
    });

    const deleted = applyHashlineEdits(original, [
      { op: "delete", anchor: `2:${h2}` },
    ]);
    expect(deleted.content).toBe("alpha\ngamma\ndelta\n");

    expect(() =>
      applyHashlineEdits(original, [{ op: "replace", anchor: "2:ff", content: "bad" }]),
    ).toThrow(/mismatch at line 2/);
  });

  it("gates pi.read / pi.edit hashline mode strictly behind opt-in config", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-hashline-"));
    tempDirs.push(dir);
    const file = path.join(dir, "sample.txt");
    fs.writeFileSync(file, "first line\nsecond line\n", "utf8");

    const defaultProvider = new PiToolsProvider(dir);
    const plainRead = await defaultProvider.invoke("read", { path: "sample.txt" }, invocationContext(dir));
    expect(plainRead).toBe("first line\nsecond line\n");

    const hashlineProvider = new PiToolsProvider(dir, undefined, undefined, {
      powerShellToolDefinitionFactory: undefined,
      hashlineEnabled: () => true,
    });
    const anchoredRead = await hashlineProvider.invoke("read", { path: "sample.txt" }, invocationContext(dir)) as string;
    const h2 = lineHash("second line");
    expect(anchoredRead).toContain(`2:${h2}|second line`);

    const editResult = await hashlineProvider.invoke("edit", {
      path: "sample.txt",
      edits: [{ op: "replace", anchor: `2:${h2}`, content: "updated line" }],
    }, invocationContext(dir)) as { ok: boolean; details: { applied: number; hashline: boolean } };
    expect(editResult.ok).toBe(true);
    expect(editResult.details.applied).toBe(1);
    expect(editResult.details.hashline).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("first line\nupdated line\n");
  });

  it("matches model-family guidance profiles while preserving probe/probe", () => {
    const config = normalizeFabricConfig({ jev: { enabled: true } });
    const entries = builtinModelGuidance(config);

    expect(
      resolveFabricModelGuidance(entries, { model: "probe/probe", target: "main" }).sources.map((s) => s.label),
    ).toEqual(["jev-programs"]);
    expect(
      resolveFabricModelGuidance(entries, { model: "anthropic/claude-sonnet-4", target: "main" }).sources.map((s) => s.label),
    ).toEqual(expect.arrayContaining(["jev-programs", "model-claude"]));
    expect(
      resolveFabricModelGuidance(entries, { model: "openai/gpt-5", target: "main" }).sources.map((s) => s.label),
    ).toEqual(expect.arrayContaining(["jev-programs", "model-openai"]));
    expect(
      resolveFabricModelGuidance(entries, { model: "google/gemini-2.5-pro", target: "main" }).sources.map((s) => s.label),
    ).toEqual(expect.arrayContaining(["jev-programs", "model-gemini"]));
  });

  it("supports global ProgramStore fallback and materializes entropy proposals", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fabric-programs-global-"));
    tempDirs.push(dir);
    const projectStore = new ProgramStore(path.join(dir, "project"));
    const globalStore = new ProgramStore(path.join(dir, "global"));
    const provider = new ProgramsProvider(projectStore, () => "typescript", () => undefined, globalStore);
    const ctx = invocationContext(dir);

    const savedGlobal = await provider.invoke("save", {
      name: "global-helper",
      code: "return 42;",
      scope: "global",
    }, ctx) as { ref: string };
    expect(savedGlobal.ref).toMatch(/^global-helper@/);

    const savedProject = await provider.invoke("save", {
      name: "project-helper",
      code: "return 7;",
    }, ctx) as { ref: string };
    expect(savedProject.ref).toMatch(/^project-helper@/);

    const resolvedGlobal = await provider.invoke("get", { ref: "global-helper" }, ctx) as { name: string };
    expect(resolvedGlobal.name).toBe("global-helper");

    const listedAll = await provider.invoke("list", {}, ctx) as Array<{ name: string }>;
    expect(listedAll.map((item) => item.name)).toEqual(["global-helper", "project-helper"]);

    const listedGlobalOnly = await provider.invoke("list", { scope: "global" }, ctx) as Array<{ name: string }>;
    expect(listedGlobalOnly.map((item) => item.name)).toEqual(["global-helper"]);

    const fused = materializeSequenceFuseProgram({
      kind: "sequence-fuse",
      sequence: ["tools.search", "tools.describe", "state.get"],
      occurrences: 4,
    });
    expect(fused.kind).toBe("fabric");
    expect(fused.code).toContain("tools.describe");
    const saveFused = await provider.invoke("save", fused, ctx) as { ref: string };
    expect(saveFused.ref).toMatch(/^fused-/);

    const enumPatch = formatDeclareEnumSchemaPatch({
      kind: "declare-enum",
      ref: "memory.recall",
      key: "scope",
      values: ["project", "global"],
      calls: 12,
      distinct: 2,
      topShare: 0.75,
    });
    expect(enumPatch.patch.properties.scope).toEqual({
      enum: ["project", "global"],
      "x-fabric-enum-candidate": true,
    });
  });
});
