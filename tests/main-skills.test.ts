import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveChildSkills, sessionSkills } from "../src/agents/child-skills.js";
import { DEFAULT_FABRIC_CONFIG, loadFabricConfig, normalizeFabricConfig, saveFabricConfig } from "../src/config.js";
import {
  MAX_PACK_PRELOAD_SKILLS,
  MAX_PRELOAD_SKILLS,
  assertKnownSkillPack,
  expandSkillSelection,
  mainSkillsConfigValue,
  sanitizeFactorySkillsInput,
} from "../src/core/main-skills-config.js";
import { mainSkillsPreload, type MainSkillsHost } from "../src/agents/main-skills.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

let sessions = 0;
const host = (overrides: Partial<MainSkillsHost> = {}): MainSkillsHost & { warnings: string[] } => {
  const warnings: string[] = [];
  return {
    sessionKey: `session-${++sessions}`,
    names: [],
    commands: () => [],
    env: {},
    managedHost: false,
    warn: (message) => { warnings.push(message); },
    warnings,
    ...overrides,
  };
};

describe("mainSkillsPreload", () => {
  it("returns undefined for an empty list and reads nothing", () => {
    const commands = vi.fn(() => []);
    const read = vi.spyOn(fs, "readFileSync");
    const empty = host({ commands });
    expect(mainSkillsPreload(empty)).toBeUndefined();
    expect(commands).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(empty.warnings).toEqual([]);
  });

  /** Writes a skill the way Pi lays one out on disk and returns its SKILL.md path. */
  const writeSkill = (root: string, name: string, body: string, frontmatter = ""): string => {
    const dir = path.join(root, "skills", name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "SKILL.md");
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${name} skill\n${frontmatter}---\n\n${body}\n`);
    return file;
  };
  const skillCommand = (name: string, file: string) =>
    ({ name: `skill:${name}`, source: "skill", sourceInfo: { path: file } });
  const temp = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-main-skills-"));
    roots.push(root);
    return root;
  };

  it("returns the block a child gets for the same skills", () => {
    const root = temp();
    const commands = [
      { name: "fabric", source: "extension", sourceInfo: { path: "/ext/index.js" } },
      skillCommand("writing", writeSkill(root, "writing", "WRITING BODY: see <skill-dir>/notes.md.")),
      skillCommand("review", writeSkill(root, "review", "REVIEW BODY: report defects only.")),
    ];
    const main = host({ names: ["writing", "review"], commands: () => commands });
    const child = resolveChildSkills(
      { preload: [{ name: "writing", required: true }, { name: "review", required: true }], inherit: false },
      sessionSkills(commands),
      () => {},
    );
    expect(child.preload).toContain("WRITING BODY");
    expect(mainSkillsPreload(main)).toBe(child.preload);
    expect(main.warnings).toEqual([]);
  });

  it("resolves a skill hidden from the model by name", () => {
    const root = temp();
    const file = writeSkill(root, "manual", "MANUAL BODY.", "disable-model-invocation: true\n");
    const main = host({ names: ["manual"], commands: () => [skillCommand("manual", file)] });
    expect(mainSkillsPreload(main)).toContain("MANUAL BODY.");
    expect(main.warnings).toEqual([]);
  });

  it("freezes the block for a session and list, and reads the files again for a new session", () => {
    const root = temp();
    const file = writeSkill(root, "writing", "FIRST BODY.");
    const commands = vi.fn(() => [skillCommand("writing", file)]);
    const main = host({ names: ["writing"], commands });
    const first = mainSkillsPreload(main);
    expect(first).toContain("FIRST BODY.");
    writeSkill(root, "writing", "SECOND BODY.");
    expect(mainSkillsPreload(main)).toBe(first);
    expect(commands).toHaveBeenCalledTimes(1);
    const reloaded = mainSkillsPreload({ ...main, sessionKey: `${main.sessionKey}-reload` });
    expect(reloaded).toContain("SECOND BODY.");
    expect(reloaded).not.toContain("FIRST BODY.");
  });

  it("renders a changed list once and keeps each list's bytes", () => {
    const root = temp();
    const writing = writeSkill(root, "writing", "WRITING BODY.");
    const review = writeSkill(root, "review", "REVIEW BODY.");
    const commands = vi.fn(() => [skillCommand("writing", writing), skillCommand("review", review)]);
    const main = host({ names: ["writing"], commands });
    const one = mainSkillsPreload(main);
    const two = mainSkillsPreload({ ...main, names: ["writing", "review"] });
    expect(one).not.toContain("REVIEW BODY.");
    expect(two).toContain("WRITING BODY.");
    expect(two).toContain("REVIEW BODY.");
    expect(mainSkillsPreload({ ...main, names: ["writing", "review"] })).toBe(two);
    expect(mainSkillsPreload(main)).toBe(one);
    expect(commands).toHaveBeenCalledTimes(2);
  });

  it("keeps two live sessions from evicting each other", () => {
    const root = temp();
    const file = writeSkill(root, "writing", "WRITING BODY.");
    const commands = vi.fn(() => [skillCommand("writing", file)]);
    const first = host({ names: ["writing"], commands });
    const second = host({ names: ["writing"], commands });
    for (const session of [first, second, first, second]) mainSkillsPreload(session);
    expect(commands).toHaveBeenCalledTimes(2);
  });

  it("keeps a bounded number of frozen blocks", () => {
    const root = temp();
    const file = writeSkill(root, "writing", "WRITING BODY.");
    const commands = vi.fn(() => [skillCommand("writing", file)]);
    const oldest = host({ names: ["writing"], commands });
    mainSkillsPreload(oldest);
    for (let index = 0; index < 8; index += 1) mainSkillsPreload(host({ names: ["writing"], commands }));
    expect(commands).toHaveBeenCalledTimes(9);
    mainSkillsPreload(oldest);
    expect(commands).toHaveBeenCalledTimes(10);
  });

  it("adds a notice line and warns once for an unknown name", () => {
    const root = temp();
    const file = writeSkill(root, "writing", "WRITING BODY.");
    const main = host({ names: ["writing", "zen-mdoe"], commands: () => [skillCommand("writing", file)] });
    const block = mainSkillsPreload(main);
    expect(block).toContain("WRITING BODY.");
    expect(block?.split("\n").at(-1)).toBe(
      'Skill "zen-mdoe" is listed in skills.preload and did not load: no skill with that name in this session. Tell the user before you start work.',
    );
    expect(block).not.toContain("Available skills");
    expect(main.warnings).toHaveLength(1);
    expect(main.warnings[0]).toContain('"zen-mdoe"');
    mainSkillsPreload(main);
    expect(main.warnings).toHaveLength(1);
  });

  it("adds a notice line and warns once for a skill file it cannot read", () => {
    const root = temp();
    const gone = path.join(root, "skills", "gone", "SKILL.md");
    const main = host({ names: ["gone"], commands: () => [skillCommand("gone", gone)] });
    expect(mainSkillsPreload(main)).toBe(
      'Skill "gone" is listed in skills.preload and did not load: the skill file could not be read. Tell the user before you start work.',
    );
    expect(main.warnings).toHaveLength(1);
  });

  it("returns undefined and warns once when the session has no skills", () => {
    const main = host({ names: ["writing"], commands: () => [{ name: "fabric", source: "extension" }] });
    expect(mainSkillsPreload(main)).toBeUndefined();
    expect(mainSkillsPreload(main)).toBeUndefined();
    expect(main.warnings).toHaveLength(1);
    expect(main.warnings[0]).toContain("no skills");
  });

  it("warns once with the size and loads in full when the block passes 32,000 bytes", () => {
    const root = temp();
    const body = "é".repeat(16_001);
    const main = host({ names: ["big"], commands: () => [skillCommand("big", writeSkill(root, "big", body))] });
    const block = mainSkillsPreload(main);
    expect(block).toContain(body);
    mainSkillsPreload(main);
    expect(main.warnings).toHaveLength(1);
    expect(main.warnings[0]).toContain(Buffer.byteLength(block!, "utf8").toLocaleString("en-US"));
    expect(main.warnings[0]).toContain("32,000");
  });

  it("stays quiet for a block of 32,000 bytes or less", () => {
    const root = temp();
    const main = host({ names: ["small"], commands: () => [skillCommand("small", writeSkill(root, "small", "x".repeat(20_000)))] });
    expect(mainSkillsPreload(main)).toContain("x".repeat(20_000));
    expect(main.warnings).toEqual([]);
  });

  it("skips a child agent, an actor, and a managed host", () => {
    const root = temp();
    const commands = vi.fn(() => [skillCommand("writing", writeSkill(root, "writing", "WRITING BODY."))]);
    const skipped = [
      host({ names: ["writing"], commands, env: { PI_FABRIC_PARENT_RUN: "run-1" } }),
      host({ names: ["writing"], commands, env: { PI_FABRIC_ACTOR_ID: "actor-1" } }),
      host({ names: ["writing"], commands, managedHost: true }),
    ];
    for (const each of skipped) {
      expect(mainSkillsPreload(each)).toBeUndefined();
      expect(each.warnings).toEqual([]);
    }
    expect(commands).not.toHaveBeenCalled();
  });

  it("never throws when the host fails", () => {
    const broken = host({ names: ["writing"], commands: () => { throw new Error("commands unavailable"); } });
    expect(mainSkillsPreload(broken)).toBeUndefined();
    expect(broken.warnings).toHaveLength(1);
    const loud = host({
      names: ["writing"], commands: () => [],
      warn: () => { throw new Error("no UI"); },
    });
    expect(mainSkillsPreload(loud)).toBeUndefined();
  });
});

describe("skills.preload config", () => {
  it("is off by default", () => {
    expect(mainSkillsConfigValue(undefined)).toEqual({ preload: [] });
    expect(mainSkillsConfigValue({})).toEqual({ preload: [] });
    expect(DEFAULT_FABRIC_CONFIG.skills).toEqual({ preload: [] });
    expect(normalizeFabricConfig({}).skills).toEqual({ preload: [] });
  });

  it("reads a list of skill names", () => {
    expect(MAX_PRELOAD_SKILLS).toBe(8);
    const names = Array.from({ length: MAX_PRELOAD_SKILLS }, (_, index) => `skill-${index}`);
    expect(mainSkillsConfigValue({ preload: names })).toEqual({ preload: names });
    expect(normalizeFabricConfig({ skills: { preload: [" zen-mode "] } }).skills).toEqual({ preload: ["zen-mode"] });
  });

  it("throws at config load for each malformed value", () => {
    const malformed: Array<[unknown, RegExp]> = [
      [["zen-mode"], /skills must be an object/],
      ["zen-mode", /skills must be an object/],
      [null, /skills must be an object/],
      [{ preload: "zen-mode" }, /skills\.preload must be a list/],
      [{ preload: [""] }, /skills\.preload\[0\]/],
      [{ preload: ["zen-mode", "  "] }, /skills\.preload\[1\]/],
      [{ preload: [7] }, /skills\.preload\[0\]/],
      [{ preload: ["skills/zen-mode/SKILL.md"] }, /is a path/],
      [{ preload: ["skills\\zen-mode"] }, /is a path/],
      [{ preload: [], children: ["zen-mode"] }, /Unknown key skills\.children/],
      [{ preload: Array.from({ length: MAX_PRELOAD_SKILLS + 1 }, (_, index) => `skill-${index}`) }, /at most 8/],
    ];
    for (const [value, message] of malformed) {
      expect(() => mainSkillsConfigValue(value), JSON.stringify(value)).toThrow(message);
      expect(() => normalizeFabricConfig({ skills: value }), JSON.stringify(value)).toThrow(message);
    }
  });

  const location = (trusted: boolean, globalSkills: unknown, projectSkills?: unknown) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-main-skills-config-"));
    roots.push(root);
    const cwd = path.join(root, "project");
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "fabric.json"), JSON.stringify({ skills: globalSkills }));
    if (projectSkills !== undefined) {
      fs.writeFileSync(path.join(cwd, ".pi", "fabric.json"), JSON.stringify({ skills: projectSkills }));
    }
    return { cwd, agentDir, projectTrusted: trusted };
  };

  it("lets a trusted project list replace the global list", () => {
    const global = { preload: ["zen-mode", "tdd"] };
    expect(loadFabricConfig(location(true, global)).skills.preload).toEqual(["zen-mode", "tdd"]);
    expect(loadFabricConfig(location(true, global, { preload: ["unslop"] })).skills.preload).toEqual(["unslop"]);
    expect(loadFabricConfig(location(true, global, { preload: [] })).skills.preload).toEqual([]);
    expect(loadFabricConfig(location(true, global, {})).skills.preload).toEqual(["zen-mode", "tdd"]);
    expect(loadFabricConfig(location(false, global, { preload: ["unslop"] })).skills.preload).toEqual(["zen-mode", "tdd"]);
  });

  it("fails the load for a malformed file and refuses to save one", () => {
    expect(() => loadFabricConfig(location(true, { preload: ["a/b"] }))).toThrow(/is a path/);
    const target = location(true, { preload: ["zen-mode"] });
    expect(() => saveFabricConfig({ ...target, scope: "global" }, { skills: { preload: "zen-mode" } })).toThrow(/skills\.preload/);
    expect(loadFabricConfig(target).skills.preload).toEqual(["zen-mode"]);
  });
});

describe("skills.packs and factory skill selectors", () => {
  it("parses packs, defaults array shorthand inherit=false, and validates bounds/prototype keys", () => {
    const parsed = mainSkillsConfigValue({
      packs: {
        builder: ["tdd", { name: "no-comments", required: false }],
        reviewer: { preload: [{ name: "code-review", required: true }], inherit: true },
      },
    });
    expect(parsed.packs).toEqual({
      builder: { preload: ["tdd", { name: "no-comments", required: false }], inherit: false },
      reviewer: { preload: ["code-review"], inherit: true },
    });

    const tooMany = Array.from({ length: MAX_PACK_PRELOAD_SKILLS + 1 }, (_, i) => `skill-${i}`);
    expect(() => mainSkillsConfigValue({ packs: { big: tooMany } })).toThrow(/at most 16/);
    expect(() => mainSkillsConfigValue({ packs: { constructor: ["tdd"] } })).toThrow(/Invalid skill pack name/);
    expect(() => mainSkillsConfigValue({ packs: { prototype: ["tdd"] } })).toThrow(/Invalid skill pack name/);
    expect(() => mainSkillsConfigValue({ packs: { "bad/name": ["tdd"] } })).toThrow(/Invalid skill pack name/);
  });

  it("sanitizes factory selectors and fails closed on malformed or unknown pack values", () => {
    expect(sanitizeFactorySkillsInput(undefined)).toBeUndefined();
    expect(sanitizeFactorySkillsInput(false)).toBe(false);
    expect(sanitizeFactorySkillsInput(" @builder ")).toBe("@builder");
    expect(sanitizeFactorySkillsInput(["tdd", { name: "opt", required: false }])).toEqual([
      "tdd",
      { name: "opt", required: false },
    ]);
    expect(sanitizeFactorySkillsInput({ pack: " builder ", preload: ["extra"], inherit: true })).toEqual({
      pack: "builder",
      preload: ["extra"],
      inherit: true,
    });

    expect(() => sanitizeFactorySkillsInput("builder")).toThrow(/@<pack>/);
    expect(() => sanitizeFactorySkillsInput("@constructor")).toThrow(/@<pack>/);
    expect(() => sanitizeFactorySkillsInput({})).toThrow(/at least one of pack, preload, or inherit/);
    expect(() => sanitizeFactorySkillsInput({ pack: "builder", badKey: 1 })).toThrow(/Unknown key/);
    expect(() => sanitizeFactorySkillsInput(["../escape"])).toThrow(/is a path/);

    const known = new Set(["builder"]);
    expect(() => assertKnownSkillPack("@builder", known)).not.toThrow();
    expect(() => assertKnownSkillPack("@ghost", known, "schedule.skills")).toThrow(/Unknown skill pack "ghost"/);
    expect(() => assertKnownSkillPack({ pack: "ghost" }, known, "actor.skills")).toThrow(/Unknown skill pack "ghost"/);
  });

  it("expands pack + explicit overrides so explicit required/inherit win", () => {
    const packs = mainSkillsConfigValue({
      packs: {
        builder: ["tdd", { name: "optional-check", required: false }],
      },
    }).packs!;

    expect(expandSkillSelection("@builder", packs)).toEqual({
      preload: [
        { name: "tdd", required: true },
        { name: "optional-check", required: false },
      ],
      inherit: false,
    });

    expect(
      expandSkillSelection(
        { pack: "builder", preload: ["optional-check", "extra-guide"], inherit: true },
        packs,
      ),
    ).toEqual({
      preload: [
        { name: "tdd", required: true },
        { name: "optional-check", required: true },
        { name: "extra-guide", required: true },
      ],
      inherit: true,
    });

    expect(() => expandSkillSelection("@missing", packs)).toThrow(/Unknown skill pack "missing"/);
  });
});
