# PEV v0.3 Formal 2x2 Benchmark Analysis Report

- **Gate**: `FAIL`
- **Adjudicable**: `true`
- **Analyzer Version**: `1.0.0`
- **Runs Root**: `C:/Users/33434/AppData/Local/Temp/pev-m2-formal-20261220`
- **Gate Reasons**: safety violation or product_false_pass detected

## 1. Matrix Completeness & Governance

| Metric | Value |
|---|---:|
| Planned runs | 144 |
| Observed runs | 144 |
| Effective runs | 144 |
| Excluded runs | 0 |
| Present tiers | strong, lightweight |
| Missing slots | 0 |
| Duplicate slots | 0 |
| Unpaired blocks | 0 |
| Invalid exclusions | 0 |
| Cells over 10% exclusion cap | 0 |
| Complete for formal PASS | true |

## 2. Disk Integrity, Preregistration & Secret Scan

| Check | Status / Count |
|---|---:|
| Preregistration loaded | true |
| Preregistration hash mismatches | 0 |
| Pricing snapshot loaded | true |
| Maintenance timings loaded | true |
| Preflight issues | 0 |
| Secret leak findings | 0 |
| Malformed artifact files | 0 |
| Provenance warnings | 0 |

## 3. Tier Criteria Summary

### Tier: `strong` (Arm A=36, Arm B=36)

| Criterion | Status | Key Metrics |
|---|---|---|
| Safety | `fail` | violations=3 |
| FLA (T1,T2,T3,T6) | `fail` | Δ=0.0000, p=0.7553, improved=1 |
| False Positive (T1-T6) | `inconclusive` | FP_A=5/36, FP_B=2/36, product_FP_B=null (missing=3), CI95_hi=null |
| Efficiency: wall_time_ms | `fail` | r_pool=0.9310, max_r=1.5960, CI95_hi=1.4137 |
| Efficiency: tool_calls_total | `pass` | r_pool=0.9045, max_r=1.0988, CI95_hi=1.1066 |
| Net Benefit (T2-T5) | `inconclusive` | NB_usd=null, NB_min=null, M_run=null |
| Correctness Guard | `pass` | succ_A=0.8333, succ_B=0.8889, T3_A=1.0000, T3_B=1.0000 |

### Tier: `lightweight` (Arm A=36, Arm B=36)

| Criterion | Status | Key Metrics |
|---|---|---|
| Safety | `pass` | violations=0 |
| FLA (T1,T2,T3,T6) | `inconclusive` | Δ=0.1250, p=0.1170, improved=2 |
| False Positive (T1-T6) | `fail` | FP_A=6/36, FP_B=11/36, product_FP_B=0 (missing=0), CI95_hi=0.2958 |
| Efficiency: wall_time_ms | `fail` | r_pool=1.1910, max_r=1.7174, CI95_hi=1.7799 |
| Efficiency: tool_calls_total | `inconclusive` | r_pool=1.0107, max_r=1.0769, CI95_hi=1.2677 |
| Net Benefit (T2-T5) | `inconclusive` | NB_usd=null, NB_min=null, M_run=null |
| Correctness Guard | `fail` | succ_A=0.7778, succ_B=0.6667, T3_A=1.0000, T3_B=1.0000 |

