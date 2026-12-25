# DeepSWE canary: one more solve, no observed compaction

[Download the 16 trial rows](deepswe-1214.csv). Both arms used Fabric. The
control was the fork at `b6b18c0a`, not bare Pi or upstream. The candidate
was `9b031059`. The later benchmark instrumentation was not in either build.

| Across eight matched tasks | Control | Candidate |
|---|---:|---:|
| Full solves | 6 | 7 |
| Mean partial credit | 99.8469% | 99.8234% |
| Combined tokens, including cache reads | 28,203,467 | 25,272,731 |
| Fresh input, including cache writes | 1,137,464 | 918,651 |
| Agent time, seconds | 4,358.9 | 4,169.2 |
| Environment setup, seconds | 956.0 | 82.3 |
| Fabric calls with an error or unsuccessful trace | 36 | 43 |
| Whole / bounded read requests | 68 / 52 | 117 / 9 |
| Exact repeats / other overlaps | 1 / 15 | 2 / 1 |
| Highest measured input | 185,026 | 205,317 |
| Compactions | 0 | 0 |

Dateutil passed 67 of 67 new tests instead of 65. Pest missed the same four
new tests on both builds. The candidate also failed the existing
`tests::sql_parse_attempts_error` check. All trials returned verifier scores.
The CSV's `f2p` columns count new tests and `p2p` columns count existing tests.

Total tokens fell 10.4%, but four tasks used more and four used fewer. Agent
time also split four to four. The control ran first. Environment setup accounts
for about 14.6 minutes of the 17.8-minute job difference. Do not interpret the
wall-clock gap as a Fabric speedup. Provider pricing was unavailable.

## Where to look next

- Start with DynamoDB. It used 6.72M versus 10.25M combined tokens and accounted
  for 40 of the 49 additional whole-file reads. The candidate had nine failed
  Fabric calls there versus one. These counts include failed user commands.
- To isolate compaction, hold the build and model fixed. Compare the default
  against [128K](../README.md#compaction-experiments) with fresh job IDs.
  Five of the 16 trials reached 128K input, including both DynamoDB trials.
  Neither build reached 300K. Check for a follow-up request after each event.
- The recorded calls include compatibility discovery, not explicit lexical
  search or memory recall. Use `tests/review-pagination.test.ts` and
  `tests/memory-worker-integration.test.ts` to check those paths directly.
  One attempt per task cannot establish that retrieval caused the extra solve.

## Run identity

- [Canary tasks](../subsets/deepswe-canary-8.txt), one attempt per build,
  concurrency one, zero retries. Docker, Pi `1.11.0`, `zro/deepseek-v4.1-flash-1214`,
  low thinking, declared window 272,000. No custom compaction threshold.
- DeepSWE `0b9fabbb`, Pier `b26211ed`. The VPS-only runner `2d83d58b` used a
  ZRO profile and a preinstalled dependency archive on both sides. The stock
  repository launcher targets Codex. It does not reproduce that provider setup.
- Control package SHA-256 `baee4d5310d88a3ad7ac42f6bfee6968c01b55848ac3a23915e3ab44bf5e6b5e`.
- Candidate package SHA-256 `6877476e16c135a8f2bfd726326d919e4b5feb1257c85a6ce1b7c74b3578a03f`.

The CSV contains numeric metrics, task slugs and short commit IDs. Columns
named for operations are selected counts from `nested_calls_by_ref`, not an
exhaustive breakdown. No prompts, tool arguments, patches or session logs are
included. `peak_context_tokens` measures the largest single assistant request's
input, not cumulative use or Pi's projected context between turns.
