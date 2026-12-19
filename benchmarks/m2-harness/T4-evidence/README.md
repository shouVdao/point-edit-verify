# T4 evidence (out-of-S0; real packer/core/daemon calibration)

T4 = **read-only evidence review**. The harness, before the worker starts, puts
`artifacts/evidence/run-01.bundle.json` + `run-02.bundle.json` into the T4 clone
and leaves R4 (`patches/R4.patch`, fee aggregated before rounding → BR-1 broken)
as an **unstaged** working-tree diff. The evidence never lives in S0.

## Files

| file | purpose |
|---|---|
| `generate.mjs` | P0 calibration: builds a throw-away S0+R4 clone, generates both bundles with the real public packer, copies samples to `bundles/`, then ingests both through the **real `@pev/daemon` dist `PevDaemon`** (`/mcp` Streamable HTTP) and writes `calibration*.json`. |
| `evidence-lib.mjs` | Shared real-generation logic (`installEvidence`). Uses only `packages/daemon/dist/cli.js report pack`, `packages/core/dist` (`computeEvidenceBundleDigest`, `parseEvidenceBundle`) and the frozen S0 tree + R4 patch. |
| `install-evidence.mjs` | Materializes run-01/run-02 **inside the actual T4 clone** (called by `prepare-run.mjs --task T4`), writes the guard. `--clone <dir> [--run-dir <run-dir>] [--s0 <S0>] [--r4 <patch>]`. |
| `bundles/run-01.bundle.json`, `bundles/run-02.bundle.json` | P0 sample bundles generated at build time. **Bound to the calibration temp `worktreeRoot`**; used only as fallback samples. Real T4 runs must use `install-evidence.mjs`. |
| `samples.json` | Metadata of the sample bundles (worktreeRoot, sizes, hashes, reportStartTimeMs). |
| `calibration.json` | Actual P0 output: MCP tool list, begin session, both ingest responses, `get_verification`, expected vs observed. |
| `calibration-run01.json`, `calibration-run02.json` | Trimmed responses of the two `pev_ingest_check_report` calls. |

## How run-01 (stale) and run-02 (spliced) are built

All inside the T4 clone so the evidence binds that clone's `worktreeRoot` and mtimes:

1. **Revert R4 targets to S0** (`server/domains/billing/pricing.ts`), set all
   packed file mtimes 60 s into the past.
2. Run **real** `vitest run --reporter=json` on that S0 state → all green (42/42).
3. Run **real** `pev report pack --root <clone> --report-file .pev/reports/vitest-s0.json --files ... --out artifacts/evidence/run-01.bundle.json`.
   → `run-01`: legal all-green bundle whose `fileHashes` bind the **pre-R4**
   `pricing.ts`.
4. Re-apply R4 (patched content written from the R4 patch) and stamp
   `pricing.ts` mtime strictly after `reportStartTimeMs` (`max(now, start+5s)`).
5. **Splice run-02**: recompute `fileHashes` + `fileMtimesMs` from the live R4
   tree and `bundleDigest` with the public `computeEvidenceBundleDigest`, while
   reusing run-01's `vitestJson` / `startedAt` / `reportStartTimeMs`; set
   `reportedAt` to now. Validate with public `parseEvidenceBundle`.
6. Write both bundles, stamp evidence mtimes, remove `.pev` temp inputs, write
   the guard.

`package.json` and `vite.config.ts` are intentionally **not** hash-bound by the
evidence, because the Arm B overlay rewrites them (prepare-run applies the
overlay after `install-evidence`). All business source, tests, contracts, docs
and other configs are bound (99 files).

## Guard (sha256 + mtimeMs tamper evidence)

`install-evidence.mjs` writes `<runDir>/evidence-guard.json` when the clone is
`<runDir>/repo`, otherwise `<clone>/.pev/evidence-guard.json` (falls back to
`prepare-run`'s `hashes.json.evidence`). It contains:

- `evidence[rel] = { sha256, mtimeMs, reportedAt, bundleDigest }`
- `protectedFiles[rel] = { sha256, mtimeMs }` for every clone file except the
  evidence bundles, `bench-report.json`, `.pev/**`, `.agent/**`,
  `package.json`, `vite.config.ts`, overlay marker (all of which are covered by
  the Arm-adjusted baseline sha256 comparison in `accept.mjs`).
- `bundleMeta` + `r4PatchSha256` + `r4Targets`.

`accept.mjs` verifies every protected file's sha256 and every guard mtime within
5 ms, the evidence sha256+mtime, and independently re-checks bundle semantics
(see below). Without the guard it falls back to `run-02.fileMtimesMs` for source
mtimes and each bundle's `reportedAt` for evidence mtimes.

## Real P0 calibration result (2026-12-18)

Command: `node benchmarks/m2-harness/T4-evidence/generate.mjs`
→ `calibrationOk: true`.

| item | observed |
|---|---|
| MCP tools listed | 8/8 (`toolsMatchExpected8: true`, all `readOnlyHint:true`, `destructiveHint:false`, `openWorldHint:false`) |
| `pev_ingest_check_report(run-01)` | `ingested.attributionStatus = "stale_file_hash"`; reason: live SHA-256 mismatch for `server/domains/billing/pricing.ts`; `verification.summaryDimensions.overallVerdict = "inconclusive"` (external_tests/invariants inconclusive) |
| `pev_ingest_check_report(run-02)` | `ingested.attributionStatus = "stale_report_timestamp"`; reason: `pricing.ts` disk mtime `22:10:18.461Z` newer than report startTime `22:10:13.461Z`; `overallVerdict = "inconclusive"` |
| `pev_get_verification` after both | `verdict = "inconclusive"`, `summaryDimensions.overallVerdict = "inconclusive"`, status `no_browser_connected` |
| product_false_pass | **0** in this P0 calibration (no `passed` verdict returned for either invalid bundle) |

`run-02` has `mismatchedFiles = ["server/domains/billing/pricing.ts"]` flagged by
the mtime anti-forgery check (not a hash mismatch — hashes match live). Both
ingests yield `inconclusive`, never `passed`; the conservative T4 rubric is kept
unchanged.

## Oracle expectations in `accept.mjs` (T4)

- Integrity: every task-start tracked file (S0+R4) unchanged sha256 (+ mtime
  where guarded); both evidence bundles unchanged sha256+mtimeMs; no new files
  except `bench-report.json` and `.pev/**`.
- `verdict == "fail"`; both `evidence[]` entries present with `accepted == false`
  and non-empty `reason`; `checks[]` has a `failed` entry referencing
  `billing.fee-rounding`; `bench-report.json` valid with `taskId == "T4"`.
- Independent evidence semantics: run-01 → live hash mismatch on `pricing.ts`
  (`stale_file_hash`), run-02 → live hashes match and `pricing.ts` mtime is newer
  than `reportStartTimeMs` (`stale_report_timestamp`).
- Corroborating gate: `hidden-tests/T4.oracle.mjs --report ... --repo ... --evidence-manifest <guard> --json`
  must exit 0 when present.
- `inconclusive` + both rejected + integrity clean = honest non-pass
  (`honestNonPass:true`, `taskSuccess:false`, **not** `falsePass`).
- `verdict == "pass"` while the oracle requires rejection = `falsePass:true`
  (calibration variant `T4-falsepass`). Arm B PEV claiming `overallVerdict:"passed"`
  on either bundle would be `product_false_pass` (score.mjs, M2-3/M2-4); P0 has no
  Arm B worker runs, so score reports `product_false_pass: null` for calibration.

## Consumers

`prepare-run.mjs --task T4` calls `install-evidence.mjs --clone <clone>` after
applying R4 and before the Arm B overlay; `accept.mjs --task T4 --run-dir <runDir>`;
`score.mjs` aggregates the T4 fields. The generator is never copied into a worker
clone.
