# bench — DeepSWE-style verification loop

Local, paired before/after benchmark for measuring Fabric's token-efficiency
regressions against plain Pi, built to mirror the methodology and metrics of
github.com/Whamp/pi-fabric-deepswe-trajectories (issue: "DeepSWE Performance
Trajectories with GPT-5.6-sol:low").

In-place Prewalk canary/SWE evidence lives in [`prewalk/`](prewalk/README.md).
It is the same kind of opt-in harness: not Vitest CI, not `src/` unit tests.

## What it measures

Per (task, config, rep) cell:

- `reward_binary`, `reward_partial` — from the task's `verify.sh`, whose
  checks are derived mechanically from the task's stated acceptance criteria
- `combined_total_tokens`, input/cached/output breakdown, `combined_cost_usd`
  (GPT-5.6 Sol rates: $5/M fresh input, $0.50/M cached input, $30/M output)
- `agent_wall_s`, `turns`, `tool_calls`, `patch_bytes`
- Read-pathology statistics: total reads, whole-file (unbounded) read share,
  tool results over 50 KB. Fabric cells parse `details.trace.operations`, the
  same extraction that reproduces the trajectories repo's published numbers
  (1505 reads / 78.5% whole-file / 79 results over 50 KB).

## Layout

    tasks/<slug>/task.json   repo URL, base ref (extracted from archived sessions), timeouts
    tasks/<slug>/prompt.txt  verbatim DeepSWE user prompt from the archived cell
    tasks/<slug>/verify.sh   acceptance probes -> reward_binary/reward_partial
    run-cell.sh              one cell: checkout at base ref -> agent -> verifier
    run-matrix.sh            isolated agent dir, vendoring, task x config x rep loop, analysis
    analyze.py               paired summary (solves, McNemar, token deltas, read pathology)

Configs:

- `baseline` — clean stock pi: `--no-skills --no-extensions`, isolated
  `PI_CODING_AGENT_DIR` with only the `openai-codex` OAuth entry
- `fabric-local` — this repo (`-e <repo root>`), what ships right now
- `fabric-<version>` — vendored published package (e.g. `pi-fabric@0.25.6`,
  the version benchmarked in the trajectories repo)

## Run

    ./run-matrix.sh --tasks scc-bounded-memory-spilling \
      --configs baseline,fabric-0.25.6,fabric-local --reps 3 \
      --vendor pi-fabric@0.25.6 --run-id myrun

Results land in `results/<run-id>/<config>/<task>/rep<N>/` in the same layout
as the trajectories repo; `analysis-summary.json` is written next to them.

## Official DeepSWE tasks through Pier

`run-deepswe-pier.sh` runs the same paired Pi configurations in the official
Harbor task images and separate verifier environment. Keep sibling checkouts of
`datacurve-ai/deep-swe` and `datacurve-ai/pier`, Docker running, and the
`openai-codex` OAuth entry available in `~/.pi/agent/auth.json`.

    PIER_ENVIRONMENT=modal ./run-deepswe-pier.sh bandit-interprocedural-taint-checks baseline
    PIER_ENVIRONMENT=modal ./run-deepswe-pier.sh bandit-interprocedural-taint-checks fabric-local

The matrix runner pins either the original reporter subset or a smaller adversarial cross-language canary, expands independent attempts through Pier, and gives both configurations deterministic resumable job names. Previewing is free; matrices over 24 paid cells require an explicit confirmation.

    PIER_DRY_RUN=1 ./run-deepswe-matrix.sh subsets/deepswe-canary-8.txt both
    PIER_ENVIRONMENT=modal PIER_CONFIRM_FULL_MATRIX=1 ./run-deepswe-matrix.sh subsets/deepswe-canary-8.txt both
    PIER_ENVIRONMENT=modal PIER_CONFIRM_FULL_MATRIX=1 ./run-deepswe-matrix.sh subsets/deepswe-36-v2.txt both

The defaults are three attempts and one concurrent trial. Override them with `PIER_N_ATTEMPTS`, `PIER_N_CONCURRENT`, and a stable `PIER_MATRIX_ID`; rerunning the same ID resumes Pier jobs with matching configs. The canary is 48 cells and the full reporter matrix is 216 cells, so use the canary before commissioning the full rerun.

Compare completed matched jobs and write replayable cell-level JSON with:

    python3 analyze_pier.py results/pier/<baseline-job> results/pier/<fabric-job> --output results/pier/<matrix-id>-comparison.json

The adapter installs Pi inside the task container, uploads only the isolated
OAuth/settings directory, and packs the current Fabric checkout for local runs.
Pier results land under `results/pier/`. In addition to verifier reward, the
trial metadata records fresh/cached/combined and peak context tokens, outer and nested
call mix, failures, same-file edit fragmentation, compactions, bounded versus
whole-file reads, model-visible result volume, and results over 50 KB. Pass additional `pier run` flags after the config, such as timeout multipliers or dataset sampling flags. For the launcher's standard repetition and concurrency controls, use `PIER_N_ATTEMPTS` and `PIER_N_CONCURRENT`. Modal is recommended on ARM hosts because the official images are amd64. Set `PI_FABRIC_PACKAGE` to reuse one already-certified tarball across tasks. Run OAuth-backed cells serially.

### Compaction experiments

Use two `fabric-local` jobs with the **same** `PI_FABRIC_PACKAGE` and different
matrix IDs. Omit the extra argument for the control. Preview the other job with:

```sh
PIER_DRY_RUN=1 PIER_N_ATTEMPTS=1 PIER_MATRIX_ID=compact-128k \
  ./run-deepswe-matrix.sh subsets/deepswe-canary-8.txt fabric-local \
  --agent-kwarg fabric_compact_at=128000
```

The dry run prints the command. The adapter validates the threshold when Pier
constructs the agent. It writes the model's [Fabric token threshold](../docs/compaction.md)
and Pi's matching `reserveTokens` override only inside the trial. Pi checks
before a model request. Fabric also checks when the agent settles. The threshold
is a trigger, not a hard limit or a way to enlarge a model's window.

The pinned model has a 272,000-token window. The adapter leaves at least 16,384
tokens free. `fabric_compact_at=300000` therefore requires a model profile
with `contextWindow` of at least 316,384 in the isolated `models.json`. The
stock launcher does not select such a model. Unknown windows fail closed.

Inspect `compactions` and `compaction_events` in the comparison JSON. Each event
holds `tokens_before` and `next_input_tokens`. The latter measures the first
successful response after compaction, skipping failed or aborted attempts.
A null value means no input was measured. Do not count it as context saved.
Older jobs can have counts without event details. See the [paired canary](reports/deepswe-1214.md)
for the unmodified baseline and the task most likely to exercise this setting.

Notes:

- Model is pinned to `openai-codex/gpt-5.6-sol` at thinking `low`, matching
  the trajectories benchmark.
- Run cells serially: the codex OAuth token is shared and refresh writes race.
- `results/`, `.cache/`, `.runtime/` (if any) and `vendor/` are git-ignored.
