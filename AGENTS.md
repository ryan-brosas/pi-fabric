# AGENTS.md

## Knowledge map

Pi Fabric gives Pi one programmable tool, `fabric_exec`, that composes core tools,
MCP servers, extension tools, agents, actors, mesh, and durable background work.
The Pi extension publishes the compiled `dist/` bundle, `src/` holds the source, and
`tests/` holds the vitest suites.

- Architecture and security: [docs/architecture.md](docs/architecture.md)
- Agents, actors, mesh, worktrees, and the coding pipeline: [docs/agents.md](docs/agents.md)
- Configuration: [docs/configuration.md](docs/configuration.md)
- Shared daemon and factory: [docs/shared-daemon.md](docs/shared-daemon.md)
- Model-facing API references: [skillsets/typescript/fabric-exec/references/agents.md](skillsets/typescript/fabric-exec/references/agents.md)

## Where code lives

- `src/core` - host-independent execution, tool exposure, approvals, and mesh helpers.
- `src/agents` - agent manager, coding pipeline, worktrees, and runners.
- `src/daemon` - shared sharded daemon, factory, and Pi extension bridge.
- `src/verified` and `proofs/` - gdp-wired kernels and their generated artifacts.
- `skillsets/` - model-facing TypeScript and Python references.
- `scripts/` - build, checks, and benchmarks. `docs/` is a flat tree of reference and design pages.

### Internal docs by area

Read the matching page before changing code in that area.

| Area | Read first |
| --- | --- |
| Architecture, security, session lifecycle | [architecture.md](docs/architecture.md) |
| Agents, actors, mesh, worktrees, coding pipeline | [agents.md](docs/agents.md) |
| Configuration loading and validation | [configuration.md](docs/configuration.md) |
| Shared daemon, shards, factory, CLI | [shared-daemon.md](docs/shared-daemon.md) |
| Durable Pi runner and residency | [durable-pi.md](docs/durable-pi.md), [residency-runtime.md](docs/residency-runtime.md) |
| Compaction, history, and memory | [compaction.md](docs/compaction.md), [history-paging.md](docs/history-paging.md) |
| Execution kernels and shell | [kernels.md](docs/kernels.md), [shell-composition.md](docs/shell-composition.md) |
| Verified policy kernels | [verified-kernels.md](docs/verified-kernels.md) |
| Decisions, Jev, and saved programs | [decisions.md](docs/decisions.md), [jev.md](docs/jev.md), [programs.md](docs/programs.md) |
| Providers, components, and capabilities | [providers.md](docs/providers.md), [components.md](docs/components.md) |
| State, mesh, and audit trace | [state-layer.md](docs/state-layer.md), [audit-trace.md](docs/audit-trace.md) |
| Tool exposure, commands, and skills | [interface.md](docs/interface.md), [skills.md](docs/skills.md) |

## Documentation

Most code changes need no internal documentation change. Agents can read the code.

- `docs/` holds architectural decisions and their reasons, constraints that span
  components, and traps that are hard to discover from the source. Before adding a
  paragraph, ask what a maintainer would get wrong without it.
- Do not document every field, constant, or timeout, narrate control flow, or append
  pull request summaries. Types, tests, and code already record the implementation.
- Put a local reason the code cannot show in a short nearby comment. Link the relevant
  source instead of copying it.
- When a documented decision changes, rewrite or remove the affected text instead of
  appending another account of the new behavior.
- Product help for users (install, configuration, commands) belongs in [README.md](README.md)
  and the reference pages it links. Contributor setup and debugging runbooks stay in `docs/`.

## Golden rule: build when done

Always finish a change with a fresh build before handing it back:

```sh
bun run build
```

Pi loads and publishes the compiled bundle in `dist/` — not `src/`. Tests run
against `src/`, so green tests alone are not enough: without a build the
change is invisible in the TUI and unpublished. Rebuild so the user can
verify immediately.

Local native builds use Cargo. Use cargo-portable for the six-target release build and ABI audits.

## Startup: budget the transitive graph, not just the entrypoint

A warm jiti filesystem cache avoids transpilation, **not V8 compilation** in a
new Pi process. A small entrypoint can still import megabytes through barrels,
shared chunks, schema builders, or supposedly cheap catalog metadata. Native
ESM may bypass jiti's virtual host modules and compile another dependency copy.
Do not assume that marking a package external makes startup free.

Keep registration and idle lifecycle hooks cheap. Load optional engines,
parsers, serializers, and UI catalogs at actual first use, not in
`session_start`, `resources_discover`, an immediately invoked async function,
or a zero-delay "background" import. Use `import type` for type-only edges.
For genuinely synchronous render APIs, memoized first-use `createRequire`
loads of optional **third-party** dependencies preserve behavior. Do not use
this escape hatch for Pi host APIs: lazy UI must use the supplied host interfaces.
Keep package-local dynamic entry paths stable across installed generations.

Never import `@earendil-works/pi-coding-agent` by name at runtime outside the
durable worker. Pi's loader tries a native import first and maps host packages
only when that fails, and managed installs omit host peers: a bare import in a
natively loaded lazy module has nothing on disk to resolve (#241). Use
`import type`, `loadHostSdk()` from `src/core/host-sdk.ts`, or `PiCodingAgent`
from `src/core/host-sdk-runtime.ts` where a lazy module needs SDK values
synchronously. The artifact check enforces this, and
`tests/managed-install-host-sdk.test.ts` runs the real CLI against an install
without host peers.

When touching startup, run `bun run build` (the artifact check guards the whole
static closure and optional dependencies), `bun run assert:lazy-graph`, and
cold-import/idle plus first-use tests. Review shared chunks too: code splitting
can pull a lazy module back into the eager graph. Do not raise a graph budget
just to make a regression pass.

Measure in fresh processes, with the host preloaded and warm transpile caches:

```sh
bun run benchmark:startup . ../pi-fovea ../pi-contour
```

This reports import and registration separately; it is not a full-session boot
measurement. Same-process repeated imports measure the module cache, not boot.
Compare before/after on the same machine. The probe interleaves extension order
and reports CPU time as well as wall time; inspect sample spread on a busy host.
Keep CI assertions structural rather than enforcing flaky millisecond thresholds.

## Checks are incremental, never a full sweep

Never run the whole test suite. Verify the files a change touches:

```sh
bun run check:fast                           # typecheck + affected tests
bun run test:changed                         # dirty src/tests files vs HEAD
bun run test:affected                        # CI mode: $PI_TEST_BASE vs HEAD
bun run test:smoke                           # curated cross-platform floor
bun run test:related -- src/ui/settings.ts   # tests importing given files
bunx vitest run tests/agent-manager.test.ts  # one suite, by path
bun run typecheck                            # whole-program types, seconds
```

`scripts/test-affected.mjs` backs the first three. It feeds changed `src/` and
non-test `tests/` files to `vitest related`, runs changed `tests/**/*.test.ts`
directly, and drops deleted paths. That selection avoids the vitest
`--changed` pitfall where a dirty `package.json` forces the entire suite to
run. An unreadable git state fails loudly. Nothing falls back to the full
suite, and there is no `bun run check` or `bun run test` script: those
aggregates are gone on purpose.

CI selects by range: the workflow passes the pull-request base or the replaced
push tip as `PI_TEST_BASE` and compares it to `HEAD` as a three-dot diff. A
docs-only push selects nothing. The curated `test:smoke` floor then runs on
both Ubuntu and Windows, which is what keeps a platform-specific break from
riding in on a change the selection did not cover.

`bun run lint:dead` (knip dead-code audit) and `bun run assert:lazy-graph`
(host-free lazy UI graph) are on-demand audits. Run them deliberately when a
change is about dead exports or the lazy startup graph, never as a routine
gate.

Extra checkouts: put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

Publishing runs `prepack`, which is `proof:check && typecheck && build` followed by
`scripts/bundle-pi-packages.mjs`, never the suite. That script turns each
`bundledDependencies` symlink (Bun's isolated linker) into a real copy so `bun pm
pack` does not silently drop it, and prunes Pi host packages from it. `proof:check` runs the pinned
`gdp-wired` devDependency in bounded isolated workers; normal builds verify the
checked-in artifact hashes without loading the prover. After a version bump the artifact is verified through
`dist-tags` and `time["<version>"]` in the packument.

## Verified policy kernels

The kernels are gdp-wired rules and functions in `proofs/*.ts` (registered in
`proofs/index.ts`, including policy, compaction, resources, lifecycle, storage,
provider, authority, mesh grants, speculation, budget admission, context,
execution, and daemon). Each law restates its requirement apart from
the rule body, and specification changes require independent review; never
weaken a law, or delete a broken variant, to make an implementation pass. When
a law is refused, read the verdict first: add a missing helper law beside it, or
fix the rule.

`bun run proof:generate` proves every law (`proven && checked && !assumes`)
from every state the laws allow, requires every broken variant to be refused
with a counterexample (`stuck: 'sat'`), cross-checks the builders against the
interpreter, and compiles the shipped machines into `src/verified/generated/`
with a SHA-256 receipt. Independent kernels and mutation batches run in at most
four isolated workers; every kernel keeps its full invariant context. Use
`bun run proof:check --jobs 1` for a serial diagnostic run. No verdict cache skips
proofs. Do not hand-edit `src/verified/generated/`. After changing a proof module, a bridge in `src/verified/`, or the gdp-wired
pin, run `bun run proof:generate`, `bun run proof:check`, and
`bunx vitest run tests/verified-*.test.ts` (every `tests/verified-*.test.ts`
file is enforced in CI by `tests/ci-workflows.test.ts`) plus relevant
integration tests. The prover
is a devDependency: never import `gdp-wired` from `src/`. See
`docs/verified-kernels.md` for the acceptance ledger and explicit host/adapter
assumptions. Always finish with `bun run build`.

## Package manager

This repo is bun-managed (`bun.lock`; scripts invoke `bun run` internally).
Do not use pnpm/npm — pnpm's pre-run dependency check fails against the bun
lockfile.

## Commits

Use conventional commits (<= 100 char header): `feat(scope): ...`,
`fix(scope): ...`, `chore(release): <version>` for version bumps. Verify a
branch range with `PI_TEST_BASE=origin/main bun run lint:commits`.
