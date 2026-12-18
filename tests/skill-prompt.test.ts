import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createExtensionRuntime, ExtensionRunner, type ExtensionAPI, type Skill } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveChildSkills, sessionSkills } from "../src/agents/child-skills.js";
import { CapturedToolCatalog } from "../src/capture/catalog.js";
import { normalizeFabricConfig } from "../src/config.js";
import { restoreSkillsForFullCodePrompt } from "../src/core/skill-prompt.js";
import { FabricState } from "../src/fabric-state.js";

const makeSkill = (
  input: Pick<Skill, "name" | "description" | "filePath"> & Partial<Skill>,
): Skill => ({
  baseDir: `/skills/${input.name}`,
  sourceInfo: {} as Skill["sourceInfo"],
  disableModelInvocation: false,
  ...input,
});

const skills: Skill[] = [
  makeSkill({
    name: "release-risk",
    description: "Review launch plans for operational risk.",
    filePath: "/skills/release-risk/SKILL.md",
  }),
  makeSkill({
    name: "manual-only",
    description: "Run only when explicitly invoked.",
    filePath: "/skills/manual-only/SKILL.md",
    disableModelInvocation: true,
  }),
];

const occurrences = (value: string, search: string): number =>
  value.split(search).length - 1;

describe("full code skill prompt", () => {
  it("supports a host reader or no loading instruction without changing ordinary defaults", () => {
    expect(restoreSkillsForFullCodePrompt("base", skills, true, "mcp.files.read")).toContain("Use `mcp.files.read` inside `fabric_exec`");
    const managed = restoreSkillsForFullCodePrompt("base", skills, true, null);
    expect(managed).toContain("<name>release-risk</name>");
    expect(managed).not.toMatch(/pi\.read|Use the read tool/);
  });
  it("restores Pi's skill catalog before the working directory", () => {
    const prompt = restoreSkillsForFullCodePrompt(
      "Core prompt\nCurrent working directory: /workspace",
      skills,
    );

    expect(prompt).toContain(
      "Use `pi.read` inside `fabric_exec` to load a skill's file when the task matches its description.",
    );
    expect(prompt).toContain("<name>release-risk</name>");
    expect(prompt).not.toContain("manual-only");
    expect(prompt.indexOf("<available_skills>")).toBeLessThan(
      prompt.indexOf("Current working directory:"),
    );
  });

  it("uses Pi's XML escaping for model-visible skill metadata", () => {
    const prompt = restoreSkillsForFullCodePrompt(
      "Core prompt",
      [makeSkill({
        name: "review",
        description: 'Review <plans> & "risks".',
        filePath: "/skills/a&b/SKILL.md",
      })],
    );

    expect(prompt).toContain("Review &lt;plans&gt; &amp; &quot;risks&quot;.");
    expect(prompt).toContain("/skills/a&amp;b/SKILL.md");
  });

  it("adapts an existing Pi skill section instead of duplicating it", () => {
    const original = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
      "Current working directory: /workspace",
    ].join("\n");

    const prompt = restoreSkillsForFullCodePrompt(original, skills);

    expect(occurrences(prompt, "<available_skills>")).toBe(1);
    expect(prompt).not.toContain("Use the read tool to load a skill");
    expect(prompt).toContain("Use `pi.read` inside `fabric_exec`");
  });

  it("leaves the prompt unchanged when every skill requires explicit invocation", () => {
    const prompt = "Core prompt\nCurrent working directory: /workspace";
    expect(
      restoreSkillsForFullCodePrompt(prompt, [skills[1]!]),
    ).toBe(prompt);
  });

  it("keeps a catalog another handler left in a forced prompt when no skills arrive", () => {
    // An earlier handler may force a whole prompt and a later one may clear
    // the structured list it has already rendered. An empty list then means
    // "no metadata", not "remove the catalog".
    const original = [
      "Core prompt",
      "<skills>",
      "The following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
      "</skills>",
      "Current working directory: /workspace",
    ].join("\n");

    const prompt = restoreSkillsForFullCodePrompt(original, []);

    expect(prompt).toContain("<name>release-risk</name>");
    expect(occurrences(prompt, "<available_skills>")).toBe(1);
    expect(prompt).not.toContain("Use the read tool to load a skill");
    expect(prompt).toContain("Use `pi.read` inside `fabric_exec`");
  });

  it("removes a rendered catalog when the authoritative list has only manual skills", () => {
    const original = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>manual-only</name></skill>",
      "</available_skills>",
      "Current working directory: /workspace",
    ].join("\n");

    const prompt = restoreSkillsForFullCodePrompt(original, [skills[1]!]);

    expect(prompt).not.toContain("<available_skills>");
    expect(prompt).not.toContain("manual-only");
  });

  it("normalizes any generated loader line in a preserved catalog", () => {
    const catalog = (loader: string) => [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      loader,
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
    ].join("\n");
    const fabricLoader = "Use `pi.read` inside `fabric_exec` to load a skill's file when the task matches its description.";

    const managed = restoreSkillsForFullCodePrompt(catalog(fabricLoader), [], true, null);
    expect(managed).toContain("<name>release-risk</name>");
    expect(managed).not.toMatch(/load a skill's file/);

    const hosted = restoreSkillsForFullCodePrompt(
      catalog("Use bash to load a skill's file when the task matches its description."), [], true, "mcp.files.read",
    );
    expect(hosted).toContain("Use `mcp.files.read` inside `fabric_exec`");
    expect(hosted).not.toContain("Use bash");

    const native = restoreSkillsForFullCodePrompt(
      catalog("Load a skill's file when the task matches its description."), [], false,
    );
    expect(native).toContain("Use the read tool to load a skill's file");
    expect(occurrences(native, "load a skill's file")).toBe(1);
  });

  it("rewrites only whole generated loader lines and leaves one", () => {
    // The earlier prefix pattern rewrote this sentence; a whole-line match must not.
    const custom = "Use care and then try to load a skill's file when the task matches its description.";
    const original = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      custom,
      "Use the read tool to load a skill's file when the task matches its description.",
      "Use `mcp.files.read` inside `fabric_exec` to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
    ].join("\n");

    const managed = restoreSkillsForFullCodePrompt(original, [], true, null);
    expect(managed).toContain(custom);
    expect(occurrences(managed, "load a skill's file")).toBe(1);

    const fabric = restoreSkillsForFullCodePrompt(original, [], true);
    expect(fabric).toContain(custom);
    expect(occurrences(fabric, "Use `pi.read` inside `fabric_exec`")).toBe(1);
    expect(occurrences(fabric, "load a skill's file")).toBe(2);
    expect(fabric).toContain("<name>release-risk</name>");
  });

  it("replaces a loader line padded with spaces and tabs without duplicating it", () => {
    const prologue = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
    ];
    const list = [
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
    ];
    const original = [
      ...prologue,
      " \tUse the read tool to load a skill's file when the task matches its description.\t ",
      ...list,
    ].join("\n");

    expect(restoreSkillsForFullCodePrompt(original, [])).toBe([
      ...prologue,
      "Use `pi.read` inside `fabric_exec` to load a skill's file when the task matches its description.",
      ...list,
    ].join("\n"));
  });

  it("normalizes CRLF loader lines and ignores a prose mention of the list tag", () => {
    const original = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      "Skills are listed in <available_skills> below.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "Use bash to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
    ].join("\r\n");

    const managed = restoreSkillsForFullCodePrompt(original, [], true, null);
    expect(occurrences(managed, "load a skill's file")).toBe(0);
    expect(managed).toContain("Skills are listed in <available_skills> below.\r\n");

    const fabric = restoreSkillsForFullCodePrompt(original, [], true);
    expect(occurrences(fabric, "load a skill's file")).toBe(1);
    expect(fabric).toContain("tasks.\r\nUse `pi.read` inside `fabric_exec` to load a skill's file when the task matches its description.\r\n");
    expect(fabric).toContain("<name>release-risk</name>");
  });

  it("leaves the skill list alone when the opening tag is inline or follows the heading", () => {
    const description = "Use bash to load a skill's file when the task matches its description.";
    for (const eol of ["\n", "\r\n"]) {
      const inline = [
        "Core prompt",
        "The following skills provide specialized instructions for specific tasks.",
        "Use the read tool to load a skill's file when the task matches its description.",
        `<available_skills><skill><name>matrix</name><description>`,
        description,
        "</description></skill></available_skills>",
      ].join(eol);
      const managed = restoreSkillsForFullCodePrompt(inline, [], true, null);
      expect(managed).toContain(`${eol}${description}${eol}`);
      expect(occurrences(managed, "load a skill's file")).toBe(1);

      const abutting = `Core prompt${eol}The following skills provide specialized instructions for specific tasks.<available_skills>${eol}  <skill><name>matrix</name></skill>${eol}</available_skills>`;
      const fabric = restoreSkillsForFullCodePrompt(abutting, [], true);
      expect(fabric).toContain(`tasks.${eol}Use \`pi.read\` inside \`fabric_exec\` to load a skill's file when the task matches its description.${eol}<available_skills>`);
    }
  });

  it("does not take a prose mention of the tag for the list opener", () => {
    const loader = "Use the read tool to load a skill's file when the task matches its description.";
    for (const eol of ["\n", "\r\n"]) {
      for (const mention of [" <available_skills> is the catalog tag.", `${eol}<available_skills> is the catalog tag.`, `${eol}<available_skills> <example> is the catalog tag.`]) {
        const prompt = [
          `Core prompt${eol}The following skills provide specialized instructions for specific tasks.${mention}`,
          loader,
          "<available_skills>",
          "  <skill><name>matrix</name></skill>",
          "</available_skills>",
        ].join(eol);
        const removed = restoreSkillsForFullCodePrompt(prompt, [], true, null);
        expect(removed).not.toContain(loader);
        expect(removed).toContain("is the catalog tag.");
        const replaced = restoreSkillsForFullCodePrompt(prompt, [], true);
        expect(occurrences(replaced, "load a skill's file")).toBe(1);
        expect(replaced).toContain("Use `pi.read` inside `fabric_exec`");
      }
    }
  });

  it("ignores prose </available_skills>, quoted headings in project_context, and deduplicates same-line loaders", () => {
    const withProseClose = [
      "Core prompt",
      "The following skills provide specialized instructions for specific tasks.",
      "Skills appear inside <available_skills>...</available_skills> below.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
    ].join("\n");
    const preserved = restoreSkillsForFullCodePrompt(withProseClose, [], true);
    expect(preserved).toContain("Use `pi.read` inside `fabric_exec`");
    expect(preserved).not.toContain("Use the read tool to load a skill");
    expect(preserved).toContain("<name>release-risk</name>");

    const replaced = restoreSkillsForFullCodePrompt(withProseClose, skills, true);
    expect(occurrences(replaced, "</available_skills>")).toBe(1);
    expect(replaced).toContain("<name>release-risk</name>");

    const withQuotedHeading = [
      "<project_context>",
      'Docs quote: "The following skills provide specialized instructions for specific tasks."',
      "</project_context>",
      "<skills>",
      "The following skills provide specialized instructions for specific tasks. Use the read tool to load a skill's file when the task matches its description.",
      "<available_skills>",
      "  <skill><name>release-risk</name></skill>",
      "</available_skills>",
      "</skills>",
    ].join("\n");
    const scoped = restoreSkillsForFullCodePrompt(withQuotedHeading, [], true);
    expect(scoped.indexOf("Use `pi.read`")).toBeGreaterThan(scoped.indexOf("</project_context>"));
    expect(scoped).not.toContain("Use the read tool to load a skill");
    expect(occurrences(scoped, "load a skill's file")).toBe(1);
    expect(scoped).toContain('Docs quote: "The following skills provide specialized instructions for specific tasks."');
  });

  it("appends the catalog when a custom prompt has no working-directory marker", () => {
    const prompt = restoreSkillsForFullCodePrompt("Custom prompt", skills);

    expect(prompt.startsWith("Custom prompt\n\nThe following skills")).toBe(true);
    expect(prompt).toContain("<available_skills>");
  });
});

// The skills.preload handler runs through Pi's own before_agent_start pipeline.
describe("main skill preload handler", () => {
  type Handler = (event: unknown, context: unknown) => unknown;
  const roots: string[] = [];

  beforeAll(() => import("../src/index.js"), 60_000);
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  const writeSkill = (name: string, body: string, root = fs.mkdtempSync(path.join(os.tmpdir(), "fabric-main-skills-handler-"))): string => {
    if (!roots.includes(root)) roots.push(root);
    const file = path.join(root, "skills", name, "SKILL.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${name} skill\n---\n\n${body}\n`);
    return file;
  };

  const extension = (name: string, handlers: Map<string, Handler[]>) => ({
    path: name, resolvedPath: name, sourceInfo: {}, handlers,
    tools: new Map(), messageRenderers: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map(),
  });

  const loadFabric = async (input: { preload: string[]; skillFiles: Record<string, string>; activeTools?: string[] }) => {
    vi.spyOn(FabricState.prototype, "bootstrapped", "get").mockReturnValue(true);
    vi.spyOn(FabricState.prototype, "cwd", "get").mockReturnValue(process.cwd());
    vi.spyOn(FabricState.prototype, "config", "get").mockReturnValue(normalizeFabricConfig({ skills: { preload: input.preload } }));
    vi.spyOn(CapturedToolCatalog.prototype, "list").mockReturnValue([]);
    const handlers = new Map<string, Handler[]>();
    const commands = [
      { name: "fabric", source: "extension", sourceInfo: { path: "/ext/index.js" } },
      ...Object.entries(input.skillFiles).map(([name, file]) => ({ name: `skill:${name}`, source: "skill", sourceInfo: { path: file } })),
    ];
    const getCommands = vi.fn(() => commands);
    const pi = {
      events: { emit: vi.fn(), on: vi.fn(() => () => {}) },
      on: vi.fn((name: string, handler: Handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); }),
      getActiveTools: vi.fn(() => input.activeTools ?? ["fabric_exec"]), getAllTools: vi.fn(() => []), getCommands,
      registerCommand: vi.fn(), registerMessageRenderer: vi.fn(), registerTool: vi.fn(),
      setActiveTools: vi.fn(), sendMessage: vi.fn(), appendEntry: vi.fn(), getThinkingLevel: vi.fn(() => "off"),
    } as unknown as ExtensionAPI;
    const { default: piFabric } = await import("../src/index.js");
    await piFabric(pi);
    return {
      fabric: extension("pi-fabric", new Map([["before_agent_start", handlers.get("before_agent_start") ?? []]])),
      commands,
      getCommands,
    };
  };

  const startRun = async (extensions: ReturnType<typeof extension>[], sessionManager: unknown = { getSessionId: () => "session-1" }) => {
    const runner = new ExtensionRunner(extensions as never, createExtensionRuntime(), process.cwd(), sessionManager as never, {} as never);
    const errors: string[] = [];
    runner.onError((error) => { errors.push(error.error); });
    const notify = vi.fn();
    (runner as unknown as { uiContext: unknown }).uiContext = { notify };
    (runner as unknown as { getModel: () => undefined }).getModel = () => undefined;
    (runner as unknown as { getSignalFn: () => undefined }).getSignalFn = () => undefined;
    let rendered = "";
    const observer = extension("observer", new Map([["before_agent_start", [(event: unknown) => {
      rendered = (event as { systemPrompt: string }).systemPrompt;
    }]]]));
    const result = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "inspect" },
      { cwd: "/work", selectedTools: ["fabric_exec"], skills: [] },
    );
    await new ExtensionRunner([observer] as never, createExtensionRuntime(), process.cwd(), {} as never, {} as never)
      .emitBeforeAgentStart({ messageType: "user", prompt: "inspect" }, result.systemPromptOptions);
    const options = result.systemPromptOptions as typeof result.systemPromptOptions & { sections: Record<string, string> };
    return { options, rendered, errors, notify };
  };

  const childBlock = (commands: Parameters<typeof sessionSkills>[0], names: string[]): string =>
    resolveChildSkills({ preload: names.map((name) => ({ name, required: true })), inherit: false }, sessionSkills(commands), () => {}).preload!;

  it("puts the skills in their own prompt section and keeps the bytes for the session", async () => {
    const file = writeSkill("routing", "ROUTING BODY: open the playbook first.");
    const { fabric, commands } = await loadFabric({ preload: ["routing"], skillFiles: { routing: file } });
    const expected = childBlock(commands, ["routing"]);
    const first = await startRun([fabric]);
    expect(first.errors).toEqual([]);
    expect(first.options.forceSystemPrompt).toBeUndefined();
    expect(first.options.sections.fabric_skills).toBe(expected);
    expect(first.options.sections.fabric).toContain("fabric_exec");
    expect(first.rendered).toContain(`<fabric_skills>\n${expected}\n</fabric_skills>`);
    expect(occurrences(first.rendered, "ROUTING BODY")).toBe(1);
    expect(first.notify).not.toHaveBeenCalled();

    fs.writeFileSync(file, "EDITED BODY.\n");
    const second = await startRun([fabric]);
    expect(second.options.sections.fabric_skills).toBe(expected);
  });

  it("appends the block to a prompt an earlier handler forced", async () => {
    const file = writeSkill("routing", "ROUTING BODY: open the playbook first.");
    const { fabric, commands } = await loadFabric({ preload: ["routing"], skillFiles: { routing: file } });
    const earlier = extension("earlier", new Map([["before_agent_start", [() => ({ systemPrompt: "Forced base prompt." })]]]));
    const { options, rendered, errors } = await startRun([earlier, fabric]);
    expect(errors).toEqual([]);
    expect(options.sections.fabric_skills).toBeUndefined();
    expect(rendered.startsWith("Forced base prompt.")).toBe(true);
    expect(rendered.endsWith(`\n\n${childBlock(commands, ["routing"])}`)).toBe(true);
    expect(occurrences(rendered, "ROUTING BODY")).toBe(1);
  });

  it("still preloads when fabric_exec is inactive", async () => {
    const file = writeSkill("routing", "ROUTING BODY: open the playbook first.");
    const { fabric, commands } = await loadFabric({ preload: ["routing"], skillFiles: { routing: file }, activeTools: ["read"] });
    const { options, errors } = await startRun([fabric]);
    expect(errors).toEqual([]);
    expect(options.sections.fabric).toBeUndefined();
    expect(options.sections.fabric_skills).toBe(childBlock(commands, ["routing"]));
  });

  it("tells the model and the user once when a listed skill is missing", async () => {
    const file = writeSkill("routing", "ROUTING BODY: open the playbook first.");
    const { fabric } = await loadFabric({ preload: ["routing", "gone"], skillFiles: { routing: file } });
    const first = await startRun([fabric]);
    expect(first.errors).toEqual([]);
    expect(first.options.sections.fabric_skills).toContain("ROUTING BODY");
    expect(first.options.sections.fabric_skills).toContain(
      'Skill "gone" is listed in skills.preload and did not load: no skill with that name in this session. Tell the user before you start work.',
    );
    expect(first.notify).toHaveBeenCalledTimes(1);
    expect(first.notify).toHaveBeenCalledWith(expect.stringContaining('"gone"'), "warning");
    const second = await startRun([fabric]);
    expect(second.options.sections.fabric_skills).toBe(first.options.sections.fabric_skills);
    expect(second.notify).not.toHaveBeenCalled();
  });

  it("adds nothing and reads no commands when the list is empty", async () => {
    const { fabric, getCommands } = await loadFabric({ preload: [], skillFiles: { routing: writeSkill("routing", "ROUTING BODY.") } });
    const { options, rendered, errors } = await startRun([fabric]);
    expect(errors).toEqual([]);
    expect(options.sections.fabric_skills).toBeUndefined();
    expect(rendered).not.toContain("ROUTING BODY");
    expect(getCommands).not.toHaveBeenCalled();
  });

  it("reads the files again for a session with a new id", async () => {
    const file = writeSkill("routing", "ROUTING BODY: open the playbook first.");
    const { fabric } = await loadFabric({ preload: ["routing"], skillFiles: { routing: file } });
    const first = await startRun([fabric]);
    fs.writeFileSync(file, "EDITED BODY.\n");
    const same = await startRun([fabric]);
    expect(same.options.sections.fabric_skills).toBe(first.options.sections.fabric_skills);
    const next = await startRun([fabric], { getSessionId: () => "session-2" });
    expect(next.options.sections.fabric_skills).toContain("EDITED BODY.");
    expect(next.options.sections.fabric_skills).not.toContain("ROUTING BODY");
  });

  it("applies a list change at the next agent start", async () => {
    const routing = writeSkill("routing", "ROUTING BODY.");
    const review = writeSkill("review", "REVIEW BODY.");
    const { fabric } = await loadFabric({ preload: ["routing"], skillFiles: { routing, review } });
    const first = await startRun([fabric]);
    expect(first.options.sections.fabric_skills).not.toContain("REVIEW BODY.");
    vi.spyOn(FabricState.prototype, "config", "get").mockReturnValue(normalizeFabricConfig({ skills: { preload: ["routing", "review"] } }));
    const second = await startRun([fabric]);
    expect(second.options.sections.fabric_skills).toContain("ROUTING BODY.");
    expect(second.options.sections.fabric_skills).toContain("REVIEW BODY.");
  });

  it("reports a failure inside the handler and leaves the prompt alone", async () => {
    const file = writeSkill("routing", "ROUTING BODY.");
    const { fabric } = await loadFabric({ preload: ["routing"], skillFiles: { routing: file } });
    const { options, rendered, errors, notify } = await startRun([fabric], {});
    expect(errors).toEqual([]);
    expect(options.sections.fabric_skills).toBeUndefined();
    expect(rendered).not.toContain("ROUTING BODY");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("skills.preload loaded nothing"), "warning");
  });

  it("adds nothing for an event without prompt options, as the daemon bridge sends", async () => {
    const file = writeSkill("routing", "ROUTING BODY.");
    const { fabric } = await loadFabric({ preload: ["routing"], skillFiles: { routing: file } });
    const context = { hasUI: false, sessionManager: { getSessionId: () => "bridged" } };
    const results: unknown[] = [];
    for (const handler of fabric.handlers.get("before_agent_start") ?? []) {
      try {
        results.push(await handler({ type: "before_agent_start", prompt: "", systemPrompt: "base" }, context));
      } catch {
        // Other Fabric handlers need the prompt options.
      }
    }
    expect(JSON.stringify(results)).not.toContain("ROUTING BODY");
  });
});
