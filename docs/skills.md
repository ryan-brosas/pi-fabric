# Pi Fabric skills

Pi Fabric uses a core-first, user-opt-in skill hierarchy.

## Invocation contract

- The model can invoke one execution reference: `fabric-exec`. Its physical path selects the configured TypeScript or Python implementation. It covers Pi core work through `fabric_exec`, `pi.*`, discovery, and stable provider proxies.
- The user invokes every advanced workflow. Each one declares `disable-model-invocation: true` and stays out of the model catalog. Agent policy forbids reading one autonomously or delegating from one user-only skill to another. The policy governs agent behavior. It is not a filesystem authorization boundary.
- `/skill:fabric-guide` is the user-only router. It names one exact advanced command and stops there. The router never invokes the recommendation.
- Each user-facing description summarizes its command. Only the selected execution reference spends always-on model context.
- Both `skillsets/typescript/` and `skillsets/python/` contain the same fifteen canonical skill names, each with its own reference files. Fabric contributes only the selected tree through Pi resource discovery. Changing the kernel reloads Pi resources; see [kernel-specific skills](kernels.md#kernel-specific-skills-and-guidance). Third-party skills remain under Pi's normal discovery rules.

The parent agent behaves like regular Pi until the user explicitly opts into orchestration, recursion, Schema, Jev programs, ambient actors, or swarm coordination.

## Main skill preload

The model reads a skill only when it chooses to. `skills.preload` in `fabric.json` removes that choice for the skills you name. A root session starts every turn with the full text of each named skill in its system prompt.

```json
{ "skills": { "preload": ["tdd"] } }
```

- The default is an empty list, which is off.
- List skill names only. Fabric refuses a path. A skill that declares `disable-model-invocation: true` loads by name like any other skill.
- The list holds at most 8 names, and a longer list fails config loading. Every other skill stays readable on demand.
- Every request carries the text. Fabric shows one warning when the text is larger than 32,000 bytes, and the text still loads in full.
- Fabric reads the skill files at the first agent start of a session and keeps those bytes for the whole session, so the provider prompt cache stays warm. An edited skill reaches a session after `/reload` or in a new session.
- A change to the list applies at the next agent start. Fabric then reads every listed file again.
- A trusted project's list in `.pi/fabric.json` replaces the global list. Repeat a global name to keep it. An empty project list turns preload off for that project.

Only a root Pi session gets `skills.preload`. Fabric skips child agents, managed embedded hosts, and daemon-hosted conversations, because each caller's or pack's `skills` selection owns child, actor, and job prompts explicitly.

A session keeps working when a listed root skill does not load. If no skill in the session has the listed name, or Fabric cannot read the skill file, the prompt carries one line that names the skill and tells the model to tell you before it starts work. Fabric also shows one warning, or logs it when the session has no UI. If the session has zero skills, for example under `--no-skills`, Fabric adds nothing to the prompt and shows one warning.

The preload works when `fabric_exec` is inactive. The text sits in its own `fabric_skills` prompt section. When an earlier extension forces the whole prompt, Fabric appends the text to that prompt.

## Factory and daemon skill packs

Factory jobs, `.pi/factory.json` schedules, persistent daemon actors, and `DaemonFactoryHealer` LLM repairs share one fail-closed skill selector contract powered by `skills.packs` and Pi-native skill discovery:

- **Discovery order (first match wins)**: `<effectiveCwd>/.pi/skills`, `<effectiveCwd>/.agents/skills`, `<agentDir>/skills`, `<homeDir>/.agents/skills`, then bridged extension `skillPaths`. Worktree jobs resolve `<effectiveCwd>` inside the job's checked-out worktree so branch-local edits override user defaults.
- **Role packs (`skills.packs`)**: define named role bundles in `fabric.json`, for example `"builder": ["tdd", "typescript-best-practices"]` (`inherit: false` by default). Select a pack via `"@builder"` or override with `{ "pack": "builder", "preload": ["extra-check"], "inherit": true }`.
- **Global factory defaults**: `agents.factory.defaultSkills` supplies a default skill selector for prompt jobs and actors that omit `skills`; `agents.factory.healerSkills` sets the skill pack or explicit list for self-healer LLM repair turns (`false` opts the healer out of `defaultSkills`).
- **Actor parity and prompt caching**: persistent daemon actors resolve `definition.skills` (falling back to `agents.factory.defaultSkills`) and `definition.model` (falling back to `agents.factory.defaultModel` with alias/fallback chains) while caching the resolved skill payload across unchanged actor turns so system prompt bytes stay cache-friendly.

See [main skill preload and role packs](configuration.md#main-skill-preload-and-role-packs) for config rules and [shared daemon CLI flags](shared-daemon.md#self-sustaining-247-factory-runtime--self-healing) for CLI overrides.

## Managed host skill loading

Managed embedded hosts supply their own skill resources. Fabric does not contribute its bundled coding workflows to these hosts. Set `managedHost.skillReader` to a dotted host callable such as `mcp.files.read` to use it in both the restored skill catalog and delegated-skill loading hints. If it is omitted, Fabric keeps the host's catalog but adds no reader instruction or delegated-loading hint; host guidance owns that workflow. Ordinary Pi sessions continue using `pi.read` inside `fabric_exec`. See [managed embedded hosts](providers.md#managed-embedded-hosts).

## Information hierarchy

1. Put required ordered actions and checkable completion criteria in `SKILL.md`.
2. Use a **hard pointer** for material that the run must load before execution.
3. Use a **branch pointer** when some runs need the material and others do not.
4. Use a **soft pointer** for optional depth that improves quality. Correctness does not require it.
5. Keep skill-owned references beside the skill that owns them. Package-level profiles may point to that single source of truth.

In a packaged `SKILL.md`, write every cross-document path with the `<skill-dir>` marker, for example `<skill-dir>/references/setup.md` or `<skill-dir>/../shared/references/setup.md`. Fabric replaces the marker inline with the directory that contains the loaded `SKILL.md`. Slash-invoked skills resolve through Pi's expanded `<skill location="...">` form. For a direct `SKILL.md` read, Fabric uses the actual read path. The marker is an explicit opt-in by the author. Fabric does not match skill names, enumerate directories, or alter ordinary document reads.

A mandatory pointer serves legibility and single-source maintenance. Per-run token savings are only a side effect. Keep always-required executable code whole even when a split would shorten the skill.

## Authoring rules

- Give each meaning one source of truth.
- Prefer stable leading words that Fabric already uses: **one program**, **bounded**, **verifier**, **decision point**, **evidence loop**, **CAS claim**, and **outside observer**.
- Add a checkable **Completion criterion** only when it matches runtime behavior and does not push the agent toward whole-flow retries.
- Classify each dependency as hard, branch-conditioned, or soft.
- Apply the no-op test sentence by sentence: cut any text that leaves model behavior unchanged.
- State the target behavior in positive terms. Reserve prohibitions for safety or invocation boundaries.
- Preserve both executable language variants and their contract tests. Python uses host actions and native loops/asyncio.gather, not TypeScript callback helpers. Expensive fan-out returns `success`, `partial`, or `failed`. A `partial` result on its own implies no automatic whole-flow retry.

## User-invoked workflows

- `/skill:fabric-guide`: choose a workflow.
- `/skill:fabric-workflow`: run finite fan-out or pipeline work with verification.
- `/skill:fabric-council`: get role diversity, on the session model or with one pinned model per seat.
- `/skill:fabric-fusion`: run multi-model deliberation (compare) or acting (read-only references + one actor).
- `/skill:fabric-rlm`: decompose context recursively.
- `/skill:fabric-schema`: gate mutation behind evidence.
- `/skill:fabric-jev`: compose shell-first foreground/background programs, optional explicit typed judgments, and event-driven Main-turn advisors; see [Jev](jev.md).
- `/skill:fabric-foreman`: supervise Main’s coding work with batched Jev judgments and deterministic policy, per turn or at settlement; see [Foreman](foreman.md).
- `/skill:fabric-advisor`: get persistent peer advice.
- `/skill:fabric-supervisor`: supervise a persistent goal.
- `/skill:fabric-spec`: supervise spec compliance persistently.
- `/skill:fabric-ambient`: route directly to an advisor or supervisor profile.
- `/skill:fabric-swarm`: coordinate durable actors.
- `/skill:fabric-graph`: run a step graph as plain program code, or as a resumable durable actor with mesh checkpoints, scheduled wakes, and decision nodes; see [saved programs](programs.md).
