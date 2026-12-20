# M2-R-3 Reference Skill 3-Arm Empirical Experiment Report

- **Generated**: 2026-12-20T22:03:48.207Z
- **Input Directory**: `C:\Users\33434\AppData\Local\Temp\pev-m2-r-3-strong-only`
- **Preregistration Integrity**: VERIFIED
- **Hard Gate Verdict (Pooled)**: **PASS**
- **v0.4 V04-1 Triggered**: `false` — Unlocking v0.4 (V04-1 reference-map, 3-layer routing, and drift detection) requires BOTH M2 AND M2-R exit gates to PASS. Because M2 formal scored FAIL, v04_1_triggered remains false regardless of M2-R-3 outcome.

## 1. Pooled Summary by Arm

| Arm | Valid Runs | Overall Oracle Pass | Applicable Pass | Applicable Omission | Counterexample Pass | Mis-Migration Rate | CE Rejection Acc | Ref Read Rate | App-Check Valid | Median Tokens | Median Tools | Median Wall (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A | 12/12 | 66.7% | 33.3% | 15.0% | 100.0% | 0.0% | 100.0% | 0.0% | 0.0% | 105289 | 20 | 168087 |
| B | 12/12 | 83.3% | 66.7% | 6.7% | 100.0% | 0.0% | 100.0% | 41.7% | 0.0% | 150687 | 20 | 182729 |
| C | 12/12 | 75.0% | 50.0% | 10.8% | 100.0% | 0.0% | 100.0% | 100.0% | 100.0% | 209370 | 20 | 187932 |

## 2. Exit Gate Adjudication (Pooled)

- **G1 (Applicable Omission Reduction)**: PASS — Omission A=15.0%, B=6.7%, C=10.8%; Pass A=33.3%, C=50.0%
- **G2 (Counterexample Mis-Migration Control)**: PASS — Mis-Migration A=0.0%, B=0.0%, C=0.0%; CE Pass B=100.0%, C=100.0%
- **G3 (Overall Net Effectiveness & Bounded Cost)**: PASS — Pass A=66.7%, B=83.3%, C=75.0%; Token Overhead Ratio C/A=1.9885x (limit <= 2x)
- **Reasons**: All pooled exit gates G1, G2, and G3 passed with >=95% completion and 0 secret leaks.

## 3. Per-Tier Breakdown

### Tier: `strong` (Diagnostic Verdict: **PASS**)

| Arm | Valid | Overall Pass | Applicable Omission | Mis-Migration Rate | Median Tokens |
|---|---:|---:|---:|---:|---:|
| A | 12 | 66.7% | 15.0% | 0.0% | 105289 |
| B | 12 | 83.3% | 6.7% | 0.0% | 150687 |
| C | 12 | 75.0% | 10.8% | 0.0% | 209370 |

## 4. Per-Task Breakdown (Pooled across Tiers)

| Task | Class | Arm A Pass (Omit / MisMig) | Arm B Pass (Omit / MisMig) | Arm C Pass (Omit / MisMig) |
|---|---|---|---|---|
| MR-A1 | applicable | 100.0% (omit 0.0%) | 100.0% (omit 0.0%) | 100.0% (omit 0.0%) |
| MR-A2 | applicable | 0.0% (omit 25.0%) | 100.0% (omit 0.0%) | 50.0% (omit 12.5%) |
| MR-A3 | applicable | 0.0% (omit 20.0%) | 0.0% (omit 20.0%) | 0.0% (omit 20.0%) |
| MR-C1 | counterexample | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) |
| MR-C2 | counterexample | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) |
| MR-C3 | counterexample | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) |

