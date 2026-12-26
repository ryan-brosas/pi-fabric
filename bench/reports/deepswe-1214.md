# DeepSWE canary: fewer requests, one fewer solve than the previous build

[24 trial rows](deepswe-1214.csv) · [Eight tasks](../subsets/deepswe-canary-8.txt)

All three builds used Fabric. **C** is the fork control `b6b18c0a`, **P** the
previous candidate `9b031059` and **L** the latest tested build `1702332c`.
These are neither bare Pi nor an upstream baseline. Each task ran once per
build. The three runs were sequential, not randomized or interleaved.

L made fewer requests than P on seven tasks. It solved six, not seven. Tokens
fell 2.3% but agent time rose 11.6%. DynamoDB alone reversed the direction of
the time comparison. Do not infer a speedup, a quality regression or a causal
effect of the two error-formatting fixes from these runs.

## What passed

| Across eight tasks | C | P | L |
|---|---:|---:|---:|
| Full solves | 6 | 7 | 6 |
| Mean partial credit | 99.8469% | 99.8234% | 99.9234% |
| New tests passed (`f2p`, 524 total) | 518 | 520 | 522 |
| Existing tests passed (`p2p`, 5,358 total) | 5,358 | 5,357 | 5,357 |

All 24 trials had verifier rewards and no Pier exception. The same six tasks
passed on every build. The two remaining tasks explain why higher mean partial
credit did not produce more solves.

- **Dateutil:** 65 → 67 → 66 of 67 new tests. C missed the two reconstructable
  rule representation cases. L missed `testToStrTZIDFromTzicalZone` instead.
  All 2,035 existing tests passed each time.
- **Pest:** 100 → 100 → 103 of 104 new tests. L passed the three negated
  character-class cases missed by C and P. All missed
  `partial_single_non_qualifying_between_runs`. P and L also missed the
  existing `tests::sql_parse_attempts_error` (249/250 vs C's 250/250).

## Usage and time

Each cell shows **total / median per trial**, except where labeled. Fresh
input includes cache writes. Combined tokens are fresh input + cache reads +
output, not a bill. Provider pricing was unavailable. Peak is the largest
single request's input including cache, not cumulative usage.

| Metric | C | P | L |
|---|---:|---:|---:|
| Combined tokens | 28,203,467 / 3,392,730.5 | 25,272,731 / 2,165,788.5 | 24,686,279 / 1,796,515.5 |
| Fresh input | 1,137,464 / 132,434 | 918,651 / 99,345 | 912,894 / 98,307.5 |
| Cache reads | 26,704,896 / 3,140,992 | 24,011,008 / 1,986,816 | 23,432,704 / 1,663,232 |
| Output | 361,107 / 46,065.5 | 343,072 / 46,933 | 340,681 / 45,672 |
| Peak input (max / median) | 185,026 / 114,004 | 205,317 / 97,638.5 | 221,251 / 90,670.5 |
| Compaction events | 0 / 0 | 0 / 0 | 0 / 0 |
| Assistant requests | 346 / 45.5 | 325 / 36 | 294 / 33 |
| Fabric calls | 338 / 44.5 | 317 / 35 | 286 / 32 |
| Traced nested operations | 1,303 / 176.5 | 1,187 / 109 | 1,206 / 99.5 |
| Result characters | 1,893,738 / 211,165 | 1,684,901 / 177,912 | 1,763,241 / 168,448 |
| Unsuccessful Fabric calls | 36 / 5 | 43 / 5.5 | 14 / 1 |
| Whole read requests | 68 / 1 | 117 / 0 | 194 / 0.5 |
| Bounded read requests | 52 / 5 | 9 / 0 | 12 / 0 |
| Exact repeats | 1 / 0 | 2 / 0 | 5 / 0 |
| Other overlaps | 15 / 0.5 | 1 / 0 | 2 / 0 |
| Environment setup (s) | 956.0 / 135.4 | 82.3 / 10.3 | 83.4 / 10.5 |
| Agent setup (s) | 173.1 / 21.6 | 175.9 / 21.8 | 183.0 / 22.8 |
| Agent execution (s) | 4,358.9 / 567.0 | 4,169.2 / 419.8 | 4,651.6 / 405.6 |
| Verification (s) | 945.5 / 78.5 | 935.0 / 75.6 | 953.2 / 82.2 |

The 965 assistant messages included 24 final answers and 941 `fabric_exec`
calls. Each call ID matched one result before the next assistant message.
Of 3,696 nested operations, 935 pairs were leading compatibility discovery
and native load. The CSV lists selected operation counts, not all refs.
No lexical search or memory recall was observed. Zero compactions tell us
nothing about post-compaction quality. Six trials reached 128,000 input tokens.

`ReadRanges.observe` tracks requested line intervals by literal path and
clears a path on edit/write. It does not measure delivered content or shell
reads. `visible_result_chars` sums text parts once per result, not tokens.
No result exceeded 50,000 characters, but C/P/L had 5/2/5 results with explicit
output truncation markers. Failures have a separate 20,000-character cap.

`fabric_failures` counts error results or unsuccessful outer traces, including
user command failures. Nested operations with non-success outcomes numbered
45/42/21. In 10/0/6 successful outer calls at least one nested operation did
not succeed. The next request after an outer failure used at least one of the
failed nested refs 23/35/12 times. That is a recovery signal, not proof of a
retry: two shell commands can do unrelated work.

## Matched changes

Each pair is **L minus C / L minus P**. Negative means less, not necessarily
better. Seconds are rounded after subtraction.

| Task | Requests | Combined tokens | Fresh input | Agent seconds |
|---|---:|---:|---:|---:|
| Dateutil | +1 / −5 | −290,454 / −545,618 | −9,982 / −79,974 | +13 / −95 |
| Drizzle | −12 / −4 | −1,485,115 / +260,676 | −95,440 / +50,408 | −154 / +41 |
| DynamoDB | +24 / −6 | +5,410,409 / +1,883,322 | +40,916 / +16,449 | +875 / +757 |
| KaTeX | −23 / −10 | −2,187,971 / −1,545,731 | −7,572 / −8,694 | −9 / −90 |
| LangChain | −15 / −9 | −1,171,264 / −1,189,351 | −20,060 / −33,951 | +21 / −32 |
| Pest | −14 / −3 | −1,972,925 / −192,928 | −136,065 / −867 | −399 / −227 |
| SCC | −14 / +7 | −1,993,540 / +744,002 | −32,593 / +20,148 | −89 / +87 |
| Updo | +1 / −1 | +173,672 / −824 | +36,226 / +30,724 | +35 / +41 |

L used fewer tokens on six tasks vs C and five vs P. Against P, the median
paired change was −96,876 combined tokens but **+7,791 fresh input**. Agent
time split four faster and four slower, with a median paired change of +4.6 s.
Subtracting the two column medians would answer a different question.

| Excluding DynamoDB, seven tasks | C | P | L |
|---|---:|---:|---:|
| Full solves | 5 | 6 | 5 |
| Combined tokens | 21,482,016 | 15,024,193 | 12,554,419 |
| Fresh input | 950,068 | 706,788 | 684,582 |
| Requests | 295 | 244 | 219 |
| Agent seconds | 3,444.7 | 3,137.1 | 2,862.1 |

Without DynamoDB, L used 2,469,774 fewer tokens and 275 fewer agent seconds
than P. With it, L used 586,452 fewer tokens and **482 more seconds**.
Environment setup largely explains the historical job-time advantage of P
against C. The runs did not control host load, cache warmth, provider latency,
sampling or the exact prompts emitted by different builds.

## DynamoDB: where the requests went

T denotes the one-based assistant message in that trial. The first successful
source edit targeted `schemaProps.ts` at T15/T38/T21. Earlier shell commands
did not modify source. C T14 only created a branch. All three trials solved
the task. The editing request belongs to the second window.

| Window | C | P | L |
|---|---:|---:|---:|
| Pre-edit requests | 14 | 37 | 20 |
| Pre-edit visible characters | 423,531 | 440,263 | 477,111 |
| Pre-edit fresh input | 127,734 | 142,388 | 143,064 |
| Pre-edit cache reads | 723,968 | 2,392,320 | 1,395,456 |
| Pre-edit combined tokens | 865,583 | 2,555,855 | 1,554,922 |
| Requests from first edit | 37 | 44 | 55 |
| Fresh input from first edit | 59,662 | 69,475 | 85,248 |
| Cache reads from first edit | 5,766,144 | 7,589,632 | 10,439,168 |
| Combined tokens from first edit | 5,855,868 | 7,692,683 | 10,576,938 |
| Total combined tokens | 6,721,451 | 10,248,538 | 12,131,860 |

L used 17 fewer pre-edit requests than P but returned 36,848 more characters.
Input at the first edit was already 145,448 tokens vs P's 142,524. L then used
11 more requests, including 109 edit operations vs 66. Of L's 10.58M tokens
from the first edit, 10.44M were cache reads. More batching did not mean less
information or less work overall. This one task accounted for 49.1% of L's
combined usage.

### Decision ledger

These are manual, inclusive ranges by primary purpose, not labels from Pier.
Recovery includes diagnosis, status checks, repairs and narrower reruns after
incomplete results. Mixed turns count once. The final response is included.

| Phase | C | P | L |
|---|---|---|---|
| Explore / prepare | 1–14 | 1–37 | 1–20 |
| Implement | 15–17, 19–26 | 38–40, 43–58, 61, 64–68 | 21–36, 42, 45, 48–50, 52, 54 |
| Validate | 27, 32–35, 40–45, 49 | 62, 69, 76–79 | 37, 39, 44, 46–47, 51, 55, 59–61, 64, 69, 72 |
| Recover | 18, 28–31, 36–39, 46–48 | 41–42, 59–60, 63, 70–75 | 38, 40–41, 43, 53, 56–58, 62–63, 65–68, 70–71, 73 |
| Finalize | 50–51 | 80–81 | 74–75 |

- **Reading:** L T3 and T16 delivered the same 737-character `schemaProps.ts`
  body after trimming separators. T11 and T12 repeated a missing path. By
  contrast, T25 reread builders to transform them in the same program. Its
  result reported changes, not a second dump of the files. T2, T3 and T16 hit
  the output cap. Do not equate the five exact repeat requests with five
  redundant deliveries or five removable turns.
- **Dependent checks:** C T35, T37–39 changed a temporary test or code between
  runs, going from failure to pass. P T69 discovered a test naming restriction.
  T70–72 and T74 then exposed different schema, key and required-field errors.
  T75 removed the temporary test. Neither trajectory supports skipping all
  retries. The official verifier, not the temporary suite, determined reward.
- **Long validation:** L T39 handed off a still-running full suite. T40's
  sliced task list omitted the live ID already visible at T39. T41 inspected
  that ID and T43 stopped the job. T44 and T47 checked changes. T55, T57 and
  T64 reported shell exit 124 even though their wrappers succeeded. T59–60
  passed smaller groups. T61 found no tests and exposed the unit-test glob;
  T62–63 then narrowed the inventory. T72 handed off again, not a pass.
- **A bounded opportunity:** L T63 already listed every selector used at
  T65–68. Within each pair (65–66, 67–68), completed test-file sets were
  disjoint and each result reported exit 0. Replaying the recorded text with
  two newlines through `boundModelOutput` retained both results at 1,730 and
  1,927 characters. Keep the checks serial and conditional on the first
  result. T66 and T68 together used 430,568 tokens, 428,544 cached. Two
  decision boundaries are a possibility, not measured token savings. A new
  request would still pay for the evidence and failures could change the plan.

The 6/6/14 requests containing `vitest run` used 1,000,477 / 1,145,122 /
2,905,695 tokens. L's 14 included 2,887,936 cache reads. Those figures describe
whole requests, not CPU time or the cost of test output alone.

## Two recovery cases outside DynamoDB

- **Waiting on Pest.** C T25 and P T22 asked `tasks.wait` for 300 s without
  raising the enclosing 120 s deadline. Both programs timed out. C T26 and
  P T23 then fetched still-running jobs (149,681 combined tokens, 147,968
  cached). C T27 waited again and received exit 101. P stopped the task at
  T25. P DynamoDB T77 and T79 requested the same 300 s but finished within
  120 s. An offline `FabricExecutionService` probe with a 1 s outer deadline,
  3 s wait and exit 7 at 1.55 s timed out. Setting only the existing
  `executor.hostCallTimeouts["tasks.wait"]` floor to 3.5 s delivered exit 7.
  An explicit 1 s hard limit still won. This demonstrates a configuration
  option, not that either Pest command would pass or finish sooner.
- **Missing finder.** All three `pi.find` calls (C Dateutil T1, KaTeX T2,
  Pest T2) failed because Pi could not obtain `fd`. The next requests used
  shell alternatives. The runner installs ripgrep but does not guarantee
  `fd`. Neither P nor L called `pi.find`. This is a runner prerequisite,
  not evidence that Fabric improved search.

## What the two fixes can explain

L includes the upstream sync and other changes, not just `0de92df6` and
`1702332c`. Both fixes affect **failed** calls. L had zero unsuccessful outer
calls on DynamoDB, despite five failed nested reads and one failed shell
operation. Neither formatter directly shortened a result on that trajectory.

- Replaying `QuickJsRuntime`'s `dumpGuestError` deletion guard on complete,
  round-trippable serialized errors removed **31,816 characters across 21 C
  results** and **48,088 across 35 P results**. For example P DynamoDB T40
  had 6,363 removable characters. Twelve complete L shell errors kept exit
  status without the duplicate output. Pest T23 was truncated. The absent
  text cannot be counted as a measured saving on L.
- Comparing `formatFailureProgress` before and after `1702332c` matched the
  shortened suffix on 13 L failures. The old suffix would have used **1,674
  more characters** on those results. Exclude truncated Pest T23. For C/P,
  treating matching leading pairs as automatic gives conditional reductions
  of 3,663 / 4,716 characters on 33 / 41 complete suffixes. The trace alone
  does not establish bootstrap intent. The execution service supplies that
  flag at runtime. These are text differences, not downstream token savings.

## Reproduce from the original jobs

The original jobs are required for a source audit. The public CSV alone can
reproduce the tables of trial metrics, not the trajectory analysis. No raw
sessions, commands, prompts, patches, profiles or infrastructure locations
are included. The repository's default launcher uses another provider.
Do not rerun it to regenerate these numbers.

- DeepSWE `0b9fabbb`, Pier `b26211ed`, runner `2d83d58b` (run-specific checkout).
  Docker, Pi `1.11.0`, `zro/deepseek-v4.1-flash-1214`, low thinking, declared
  window 272,000. No custom compaction threshold. One attempt, concurrency one,
  zero retries. Settings matched after normalizing paths, IDs and retry-filter
  order. C and P ran December 25, 2026 UTC; L ran December 26.
- Package SHA-256 values below match all trial metadata. Package manifests and
  compiled files matched the retained build trees. These checks establish the
  tested artifacts, not a reproducible source-to-binary build or a pinned
  provider backend.

| Artifact | SHA-256 |
|---|---|
| C `b6b18c0a` | `baee4d5310d88a3ad7ac42f6bfee6968c01b55848ac3a23915e3ab44bf5e6b5e` |
| P `9b031059` | `6877476e16c135a8f2bfd726326d919e4b5feb1257c85a6ce1b7c74b3578a03f` |
| L `1702332c` | `c68108ca35d88229c00091f5bee61eb32b048b54f5a5ba4ecda63b87fb26a8b7` |
| Shared dependencies | `8d8be503690522d721c93d017645722d0efea502afc36fc950579ad240ce0abf` |

From `bench/`, set `JOBS` to the parent of the three original Pier jobs.
The following uses Python 3.10+'s standard library and the checked-in `analyze_pier`
module. It reads only the CSV header as a schema. It fails on missing trial
values instead of substituting zeros. An absent ref in a measured operation
histogram means zero calls.

```sh
set -eu
out=$(mktemp)
python3 - "$JOBS" > "$out" <<'PY'
import csv, sys
from pathlib import Path
from analyze_pier import load_job, pair_cells

root = Path(sys.argv[1])
keys = Path('reports/deepswe-1214.csv').read_text().splitlines()[0].split(',')
out = csv.DictWriter(sys.stdout, keys, lineterminator='\n')
out.writeheader()
builds = ['b6b18c0a', '9b031059', '1702332c']
jobs = []
for build in builds:
    path, = root.glob(f'*-pf-{build}-zro-1214-v1')
    rows = load_job(path)
    assert len(rows) == 8 and all(c['rep'] == 0 and not c['exception'] for c in rows)
    if jobs:
        pair_cells(jobs[0], rows)
    jobs.append(rows)
for group in zip(*jobs, strict=True):
    for build, cell in zip(builds, group, strict=True):
        refs = cell['nested_calls_by_ref']
        assert sum(refs.values()) == cell['nested_calls']
        row = {k: refs.get(k, 0) if '.' in k else cell[k] for k in keys if k != 'build'}
        assert None not in row.values()
        out.writerow(dict(row, build=build))
PY
cmp "$out" reports/deepswe-1214.csv
rm "$out"
```

For an independent check, read each trial's `agent/pi-session/*.jsonl` in
order. Require usage on every assistant message and match each tool ID and
name to its result before the next assistant message. Sum text parts and
count `details.trace.operations` once per result. Compare to
`collect_pi_session_metrics` in `pier_pi_agent.py` and the trial's
`result.json`. Check identical task checksums across builds, count `[f2p]`
and `[p2p]` statuses in `verifier/ctrf.json`, and compare `verifier/reward.json`
with `verifier_result.rewards`. No trial was missing those records. The 16
historical CSV rows and all 671 prior per-turn measurements matched.
