# M2-5 Real LLM A/B Symbol-Routing Worker Pilot Summary

- Generated: 2026-12-20T22:04:24.343Z
- Runs discovered: **24** (valid: **24**, excluded infra: **0**, paired tasks: **6**)
- Models: gpt-6.1-sol
- **Verdict**: `do_not_adopt` — Arm B did not save real API total tokens vs Arm A (-2% savings; multi-turn read_file follow-ups erased upfront savings).

## Aggregate Arm A (`file_baseline`) vs Arm B (`symbol_routed`)

| Metric | Arm A (file_baseline) | Arm B (symbol_routed) | Delta / Savings (B vs A) |
|---|---:|---:|---:|
| Initial context estTokens (total / mean) | 154002 / 12833.5 | 30542 / 2545.17 | 80.2% saved |
| Real API prompt tokens (total / mean) | 6496832 / 541402.67 | 6625104 / 552092 | -2% saved |
| Real API cached tokens (total / mean) | 2577582 / 429597 | 2779924 / 555984.8 | — |
| Real API completion tokens (total / mean) | 60879 / 5073.25 | 64508 / 5375.67 | -6% saved |
| **Real API total tokens (total / mean)** | **6557711 / 546475.92** | **6689612 / 557467.67** | **-2% saved** |
| `read_file` calls (mean) | 12.5 | 16.42 | 3.92 |
| `search_files` calls (mean) | 0.33 | 0.17 | -0.16 |
| Total tool calls (mean / median) | 29.33 / 30 | 36 / 40.5 | 6.67 |
| Files read in brief / outside brief (mean) | 2.42 / 9.83 | 8 / 8.17 | — |
| FLA hit rate / tool-index (mean) | 0.625 / 8.13 | 0.875 / 4.5 | 0.25 |
| Independent Oracle `task_success` | 12/12 (1) | 12/12 (1) | 0 |
| `product_false_pass` count | 0 | 0 | 0 |
| Scope violations (total) | 0 | 0 | — |
| Wall-clock latency ms (mean / median) | 154669.33 / 168681 | 170992.5 / 182973.5 | 10.6% |

## Per-Task Breakdown

| Task | Init estTok (A → B) | Real Total Tok (A → B) | Real Savings | `read_file` (A → B) | Success (A / B) | FalsePass (A / B) |
|---|---:|---:|---:|---:|---:|---:|
| T1 | 13343 → 625 | 239454.5 → 113883.5 | 52.4% | 5 → 5 | 2/2 / 2/2 | 0 / 0 |
| T2 | 13343 → 2807 | 423266.5 → 280930.5 | 33.6% | 12 → 14 | 2/2 / 2/2 | 0 / 0 |
| T3 | 13343 → 2934 | 664308 → 676630.5 | -1.9% | 16.5 → 24.5 | 2/2 / 2/2 | 0 / 0 |
| T4 | 9112 → 2270 | 591956.5 → 746735 | -26.1% | 14 → 15 | 2/2 / 2/2 | 0 / 0 |
| T5 | 13203 → 2895 | 797631.5 → 733572 | 8% | 14.5 → 19.5 | 2/2 / 2/2 | 0 / 0 |
| T6 | 14657 → 3740 | 562238.5 → 793054.5 | -41.1% | 13 → 20.5 | 2/2 / 2/2 | 0 / 0 |

## Verdict Criteria (Pre-Specified)
- `adopt_candidate`: >= 6 paired tasks, Arm B `task_success >= Arm A`, no `product_false_pass` regression, real API total token savings >= 15%, wall-clock regression <= 15%.
- `do_not_adopt`: Arm B `task_success` regresses > 10 pp, OR introduces any `product_false_pass` regression, OR real API total token savings <= 0% (follow-up `read_file` calls wipe out upfront savings).
- `keep_exploratory`: positive but < 15% net savings or small sample size (3–5 paired tasks).
- `insufficient_data`: fewer than 3 paired tasks.
