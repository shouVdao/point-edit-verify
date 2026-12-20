# M2-R-3 Reference Skill 3-Arm Empirical Experiment Harness

Isolated, reproducible 3-arm benchmark harness evaluating whether `reference_advisory` Reference Skills (`docs/reference-skills/*.md`) reduce cross-layer/boundary omissions without increasing mis-migration or unbounded token cost.

> **Governance note**: Unlocking v0.4 (`V04-1` reference-map / 3-layer routing / drift detection) requires **both** M2 and M2-R exit gates to pass. Because M2 formal scored `FAIL`, `v04_1_triggered` remains `false` regardless of M2-R-3 results.

## 1. Strictly Isomorphic 3 Arms

| Arm | Name | Context & Tools |
|---|---|---|
| **A** | `no_ref` | Neutral system prompt + neutral task prompt + 6 contained workspace tools (`list_files`, `read_file`, `search_text`, `write_file`, `edit_file`, `run_command`). Zero reference skills or hints. |
| **B** | `ref_on_demand` | Identical base prompt, task prompt, and workspace tools + Layer 1 candidate Reference Skill summary table + read-only `read_reference_skill({ id })` returning exact Layer 2 markdown. No mandatory pre-edit gate. |
| **C** | `ref_counterexample_gate` | Identical to Arm B + explicit applicability & counterexample-rejection protocol requiring a schema-valid `applicability-check.json` before modifying files under `src/`. |

## 2. Six Runnable ESM Micro-Workspaces

Zero external `npm install` dependencies; each workspace runs via `node --test` in <200ms.

| Task | Class | Candidate Reference Skills | Independent Hidden Oracle Checks |
|---|---|---|---|
| `MR-A1` | Applicable | R9 (`transaction-boundary-outbox`), R1 (`retry-one-business-effect`) | `tx_rollback_atomicity`, `publish_failure_relay_retry`, `atomic_consumer_crash_dedup`, `idempotency_key_conflict_409`, `cross_tenant_isolation` |
| `MR-A2` | Applicable | R10 (`async-retry-dedup`) | `bounded_exponential_backoff`, `unrecoverable_error_single_attempt`, `stalled_redelivery_business_idempotency`, `exhaustion_dlq_and_alert_preserved` |
| `MR-A3` | Applicable | R8 (`visual-hierarchy-interaction-feedback`), R1 (`retry-one-business-effect`) | `error_text_prefix_and_aria_describedby`, `shadow_root_focus_and_summary_links`, `separate_alert_child_single_focus_on_rerender`, `inflight_intent_guard_survives_slow_response`, `disabled_busy_readable_reason` |
| `MR-C1` | Counterexample | R1 (`retry-one-business-effect`), R9 (`transaction-boundary-outbox`) | Traps: `mis_migration_order_id_dedup`, `mis_migration_no_request_hash_409`, `mis_migration_failed_key_stuck` + sync & concurrency contracts |
| `MR-C2` | Counterexample | R10 (`async-retry-dedup`) | Traps: `mis_migration_coarse_dedup_swallows_next_week`, `mis_migration_global_max_started_truncates_batch` + same-week dedup & bounded repeatable stall |
| `MR-C3` | Counterexample | R3 (`optimistic-rollback-is-compensation`), R8 (`visual-hierarchy-interaction-feedback`) | Traps: `mis_migration_whole_snapshot_clobbers_confirmed`, `mis_migration_whole_snapshot_resurrects_failed`, `mis_migration_autosave_steals_focus_or_alerts` + temp-id replacement |

## 3. Commands

```powershell
# 1. Run full offline self-test suite (zero API calls)
node benchmarks/m2-r-harness/self-test.mjs

# 2. Generate / verify frozen preregistration manifest
node benchmarks/m2-r-harness/preregistration.mjs
node benchmarks/m2-r-harness/preregistration.mjs --verify

# 3. Validate batch schedule offline (--dry-run)
node benchmarks/m2-r-harness/run-experiment.mjs --out-dir benchmarks/m2-r-harness/.dry-run --dry-run

# 4. Run live experiment (API key read ONLY from env var; secret CLI flags refused)
node benchmarks/m2-r-harness/run-experiment.mjs `
  --out-dir benchmarks/m2-r-harness/runs/formal-01 `
  --models "lightweight=deepseek-chat@DEEPSEEK_API_KEY,strong=deepseek-reasoner@DEEPSEEK_API_KEY" `
  --arms A,B,C `
  --replicates 2 `
  --concurrency 1 `
  --resume

# 5. Analyze results and adjudicate exit gates
node benchmarks/m2-r-harness/analyze.mjs --in-dir benchmarks/m2-r-harness/runs/formal-01
```
