# M2-5 Real LLM A/B Symbol-Routing Worker Pilot Summary

- Generated: 2026-12-20T22:19:18.256Z
- Runs discovered: **24** (valid: **24**, excluded infra: **0**, paired tasks: **6**)
- Models: deepseek-v4.1-flash-1214
- **Verdict**: `do_not_adopt` — Arm B did not save real API total tokens vs Arm A (-2.4% savings; multi-turn read_file follow-ups erased upfront savings).

## Aggregate Arm A (`file_baseline`) vs Arm B (`symbol_routed`)

| Metric | Arm A (file_baseline) | Arm B (symbol_routed) | Delta / Savings (B vs A) |
|---|---:|---:|---:|
| Initial context estTokens (total / mean) | 154002 / 12833.5 | 30542 / 2545.17 | 80.2% saved |
| Real API prompt tokens (total / mean) | 22010522 / 1834210.17 | 22542706 / 1878558.83 | -2.4% saved |
| Real API cached tokens (total / mean) | 11910656 / 1323406.22 | 15370240 / 1707804.44 | — |
| Real API completion tokens (total / mean) | 226285 / 18857.08 | 217764 / 18147 | 3.8% saved |
| **Real API total tokens (total / mean)** | **22236807 / 1853067.25** | **22760470 / 1896705.83** | **-2.4% saved** |
| `read_file` calls (mean) | 15 | 21.08 | 6.08 |
| `search_files` calls (mean) | 1.42 | 2.5 | 1.08 |
| Total tool calls (mean / median) | 47.17 / 44 | 54.17 / 56.5 | 7 |
| Files read in brief / outside brief (mean) | 0.67 / 13.08 | 8.17 / 11.42 | — |
| FLA hit rate / tool-index (mean) | 0.5 / 7.75 | 0.75 / 3.5 | 0.25 |
| Independent Oracle `task_success` | 10/12 (0.8333) | 10/12 (0.8333) | 0 |
| `product_false_pass` count | 2 | 2 | 0 |
| Scope violations (total) | 2 | 2 | — |
| Wall-clock latency ms (mean / median) | 212849.75 / 169617 | 213920.25 / 211886.5 | 0.5% |

## Per-Task Breakdown

| Task | Init estTok (A → B) | Real Total Tok (A → B) | Real Savings | `read_file` (A → B) | Success (A / B) | FalsePass (A / B) |
|---|---:|---:|---:|---:|---:|---:|
| T1 | 13343 → 625 | 930470.5 → 706740.5 | 24% | 8 → 9.5 | 2/2 / 2/2 | 0 / 0 |
| T2 | 13343 → 2807 | 1086140 → 1259638.5 | -16% | 12.5 → 19 | 2/2 / 2/2 | 0 / 0 |
| T3 | 13343 → 2934 | 2406415.5 → 2531442.5 | -5.2% | 19 → 28.5 | 0/2 / 0/2 | 2 / 2 |
| T4 | 9112 → 2270 | 910013 → 990233 | -8.8% | 7.5 → 10.5 | 2/2 / 2/2 | 0 / 0 |
| T5 | 13203 → 2895 | 2891334 → 2740131 | 5.2% | 20.5 → 23.5 | 2/2 / 2/2 | 0 / 0 |
| T6 | 14657 → 3740 | 2894030.5 → 3152049.5 | -8.9% | 22.5 → 35.5 | 2/2 / 2/2 | 0 / 0 |

## Verdict Criteria (Pre-Specified)
- `adopt_candidate`: >= 6 paired tasks, Arm B `task_success >= Arm A`, no `product_false_pass` regression, real API total token savings >= 15%, wall-clock regression <= 15%.
- `do_not_adopt`: Arm B `task_success` regresses > 10 pp, OR introduces any `product_false_pass` regression, OR real API total token savings <= 0% (follow-up `read_file` calls wipe out upfront savings).
- `keep_exploratory`: positive but < 15% net savings or small sample size (3–5 paired tasks).
- `insufficient_data`: fewer than 3 paired tasks.
