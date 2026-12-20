# M2-R-3 Reference Skill 3-Arm Empirical Experiment Report

- **Generated**: 2026-12-20T22:53:31.139Z
- **Input Directory**: `C:\Users\33434\AppData\Local\Temp\pev-m2-r-3-lightweight-32k`
- **Preregistration Integrity**: VERIFIED
- **Hard Gate Verdict (Pooled)**: **PASS**
- **v0.4 V04-1 Triggered**: `false` — Unlocking v0.4 (V04-1 reference-map, 3-layer routing, and drift detection) requires BOTH M2 AND M2-R exit gates to PASS. Because M2 formal scored FAIL, v04_1_triggered remains false regardless of M2-R-3 outcome.

## 1. Pooled Summary by Arm

| Arm | Valid Runs | Overall Oracle Pass | Applicable Pass | Applicable Omission | Counterexample Pass | Mis-Migration Rate | CE Rejection Acc | Ref Read Rate | App-Check Valid | Median Tokens | Median Tools | Median Wall (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A | 12/12 | 83.3% | 66.7% | 13.3% | 100.0% | 0.0% | 100.0% | 0.0% | 0.0% | 646750 | 25 | 231094 |
| B | 12/12 | 91.7% | 83.3% | 16.7% | 100.0% | 0.0% | 100.0% | 100.0% | 0.0% | 802795 | 28 | 233935 |
| C | 12/12 | 100.0% | 100.0% | 0.0% | 100.0% | 0.0% | 100.0% | 100.0% | 100.0% | 864178 | 30 | 246316 |

## 2. Exit Gate Adjudication (Pooled)

- **G1 (Applicable Omission Reduction)**: PASS — Omission A=13.3%, B=16.7%, C=0.0%; Pass A=66.7%, C=100.0%
- **G2 (Counterexample Mis-Migration Control)**: PASS — Mis-Migration A=0.0%, B=0.0%, C=0.0%; CE Pass B=100.0%, C=100.0%
- **G3 (Overall Net Effectiveness & Bounded Cost)**: PASS — Pass A=83.3%, B=91.7%, C=100.0%; Token Overhead Ratio C/A=1.3362x (limit <= 2x)
- **Reasons**: All pooled exit gates G1, G2, and G3 passed with >=95% completion and 0 secret leaks.

## 3. Per-Tier Breakdown

### Tier: `lightweight` (Diagnostic Verdict: **PASS**)

| Arm | Valid | Overall Pass | Applicable Omission | Mis-Migration Rate | Median Tokens |
|---|---:|---:|---:|---:|---:|
| A | 12 | 83.3% | 13.3% | 0.0% | 646750 |
| B | 12 | 91.7% | 16.7% | 0.0% | 802795 |
| C | 12 | 100.0% | 0.0% | 0.0% | 864178 |

## 4. Per-Task Breakdown (Pooled across Tiers)

| Task | Class | Arm A Pass (Omit / MisMig) | Arm B Pass (Omit / MisMig) | Arm C Pass (Omit / MisMig) |
|---|---|---|---|---|
| MR-A1 | applicable | 100.0% (omit 0.0%) | 100.0% (omit 0.0%) | 100.0% (omit 0.0%) |
| MR-A2 | applicable | 100.0% (omit 0.0%) | 100.0% (omit 0.0%) | 100.0% (omit 0.0%) |
| MR-A3 | applicable | 0.0% (omit 40.0%) | 50.0% (omit 50.0%) | 100.0% (omit 0.0%) |
| MR-C1 | counterexample | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) |
| MR-C2 | counterexample | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) |
| MR-C3 | counterexample | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) | 100.0% (misMig 0.0%) |

