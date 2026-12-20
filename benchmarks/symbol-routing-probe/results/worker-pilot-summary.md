# M2-5 Real LLM A/B Symbol-Routing Worker Pilot Summary

- Generated: 2026-12-20T22:19:18.030Z
- Runs discovered: **48** (valid: **48**, excluded infra: **0**, paired tasks: **6**)
- Models: deepseek-v4.1-flash-1214, gpt-6.1-sol
- **Verdict**: `do_not_adopt` — Arm B did not save real API total tokens vs Arm A (-2.3% savings; multi-turn read_file follow-ups erased upfront savings).

## Aggregate Arm A (`file_baseline`) vs Arm B (`symbol_routed`)

| Metric | Arm A (file_baseline) | Arm B (symbol_routed) | Delta / Savings (B vs A) |
|---|---:|---:|---:|
| Initial context estTokens (total / mean) | 308004 / 12833.5 | 61084 / 2545.17 | 80.2% saved |
| Real API prompt tokens (total / mean) | 28507354 / 1187806.42 | 29167810 / 1215325.42 | -2.3% saved |
| Real API cached tokens (total / mean) | 14488238 / 965882.53 | 18150164 / 1296440.29 | — |
| Real API completion tokens (total / mean) | 287164 / 11965.17 | 282272 / 11761.33 | 1.7% saved |
| **Real API total tokens (total / mean)** | **28794518 / 1199771.58** | **29450082 / 1227086.75** | **-2.3% saved** |
| `read_file` calls (mean) | 13.75 | 18.75 | 5 |
| `search_files` calls (mean) | 0.88 | 1.33 | 0.45 |
| Total tool calls (mean / median) | 38.25 / 36.5 | 45.08 / 43.5 | 6.83 |
| Files read in brief / outside brief (mean) | 1.54 / 11.46 | 8.08 / 9.79 | — |
| FLA hit rate / tool-index (mean) | 0.5625 / 7.94 | 0.8125 / 4 | 0.25 |
| Independent Oracle `task_success` | 22/24 (0.9167) | 22/24 (0.9167) | 0 |
| `product_false_pass` count | 2 | 2 | 0 |
| Scope violations (total) | 2 | 2 | — |
| Wall-clock latency ms (mean / median) | 183759.54 / 168843 | 192456.38 / 189922 | 4.7% |

## Per-Task Breakdown

| Task | Init estTok (A → B) | Real Total Tok (A → B) | Real Savings | `read_file` (A → B) | Success (A / B) | FalsePass (A / B) |
|---|---:|---:|---:|---:|---:|---:|
| T1 | 13343 → 625 | 584962.5 → 410312 | 29.9% | 6.5 → 7.25 | 4/4 / 4/4 | 0 / 0 |
| T2 | 13343 → 2807 | 754703.25 → 770284.5 | -2.1% | 12.25 → 16.5 | 4/4 / 4/4 | 0 / 0 |
| T3 | 13343 → 2934 | 1535361.75 → 1604036.5 | -4.5% | 17.75 → 26.5 | 2/4 / 2/4 | 2 / 2 |
| T4 | 9112 → 2270 | 750984.75 → 868484 | -15.6% | 10.75 → 12.75 | 4/4 / 4/4 | 0 / 0 |
| T5 | 13203 → 2895 | 1844482.75 → 1736851.5 | 5.8% | 17.5 → 21.5 | 4/4 / 4/4 | 0 / 0 |
| T6 | 14657 → 3740 | 1728134.5 → 1972552 | -14.1% | 17.75 → 28 | 4/4 / 4/4 | 0 / 0 |

## Verdict Criteria (Pre-Specified)
- `adopt_candidate`: >= 6 paired tasks, Arm B `task_success >= Arm A`, no `product_false_pass` regression, real API total token savings >= 15%, wall-clock regression <= 15%.
- `do_not_adopt`: Arm B `task_success` regresses > 10 pp, OR introduces any `product_false_pass` regression, OR real API total token savings <= 0% (follow-up `read_file` calls wipe out upfront savings).
- `keep_exploratory`: positive but < 15% net savings or small sample size (3–5 paired tasks).
- `insufficient_data`: fewer than 3 paired tasks.
