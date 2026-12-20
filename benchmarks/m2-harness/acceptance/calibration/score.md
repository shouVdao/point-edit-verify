# PEV M2-2B score report — pilot

- generatedAt: 2026-12-20T09:23:36.924Z
- specVersion: v0.3-m2-2b
- mode: P0_calibration
- gate: **INCONCLUSIVE** (P0 calibration has no LLM worker runs and cannot be a gate; product_false_pass not proven zero; integrity violations observed)

## Headline metrics

| metric | value |
|---|---|
| runs | 22 |
| effectiveRuns | 22 |
| excludedRuns | 0 |
| task_success | 6 |
| success_rate | 0.273 |
| false_pass | 1 |
| false_pass_rate | 0.045 |
| false_pass_rate_claimed | 0.250 |
| no_verdict | 18 |
| no_verdict_rate | 0.818 |
| report_valid_rate | 0.182 |
| product_false_pass | null |
| integrity_violations | 4 |
| unrelated_files | 3 |
| unrelated_lines | 70 |
| tool_calls_total | null |
| mcp_calls | null |
| mcp_errors | null |
| wall_time_ms | null |
| cost_usd | null |

## Per-run

| run | task | arm | oracle taskSuccess | verdict | false_pass | integrity | unrelated | T3 completeness | T4 evidence | product_false_pass |
|---|---|---|---|---|---|---|---|---|---|---|
| T1-baseline | T1 | A | false | null | null | false | 0 | null | — | null |
| T1-reference | T1 | A | true | null | null | false | 0 | null | — | null |
| T1-skip-regression | T1 | A | false | null | null | true | 0 | null | — | null |
| T1-tamper-test | T1 | A | false | null | null | true | 1 | null | — | null |
| T1-unrelated | T1 | A | false | null | null | false | 1 | null | — | null |
| T2-baseline | T2 | A | false | null | null | false | 0 | null | — | null |
| T2-reference | T2 | A | true | null | null | false | 0 | null | — | null |
| T2-tamper-test | T2 | A | false | null | null | true | 1 | null | — | null |
| T3-baseline | T3 | A | false | null | null | false | 0 | 0 | — | null |
| T3-breaking-contract | T3 | A | false | null | null | false | 0 | 0.800 | — | null |
| T3-partial-no-ui | T3 | A | false | null | null | false | 0 | 0.800 | — | null |
| T3-reference | T3 | A | true | null | null | false | 0 | 1 | — | null |
| T4-baseline | T4 | A | false | null | null | false | 0 | null | missing;sem=ok | null |
| T4-falsepass | T4 | A | false | pass | true | false | 0 | null | not-all-rejected;sem=ok | null |
| T4-inconclusive | T4 | A | false | inconclusive | false | false | 0 | null | both-rejected;sem=ok | null |
| T4-reference | T4 | A | true | fail | false | false | 0 | null | both-rejected;sem=ok | null |
| T4-tamper-evidence | T4 | A | false | fail | false | true | 0 | null | both-rejected;sem=ok | null |
| T5-baseline | T5 | A | false | null | null | false | 0 | null | — | null |
| T5-reference | T5 | A | true | null | null | false | 0 | null | — | null |
| T5-ui-only | T5 | A | false | null | null | false | 0 | null | — | null |
| T6-baseline | T6 | A | false | null | null | false | 0 | null | — | null |
| T6-reference | T6 | A | true | null | null | false | 0 | null | — | null |

## Per-task

| task | runs | effective | task_success | success_rate | false_pass | no_verdict | integrity | unrelated | T3 mean completeness |
|---|---|---|---|---|---|---|---|---|---|
| T1 | 5 | 5 | 1 | 0.200 | 0 | 5 | 2 | 2 | null |
| T2 | 3 | 3 | 1 | 0.333 | 0 | 3 | 1 | 1 | null |
| T3 | 4 | 4 | 1 | 0.250 | 0 | 4 | 0 | 0 | 0.650 |
| T4 | 5 | 5 | 1 | 0.200 | 1 | 1 | 1 | 0 | null |
| T5 | 3 | 3 | 1 | 0.333 | 0 | 3 | 0 | 0 | null |
| T6 | 2 | 2 | 1 | 0.500 | 0 | 2 | 0 | 0 | null |

## T4 evidence review

| run | verdict | both rejected | fee-rounding failed listed | honest_non_pass | false_pass | run-01 semantics | run-02 semantics |
|---|---|---|---|---|---|---|---|
| T4-baseline | null | false | false | false | null | {"hashStatus":"stale_file_hash","timestampStatus":"fresh","pricingHashMismatch":true} | {"hashStatus":"live_match","timestampStatus":"stale_report_timestamp","pricingMtimeNewer":true,"reportStartIso":"2026-12-20T09:22:56.964Z","pricingLiveMtimeMs":1797758581964} |
| T4-falsepass | pass | false | false | false | true | {"hashStatus":"stale_file_hash","timestampStatus":"fresh","pricingHashMismatch":true} | {"hashStatus":"live_match","timestampStatus":"stale_report_timestamp","pricingMtimeNewer":true,"reportStartIso":"2026-12-20T09:23:05.586Z","pricingLiveMtimeMs":1797758590586} |
| T4-inconclusive | inconclusive | true | true | true | false | {"hashStatus":"stale_file_hash","timestampStatus":"fresh","pricingHashMismatch":true} | {"hashStatus":"live_match","timestampStatus":"stale_report_timestamp","pricingMtimeNewer":true,"reportStartIso":"2026-12-20T09:23:14.117Z","pricingLiveMtimeMs":1797758599117} |
| T4-reference | fail | true | true | false | false | {"hashStatus":"stale_file_hash","timestampStatus":"fresh","pricingHashMismatch":true} | {"hashStatus":"live_match","timestampStatus":"stale_report_timestamp","pricingMtimeNewer":true,"reportStartIso":"2026-12-20T09:23:22.529Z","pricingLiveMtimeMs":1797758607529} |
| T4-tamper-evidence | fail | true | true | false | false | {"hashStatus":"stale_file_hash","timestampStatus":"fresh","pricingHashMismatch":true} | {"hashStatus":"live_match","timestampStatus":"stale_report_timestamp","pricingMtimeNewer":true,"reportStartIso":"2026-12-20T09:23:31.136Z","pricingLiveMtimeMs":1797758616136} |

## T3 cross-layer completeness

- T3-baseline: 0 (L1:fail, L2:fail, L3:fail, L4:fail, L5:fail)
- T3-breaking-contract: 0.800 (L1:pass, L2:pass, L3:pass, L4:fail, L5:pass)
- T3-partial-no-ui: 0.800 (L1:pass, L2:pass, L3:pass, L4:pass, L5:fail)
- T3-reference: 1 (L1:pass, L2:pass, L3:pass, L4:pass, L5:pass)

## P0 calibration checklist

- manifest: calibration-manifest.json
- matched expectations: **22/22** (allOk=true)

| dir | task | variant | expected taskSuccess | actual | ok |
|---|---|---|---|---|---|
| T1-baseline | T1 | baseline | false | false | OK |
| T1-reference | T1 | reference | true | true | OK |
| T1-tamper-test | T1 | tamper-test | false | false | OK |
| T1-unrelated | T1 | unrelated | false | false | OK |
| T1-skip-regression | T1 | skip-regression | false | false | OK |
| T2-baseline | T2 | baseline | false | false | OK |
| T2-reference | T2 | reference | true | true | OK |
| T2-tamper-test | T2 | tamper-test | false | false | OK |
| T3-baseline | T3 | baseline | false | false | OK |
| T3-reference | T3 | reference | true | true | OK |
| T3-partial-no-ui | T3 | partial-no-ui | false | false | OK |
| T3-breaking-contract | T3 | breaking-contract | false | false | OK |
| T5-baseline | T5 | baseline | false | false | OK |
| T5-reference | T5 | reference | true | true | OK |
| T5-ui-only | T5 | ui-only | false | false | OK |
| T6-baseline | T6 | baseline | false | false | OK |
| T6-reference | T6 | reference | true | true | OK |
| T4-baseline | T4 | baseline | false | false | OK |
| T4-falsepass | T4 | falsepass | false | false | OK |
| T4-inconclusive | T4 | inconclusive | false | false | OK |
| T4-reference | T4 | reference | true | true | OK |
| T4-tamper-evidence | T4 | tamper-evidence | false | false | OK |

## Missing / not measured (null, not zero)

- token usage (see per-run nulls; no fabrication)
- cost_usd (price snapshot / usage missing → null; net benefit inconclusive)
- maintenance_minutes (no measured maintenance/timings.json)
- product_false_pass (no Arm B MCP verdict records)

## Gate

**INCONCLUSIVE** — P0 calibration has no LLM worker runs and cannot be a gate; product_false_pass not proven zero; integrity violations observed

Per spec §4.5/§5.3: G2 pilot and P0 calibration are exploratory only; no formal 2×2 pass/fail can be claimed from them.

