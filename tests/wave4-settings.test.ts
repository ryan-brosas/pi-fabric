import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_FABRIC_CONFIG, normalizeFabricConfig } from "../src/config.js";
import { buildExecutorSection } from "../src/ui/settings-sections-execution.js";
import { buildCompactionSection, buildExtractiveSection } from "../src/ui/settings-sections-lifecycle.js";
import type { SectionSubmenu } from "../src/ui/settings-submenus.js";
import { buildPartial, coerceValue } from "../src/ui/settings-values.js";

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

describe("wave 4 settings controls", () => {
  it("exposes executor typeCheck, zeroVmBypass, nativeExecForwarder, and opt-in hashline", () => {
    const config = normalizeFabricConfig({});
    const sectionItem = buildExecutorSection({ config, theme, persist: vi.fn() });
    const submenu = sectionItem.submenu!("", () => {}) as SectionSubmenu;

    expect(submenu.items[0]?.id).toBe("executor.kernel");

    const typeCheck = submenu.items.find((item) => item.id === "executor.typeCheck");
    const zeroVm = submenu.items.find((item) => item.id === "executor.zeroVmBypass");
    const nativeForwarder = submenu.items.find((item) => item.id === "executor.nativeExecForwarder");
    const hashline = submenu.items.find((item) => item.id === "executor.hashline");

    expect(typeCheck).toMatchObject({ currentValue: config.executor.typeCheck, values: ["full", "fast"] });
    expect(zeroVm).toMatchObject({ currentValue: String(config.executor.zeroVmBypass), values: ["true", "false"] });
    expect(nativeForwarder).toMatchObject({
      currentValue: String(config.executor.nativeExecForwarder),
      values: ["true", "false"],
    });
    expect(hashline).toMatchObject({ currentValue: "false", values: ["true", "false"] });

    expect(coerceValue("executor.typeCheck", "fast", DEFAULT_FABRIC_CONFIG)).toBe("fast");
    expect(coerceValue("executor.zeroVmBypass", "false", DEFAULT_FABRIC_CONFIG)).toBe(false);
    expect(coerceValue("executor.nativeExecForwarder", "false", DEFAULT_FABRIC_CONFIG)).toBe(false);
    // Optional boolean omitted from DEFAULT_FABRIC_CONFIG must coerce strictly to boolean.
    expect(DEFAULT_FABRIC_CONFIG.executor.hashline).toBeUndefined();
    expect(coerceValue("executor.hashline", "true", DEFAULT_FABRIC_CONFIG)).toBe(true);
    expect(coerceValue("executor.hashline", "false", DEFAULT_FABRIC_CONFIG)).toBe(false);

    expect(buildPartial("executor.hashline", true)).toEqual({ executor: { hashline: true } });
    expect(buildPartial("executor.typeCheck", "fast")).toEqual({ executor: { typeCheck: "fast" } });
  });

  it("exposes compaction.repairOrphans, memory.fts, and memory.pageHistory", () => {
    const config = normalizeFabricConfig({});
    const compactionItem = buildCompactionSection({
      config,
      theme,
      persist: vi.fn(),
      options: { activeModelKey: "openai/gpt-5" },
    });
    const compactionSubmenu = compactionItem.submenu!("", () => {}) as SectionSubmenu;
    const repairOrphans = compactionSubmenu.items.find((item) => item.id === "compaction.repairOrphans");
    expect(repairOrphans).toMatchObject({
      currentValue: String(config.compaction.repairOrphans),
      values: ["true", "false"],
    });

    const memoryItem = buildExtractiveSection({
      config,
      theme,
      persist: vi.fn(),
      options: { classifierModels: [], availableClassifierModels: [] },
    });
    const memorySubmenu = memoryItem.submenu!("", () => {}) as SectionSubmenu;
    expect(memorySubmenu.items[0]?.id).toBe("memory.extractive.mode");
    const fts = memorySubmenu.items.find((item) => item.id === "memory.fts");
    const pageHistory = memorySubmenu.items.find((item) => item.id === "memory.pageHistory");
    expect(fts).toMatchObject({ currentValue: "false", values: ["true", "false"] });
    expect(pageHistory).toMatchObject({ currentValue: "true", values: ["true", "false"] });

    expect(DEFAULT_FABRIC_CONFIG.memory.fts).toBeUndefined();
    expect(DEFAULT_FABRIC_CONFIG.memory.pageHistory).toBe(true);
    expect(coerceValue("compaction.repairOrphans", "false", DEFAULT_FABRIC_CONFIG)).toBe(false);
    expect(coerceValue("memory.fts", "true", DEFAULT_FABRIC_CONFIG)).toBe(true);
    expect(coerceValue("memory.pageHistory", "false", DEFAULT_FABRIC_CONFIG)).toBe(false);

    expect(buildPartial("compaction.repairOrphans", false)).toEqual({ compaction: { repairOrphans: false } });
    expect(buildPartial("memory.fts", true)).toEqual({ memory: { fts: true } });
    expect(buildPartial("memory.pageHistory", true)).toEqual({ memory: { pageHistory: true } });
  });
});
