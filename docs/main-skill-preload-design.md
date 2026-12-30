# Main skill preload: design proposal

Status: built on branch `feat/main-skill-preload`, 2026-12-16, and waiting for a merge. File and line numbers are from commit `bb5db602`. A design interview settled the open questions at the end, and the decision log records each answer and each build choice.

## Problem

A root Pi session reads a skill only when the model chooses to read it. A child agent has a stronger option. `agents.spawn({ skills: { preload: ["name"] } })` puts the full skill text in the child's system prompt before its first turn. A root session has no equal setting in Fabric, and Pi 1.10.0 documents none in its `docs/skills.md` or `docs/settings.md`.

One user's logs show the cost. The sample is 97 human sessions from 2026-11-29 to 2026-12-14.

- 66 sessions never read the user's routing skill.
- Of the 31 sessions that read it, 23 also read at least one other skill, and 20 read a playbook.
- "A rule existed and the agent never read it" was the top cause of user corrections, with 42 of 144.

The chain from the routing skill to other skills mostly holds. The first step is the step that fails, so the first step is what this design makes certain.

## Agreement

| Part | Agreed |
|---|---|
| Scope | One setting names skills that a root session loads in full before its first turn. Child agents, actors, and managed hosts are out of scope. |
| Outcome | A root session that opts in starts every turn with the named skills in its system prompt and makes zero tool calls to get them. |
| Seams | One config key, one lazy module with one function, and one `before_agent_start` handler. |
| Proof | Tests at the module seam, one handler test, and one live session that answers from the skill text with zero read calls. A recount after two weeks of use decides whether the routing skill stays in the list. |
| Definition of failure | A session that opted in runs without the skill and reports nothing. A system prompt that changes between two turns of one session is also a failure. |

## Design

### Config

```json
{ "skills": { "preload": ["zen-mode"] } }
```

- The key lives in `fabric.json`. `resolveFabricConfig` reads the global file and then the project file at `.pi/fabric.json` (`src/config.ts:2070`).
- Fabric applies the project file only in a trusted project (`src/config.ts:2153`). A project `skills.preload` replaces the global list, as every list in `fabric.json` does. A project list repeats a global name to keep it. An empty list turns preload off for that project.
- The default is `{ "preload": [] }`, which is off. `docs/skills.md` says the parent agent behaves like regular Pi until the user opts in.
- Entries are skill names. A path is refused, as it is for the spawn option (`entryOf` in `src/agents/child-skills.ts`).
- The parser throws at config load for a value that is not an object, a `preload` that is not a list, an empty name, a name that holds a slash or backslash, an unknown key under `skills`, or more than 8 names. `foregroundConfigValue` sets the pattern: malformed entries are hard config errors (`src/core/foreground-tools.ts:24`).
- The words match the spawn option, so one name means one thing in both places.

### Interface

```ts
// src/core/main-skills-config.ts: eager and pure. It reads no files.
export const MAX_PRELOAD_SKILLS = 8;
export interface FabricMainSkillsConfig { preload: string[] }
export const mainSkillsConfigValue: (value: unknown) => FabricMainSkillsConfig;

// src/agents/main-skills.ts: lazy. The handler imports it at first use.
export interface MainSkillsHost {
  /** Differs for each session and after a reload, so those read the files again. */
  sessionKey: string;
  names: readonly string[];
  commands: () => ReadonlyArray<{ name: string; source: string; sourceInfo?: { path?: string } }>;
  env: Readonly<Record<string, string | undefined>>;
  managedHost: boolean;
  warn: (message: string) => void;
}
export const mainSkillsPreload: (host: MainSkillsHost) => string | undefined;
```

`mainSkillsPreload` follows these rules.

1. It never throws. Pi catches hook errors and keeps any in-place option changes (`src/extension.ts:1619`), so a thrown error would leave a half-built prompt.
2. It returns `undefined` when `names` is empty, when `managedHost` is true, or when `env` holds `PI_FABRIC_PARENT_RUN` or `PI_FABRIC_ACTOR_ID`.
3. It resolves names with `sessionSkills(host.commands())` and renders with `resolveChildSkills` and `inherit: false`. A root session and a child then get the same `<skill name location>` blocks from the same code.
4. The first call for a `sessionKey` and list reads the files and freezes the result. Every later call returns the same bytes. A config reload that changes the list renders the new list once.
5. For each name that does not resolve or cannot be read, the block gains one notice line, and `warn` runs once. The notice reads: `Skill "<name>" is listed in skills.preload and did not load: <reason>. Tell the user before you start work.`
6. When the session has zero skills, it returns `undefined` and `warn` runs once. A bare run with `--no-skills` then keeps a clean prompt.
7. When the frozen block is larger than 32,000 bytes, `warn` runs once with the size. The block still loads in full.

A skill hidden with `disable-model-invocation: true` resolves by name. Pi lists every loaded skill as a `skill:<name>` command and applies no hidden-skill filter there (`dist/core/agent-session.js:2916` and `dist/modes/rpc/rpc-mode.js:573` in Pi 1.10.0).

### Handler

The handler is new and sits after the guidance handler in `src/extension.ts`. This sketch shows the whole caller.

```ts
pi.on("before_agent_start", async (event) => {
  const names = (state.bootstrapped ? state.config : DEFAULT_FABRIC_CONFIG).skills.preload;
  if (names.length === 0) return;
  const { mainSkillsPreload } = await (mainSkills ??= import("./agents/main-skills.js"));
  const block = mainSkillsPreload({
    sessionKey, names, commands: () => pi.getCommands(), env: process.env,
    managedHost: Boolean(state.managedHostOptions), warn: notifyOnce,
  });
  if (!block) return;
  const options = event.systemPromptOptions;
  if (options.sections !== undefined && options.forceSystemPrompt === undefined) {
    options.sections.fabric_skills = block;
    return;
  }
  return { systemPrompt: `${event.systemPrompt}\n\n${block}` };
});
```

- A session with an empty list pays one property read and imports nothing.
- The handler is separate from the guidance handler on purpose. The guidance handler returns early when `fabric_exec` is inactive (`src/extension.ts:1503`), and preload must keep working in that case.
- The block gets its own prompt section, `fabric_skills`. Pi then patches only that section when the block changes after a reload.
- An older Pi has no sections, and another extension can force the whole prompt. In both cases the handler appends the block to the chained prompt, as the guidance handler does for its own text.
- The handler skips an event that has no prompt options. The shared daemon's extension bridge sends such events for the conversations it hosts, and those conversations get no preload.
- The handler catches any failure, warns, and leaves the prompt alone.

### Lifecycle

| Event | Behavior |
|---|---|
| First agent start | The module resolves the names, reads the files, and freezes the block. |
| Later turns | The handler writes the same bytes, so the provider prompt cache stays warm. |
| Compaction | Nothing changes. The block is in the system prompt and compaction rewrites messages. This row is inferred and has no test yet. |
| A skill file changes mid-session | The change is ignored until `/reload` or a new session. |
| New session or reload | `sessionKey` is an extension-instance token plus the session id. Pi builds a new instance on reload, and a new, resumed, or forked session has a new id. The next agent start then reads the files again. |
| The list changes mid-session | The new list applies at the next agent start, and Fabric reads the listed files again. |
| Startup cost | Fabric adds no work to `session_start`. The read happens at first use, as the startup rules in `AGENTS.md` require. |

### Who gets a preload

| Session | Preload | Reason |
|---|---|---|
| Root Pi session | Yes | This is the target. |
| Child agent | Skipped | `src/worker.ts:489` sets `PI_FABRIC_PARENT_RUN`. The spawn owns the child's skills (`#applyChildSkills`, `src/providers/agents-provider.ts:1974`). |
| Actor | Skipped | `PI_FABRIC_ACTOR_ID` is set. The actor's creator owns its prompt. |
| Managed embedded host | Skipped | The host supplies its own skills (`docs/skills.md`). |
| Older Pi, or a forced prompt | Yes | The block is appended to the prompt. |
| `claude` and `veda` runners | Skipped | They run children, and `src/agents/manager.ts:1242` refuses skills for them. |

The child path stays as it is. `resolveChildSkills` gains a second caller and keeps its code.

## Designs compared

Four read-only agents each designed the interface under one rule. The table follows the design-it-twice method.

| Design | Entries | Depth | Locality | Seam | Tradeoffs |
|---|---|---|---|---|---|
| Tiny | 1: `preloadSkills: string[]` | High | About 12 lines inside the guidance handler | None new | The key differs from the spawn words. Preload stops when `fabric_exec` is inactive. A child default has nowhere to go. |
| Growth | 4: config key, parser, `preloadBlock`, `SkillSource` | Medium | A renderer lifted out of `resolveChildSkills` | A file-read port with disk and memory adapters | Reserved keys keep later additions safe. The child path is refactored on day one. |
| Trivial caller | 3: config key, parser, `mainSkillsPreload` | High | Gating, freezing, and warnings sit in one module | The `commands` function | Two new modules. One line in the handler. |
| Ports | 5: config key, host kind, source, delivery, `preloadFor` | Low today | One rule table | Host kinds and a source port | Six host kinds serve two real adapters. |

The pick is the trivial-caller module with three changes.

- It takes the `skills.preload` config words from the growth design.
- It takes the separate handler and the separate prompt section from the ports design.
- It adds the notice line. All four designs named a quiet miss as the most likely failure.

The `SkillSource` port from the growth design is left out. Tests write real skill files to a temp folder, and one adapter does not justify a port.

## Rejected paths

| Path | Reason |
|---|---|
| A Jev observer that tells Main to read the skill | An observer runs after a turn and can only advise. It gets one delivery per user input, and something must start it in every session (`docs/jev.md`). |
| The `jev-fabric` package | It is a process runner with zero Pi hooks, so it never sees a session start. |
| A separate local extension | It would be a second owner of skill loading beside `src/agents/child-skills.ts`. |
| A written rule that tells the agent to read the skill | The agent can skip it. That is the failure in the logs. |
| Rewriting the first user message to `/skill:<name>` | It changes what the user typed, and compaction can drop the expanded text. |
| A first-turn message that carries the block | Compaction can summarize a message away. A prompt section stays. |
| Making more skills visible to the model | It helps the model find other skills. It makes no single skill certain. The two can be combined later. |

## Files that change

- `src/core/main-skills-config.ts` and `src/agents/main-skills.ts` are new.
- `src/config.ts` gains the type, the default, and the parse call beside `foreground` (type at line 637, default at line 871).
- `src/extension.ts` gains the handler.
- `scripts/build.mjs` and `scripts/assert-build-artifacts.mjs` list the new lazy entry, as they do for `child-skills` (lines 134 and 85).
- `docs/skills.md` and `docs/configuration.md` gain the user-facing rules.
- `tests/main-skills.test.ts` is new, and `tests/skill-prompt.test.ts` gains the handler cases.

## Tests and proof

Module tests cover these cases.

- An empty list returns `undefined` and reads nothing.
- A known skill returns a block equal to the child block for the same skill.
- A hidden skill resolves by name.
- A second call returns the same string after the file changes on disk.
- A new `sessionKey` reads the changed file.
- An unknown name yields the notice line and one `warn` call.
- A session with zero skills returns `undefined` and warns once.
- A block over 32,000 bytes warns once and loads in full.
- `PI_FABRIC_PARENT_RUN`, `PI_FABRIC_ACTOR_ID`, and a managed host each return `undefined`.

Config tests cover each parser error and a project list that replaces the global list. Handler tests cover the section path, the append path, and a session with `fabric_exec` inactive.

Run `bun run check:fast`, then `bun run build`.

The live proof uses a real headless root session with one skill in `skills.preload`. The prompt asks for a fact that only the skill body holds. The run passes when the answer is right and the event log shows zero read calls. A second run spawns a child from that session and passes when the child's prompt lacks the block.

The proof has two gates.

- **Before merge.** `bun run check:fast` passes, and the live proof passes.
- **After two weeks of use.** A recount with the same audit scripts decides whether the routing skill stays in the list. The baseline is 31 of 97 sessions with the routing skill in context and 2.08 "rule not read" corrections per 100 human turns, which is about 26 corrections in 1,249 turns. At 1.3 or lower, the skill stays. Between 1.3 and 2.08, the count runs two more weeks. A result above 2.08 is undecided.

The 1.3 figure is a rough estimate of the smallest drop that two weeks of this data can separate from chance.

## Risks

- **A quiet miss.** A typo or a removed skill leaves the session without its rules. The notice line and the warning make the miss visible to the model and to the user.
- **Prompt size.** The routing skill in the sample is 8,982 bytes, about 2,200 tokens at 4 bytes per token. Every request carries it. The provider cache covers it after the first request.
- **Stale text.** An edited skill reaches a running session only after `/reload`.
- **A dropped global skill.** A project list that leaves out a global name drops that skill in that project, and nothing warns.
- **Unverified facts.** One fact needs a check during the build: the compaction row in the lifecycle table. The project merge was read in source: `mergeObjects` merges nested objects and replaces a list (`src/config.ts:906`), so a project `skills.preload` replaces the global list unless the parser adds a rule.

## Open questions

Each question gives the recommended answer.

1. **Scope.** Does version 1 cover root sessions only? Recommended: yes. The parser refuses `skills.children` until a child default is designed.
2. **A missing skill.** Does the session continue? Recommended: yes, with the notice line in the prompt and one UI warning.
3. **`--no-skills`.** Does a session with zero skills stay quiet? Recommended: yes for the prompt, with one UI warning. Measured on Pi 1.10.0 through RPC `get_commands`: a bare session lists 202 skill commands, and the same session with `--no-skills` lists 0.
4. **Limits.** Is a cap of 8 names enough, with no byte cap? Recommended: yes for version 1.
5. **Freshness.** Is "frozen until `/reload`" acceptable? Recommended: yes. A warm prompt cache is worth more than a live edit.
6. **Project files.** Does a project list replace the global list? Recommended: replace. A merged list is harder to predict.
7. **Proof bar.** What result keeps the feature? Recommended: the live proof passes, and the two-week recount shows fewer "rule not read" corrections than the baseline.
8. **This document.** What happens to it after release? Recommended: move the rules into `docs/skills.md` and `docs/configuration.md` and delete this file, so each fact has one owner.

## Decision log

Each question closes as `decide`, `defer`, or `cut`.

| Question | Outcome | Answer |
|---|---|---|
| 1. Scope | decide | Main session only. A default preload for child agents is cut. A child gets skills when the spawn names them in `skills`, and Fabric adds none on its own (`src/providers/agents-provider.ts:1979`). |
| 2. A missing skill | decide | The session keeps working. The prompt carries the notice line, and the UI shows one warning. |
| 3. `--no-skills` | decide | A session with zero skills gets no prompt notice and one UI warning. The rule uses no flag detection. |
| 4. Limits | decide | At most 8 names, and each name is one skill. More than 8 is a config error at load. One UI warning fires when the loaded text passes 32,000 bytes, and the text still loads in full. Neither limit has a setting. The cap covers preloaded skills only. Every other skill stays readable on demand. |
| 5. Freshness | decide | The block is read once and frozen. An edited skill reaches a session after `/reload` or in a new session. |
| 6. Project files | decide | A trusted project's `skills.preload` replaces the global list. A project list repeats a global name to keep it. An empty list turns preload off for that project. |
| 7. Proof bar | decide | Two gates. Before merge, the tests pass and the live proof passes. After two weeks of use, a recount decides. At 1.3 or fewer "rule not read" corrections per 100 human turns, the skill stays in the list. Between 1.3 and 2.08, the count runs two more weeks. A result above 2.08 is undecided. |
| 8. This document | decide | The change that ships the feature deletes this file. The rules move to `docs/skills.md` and `docs/configuration.md`. The decision log and the rejected paths go in that pull request's description. |
| A recount above 2.08 | defer | The recount settles this case. |
| Build: session key | decide | The key is an extension-instance token plus the session id, so `session_start` gains no work. |
| Build: a list edit mid-session | decide | The new list applies at the next agent start. The lead agent chose this during the build, and the user has yet to confirm it. |
| Build: frozen blocks | decide | The module keeps at most 8 frozen blocks, keyed by session and list. |
| Build: events with no prompt options | decide | The handler skips them, so a conversation hosted by the shared daemon gets no preload. |
