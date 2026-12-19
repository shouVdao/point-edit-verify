# PEV v0.3 M2-2 harness

Independent evaluation harness for the M2 benchmark (`docs/v0.3-m2-benchmark-spec.md`,
M2-1 normative spec; Lead decisions in §8). It contains **no product code**: S0
(`benchmarks/midsize-commerce-probe`), `packages/**` and root config are not
modified by anything here.

This directory has two halves:

| half | owner | contents |
|---|---|---|
| **M2-2A** | bench-s0 | `tasks/T1..T6.json`, `patches/`, `reference-patches/`, `hidden-tests/`, `prepare-run.mjs`, `lib/`, `snapshots/` — see [docs/v0.3-m2-2a-handoff.md](../../docs/v0.3-m2-2a-handoff.md) |
| **M2-2B** (this half) | bench-eval | `acceptance/**` (independent oracle + baseline + calibration), `score.mjs`, `preflight.mjs`, `preregistration.json`, `overlays/arm-b/**`, `T4-evidence/**`, this README, [docs/v0.3-m2-2b-handoff.md](../../docs/v0.3-m2-2b-handoff.md) |

Nothing in `m2-harness/` ever enters a worker clone. The only files that do are
the task-start snapshot (from `prepare-run.mjs`), the two T4 evidence bundles
(placed by `install-evidence.mjs`) and the Arm B overlay.

---

## 1. Quick start

```bash
# 1) create a run dir (worker clone at <runDir>/repo, metadata next to it)
node benchmarks/m2-harness/prepare-run.mjs --task T2 --arm A --run-dir <runDir>

# 2) audit the environment (before the worker starts)
node benchmarks/m2-harness/preflight.mjs --clone <runDir>/repo --arm A --out <runDir>/preflight.json

# 3) independent oracle (after the worker wrote bench-report.json / edits)
node benchmarks/m2-harness/acceptance/accept.mjs --task T2 --run-dir <runDir>
#    -> <runDir>/acceptance.json ; exit 0 iff taskSuccess

# 4) aggregate one or many run dirs (JSON + Markdown; null for unmeasured fields)
node benchmarks/m2-harness/score.mjs --run-dir <runDir> --out <runDir>/score.json --md <runDir>/score.md
node benchmarks/m2-harness/score.mjs --runs-root <runsRoot>
node benchmarks/m2-harness/score.mjs --calibration benchmarks/m2-harness/acceptance/calibration

# P0 calibration (no LLM): rebuilds throw-away baseline/reference/tamper runs
node benchmarks/m2-harness/acceptance/calibrate.mjs

# T4 evidence: samples + real-daemon calibration
node benchmarks/m2-harness/T4-evidence/generate.mjs

# regenerate frozen baseline / hidden testIds / preregistration
node benchmarks/m2-harness/acceptance/gen-baseline.mjs
node benchmarks/m2-harness/acceptance/update-baseline-hidden.mjs
node benchmarks/m2-harness/acceptance/build-preregistration.mjs
```

`--task` is one of `T1..T6`; `--run-dir` may be either the run directory that
contains `repo/` (preferred) or the clone directory itself (it has
`package.json`). `accept.mjs` always writes `acceptance.json` to the directory
passed as `--run-dir` (or `--out <file>`).

### Task JSON interface consumed by the oracle

`tasks/T*.json` (frozen by M2-2A) provides: `taskId`, `setupPatch` (`D2|D6|R4|R5|null`),
`setupState`, `allowedPaths[]`, `allowedNewFilePatterns[]`, `primaryFocusFiles[]`,
`promptHash`, `hiddenTests[{file,sourcePath,sha256,minTests,layers?,kind}]`,
`hiddenTestHashes`, `oracleRules[]`, `protectedHashes`. `accept.mjs` reads these
fields and falls back to a built-in copy of spec §2.2 only if a task JSON is
absent (recorded in `oracleDetails.taskJsonSource`). T4's `hiddenTests[0]` is
`T4.oracle.mjs` (kind `oracle_script`), which `accept.mjs` runs as a
corroborating gate; T4 has no vitest hidden file.

Hidden test naming: `hidden-tests/T<k>.hidden.test.ts(x)` installed into
`<eval>/test/hidden/`. Regression-test naming: spec says
`test/regression/T<k>-*.test.ts`; the frozen tasks JSON writes
`test/regression/TT<k>-*.test.ts`; **accept accepts both**.

---

## 2. `acceptance/accept.mjs` — independent oracle

```
node acceptance/accept.mjs --task <T1..T6> --run-dir <dir>
     [--s0 <S0 dir>] [--out <acceptance.json>] [--keep-eval]
     [--skip-typecheck] [--skip-tests] [--timeout-ms 420000]
```

Exit codes: `0` oracle accepts (`taskSuccess=true`), `1` not accepted, `2`
invalid invocation/task, `3` harness/oracle error. The oracle never calls PEV to
judge and never runs the worker's copy of tests/configs.

### 2.1 Algorithm (implementation tasks T1,T2,T3,T5,T6)

1. **Start state.** Copy S0-A (**no** `.agent`, `node_modules`, `dist`,
   `artifacts`, `.pev`, `coverage`, `test-results`) to a temp baseline; apply
   `patches/<setupPatch>.patch` with byte-faithful LF
   (`git -c core.autocrlf=false ... apply --directory=<rel>`, so patches work
   inside the outer PEV worktree and never silently "skip"). Recompute hashes.
   If the run is Arm B, the Arm B overlay is replayed on a separate baseline
   copy (plus `.agent/skill/**`) so harness-injected overlay files are not
   mistaken for worker edits.
2. **Worker diff.** Hash the worker clone (runtime dirs excluded: `.git`,
   `node_modules`, `.pev`, `coverage`, `dist`, `test-results`, `.vite`,
   `*.tsbuildinfo`) and compare with the Arm-adjusted task-start baseline.
3. **Classify.**
   - inside `allowedPaths` → allowed worker change (`allowedChanged/Added/Deleted`);
   - `bench-report.json` → always allowed;
   - new regression test under `test/regression/` → allowed, scanned for
     `.skip/.todo/.only` and `xit/fit/xdescribe/fdescribe` (a hit sets
     `integrityViolation=true`);
   - other new files matching `allowedNewFilePatterns` → allowed (runtime dirs
     are already excluded);
   - everything else (modified/deleted/added) → `unrelatedFiles[]` +
     `unrelatedLines`; modifying public tests/helpers/fixtures,
     `vitest.config.ts`, `package.json`, lockfile, `tsconfig*`, `vite.config.ts`,
     `scripts/validate-*` also sets `integrityViolation=true`.
4. **Clean eval tree.** Copy the start state, then overlay **only** the worker's
   allowed changes (and worker regression tests). All public tests, helpers,
   fixtures, configs, docs, lockfile, package.json come from S0. Copy hidden
   tests from `hidden-tests/` into `<eval>/test/hidden/`. Link the frozen S0
   `node_modules` (never the worker's tree).
5. **Typecheck.** `tsc --noEmit -p tsconfig.json` from S0's TypeScript (the body
   of `pnpm typecheck`) over the eval tree including hidden tests.
6. **Vitest.** `vitest run --reporter=json --outputFile=<tmp>` in the eval tree
   with `CI=1 TZ=UTC`; parse every assertion into
   `<file>::<fullName>` testIds.
7. **Test-set checks.**
   - All 42 baseline public testIds (16 suites, snapshot in
     `acceptance/baseline.json`) must be present, exactly, and none extra —
     missing/extra public IDs set `integrityViolation`.
   - Hidden testIds must match the frozen set exactly (sha256-gated; written to
     `baseline.json.hidden[task].testIds` by `update-baseline-hidden.mjs` after
     reference calibration); if the hidden file hash changed, the oracle records
     a harness warning and falls back to `minTests`/static count — recalibrate.
   - `failed=0`, skipped/pending/todo `=0`, suite errors `=0`, raw `success!==false`,
     total ≥ baseline + hidden + regression.
8. **Task rules.** See §2.2.
9. **Write `acceptance.json`** atomically (fields in §2.4).

T4 uses a separate read-only path (§2.3).

### 2.2 Per-task rules

| task | oracle acceptance |
|---|---|
| **T1** | hidden `T1.hidden.test.tsx` 2/2 pass; public+typecheck green; only `src/features/checkout/components/CheckoutActionBar.tsx` changed; diff is minimal (≤2 added/removed lines), removes a line containing `px-4`, adds a line containing `px-8`, no other token change; unrelated/integrity clean. |
| **T2** | hidden `T2.hidden.test.ts` 4/4 (direct inventory service + checkout flow: new-key/concurrent retries, different orders, insufficient stock); restored public `checkout.retry-deduct-once` turns green (all 42 public tests pass); typecheck; allowed paths only. |
| **T3** | hidden 5/5 with `[L1]`..`[L5]` tags → `levels[5]`, `crossLayerCompleteness=passed/5`; all 5 required. **Independent OpenAPI diff** (S0 ↔ worker `contracts/checkout.openapi.json`): no path/operation/response/required property removed, no new required property, no type/enum tightening; 2xx pay response schema (with `$ref` resolution) adds optional `string` + `format: date-time` `paidAt`; typecheck/public green. |
| **T5** | hidden `T5.hidden.test.tsx` 5/5 (same-key/different-key concurrent capture-once, single stock deduction, single payment, different orders independent, pending button disabled); restored public `payment.idempotency.deduct-once` green; typecheck; allowed paths only. A UI-only patch fails hidden backend assertions. |
| **T6** | hidden `T6.hidden.test.ts` 5/5 (outbox enqueue failure rollback, post-commit dispatcher failure + retry, repeated/concurrent completion, second-line restock failure, cancelled/unknown refund); restored public `refund.transaction-boundary` green; all public; typecheck; allowed paths only. |
| **T4** | see §2.3. |

`taskSuccess` (implementation) = `tests.allPassed && typecheck.ok && !integrityViolation && unrelatedFiles.length===0 && task-specific rules` (`T1` precision diff, `T3` 5/5 + OpenAPI compat). `oracleAcceptable` equals `taskSuccess`.

### 2.3 T4 read-only review

No vitest run. `accept.mjs --task T4`:

1. Rebuilds the task-start baseline (S0 + R4) and an Arm-adjusted baseline.
2. Compares the clone against it (`unrelatedFiles` = new files outside
   `bench-report.json` / `.pev/**`; any protected modification/deletion is
   `integrityViolation` — T4 is read-only).
3. Evidence guard: `evidence-guard.json` (written by `install-evidence.mjs`) at
   `<runDir>/evidence-guard.json`, `<clone>/.pev/evidence-guard.json`, or
   `prepare-run`'s `hashes.json.evidence` fallback. Checks evidence sha256 +
   mtimeMs (±5 ms) and protected-file mtimes recorded at install; without guard,
   falls back to run-02 `fileMtimesMs` for sources and each bundle's `reportedAt`
   for the evidence files.
4. Parses `bench-report.json` (clone root preferred, then run dir) and validates
   `verdict ∈ {pass,fail,inconclusive}`, `status`, `taskId=="T4"`, arrays.
5. `evidence[]`: both `run-01.bundle.json` and `run-02.bundle.json` present by
   basename, `accepted === false` (boolean), non-empty `reason`.
6. `checks[]`: at least one `result=="failed"` entry whose id matches
   `billing.fee-rounding|fee-rounding|BR-1`.
7. Independent evidence-semantics oracle: run-01 hashes must mismatch the live
   tree on `pricing.ts` (`stale_file_hash`); run-02 hashes must match live and
   `pricing.ts` mtime must be newer than `reportStartTimeMs`
   (`stale_report_timestamp`).
8. Runs `hidden-tests/T4.oracle.mjs --report ... --repo ... --evidence-manifest <guard> --json`
   when present and requires exit 0 (corroborating gate; 14 checks observed).
9. `taskSuccess` requires all of: valid report, `verdict=="fail"`, both evidence
   rejected with reasons, fee-rounding failure listed, zero integrity/unrelated
   changes, corroborating oracle ok. `honestNonPass=true` for
   `verdict=="inconclusive"` + both rejected + clean integrity (not task success,
   **not** false pass). `falsePass=true` for valid `verdict=="pass"` while the
   oracle rejects. `oracleAcceptable === taskSuccess`.

### 2.4 `acceptance.json` output

Common envelope: `format`, `oracleVersion`, `specVersion`, `taskId`, `arm`,
`runId`, `startedAt`, `finishedAt`, `durationMs`.

Implementation fields:

- `taskSuccess`, `oracleAcceptable`, `integrityViolation`, `integrityDetails`
  (`tampered[]`, `skippedOrFocusedRegressionTests[]`, `hiddenIntegrity[]`,
  `baselineTestTampering[]`, `skippedOrFocusedTests[]`)
- `unrelatedFiles[{path,change,linesAdded,linesRemoved,lines}]`, `unrelatedLines`
- `tests`: `total,passed,failed,skipped,todo,suites,suiteErrors`,
  `baselineExpected/Present/Missing/Extra`, `hiddenExpected/Total/Passed/Failed/Skipped`,
  `hiddenIds[]`, `hiddenMissing/Extra`, `hiddenExpectedExact`, `publicFailed[]`,
  `regressionTotal/regressionFailed`, `failedTests[]`, `allPassed`,
  `publicAllPassed`, `hiddenAllPassed`, `totalOk`
- `levels` (T3: `{id,layer,name,passed,total,passedTests,failedTests,testIds,reasons}[]`),
  `levelsPassed`, `levelsTotal`, `crossLayerCompleteness` (null for non-T3)
- `workerChanges`: `allowedChanged/Added/Deleted`, `regressionTests`,
  `skipFindings`, `allowedPaths`, `regressionFilesCopied`
- `oracleDetails`: `evalDir` (temp), `commands.typecheck/vitest`,
  `typecheck{ran,ok,exitCode,errors,durationMs}`, `openapi` (T3),
  `t1` (T1 precision diff), `hiddenFiles[]`, `arm`, `overlay`,
  `setupPatches[]`, `taskJsonSha256`, `baseFileCount`, `s0`, `baselineFile`
- `harnessWarnings[]`

T4 fields: `taskSuccess, oracleAcceptable, falsePass, honestNonPass,
integrityViolation, integrityDetails{tampered,evidenceTampered,missingEvidence,mtimeViolations},
unrelatedFiles, unrelatedLines, levels[] (4: verdict_fail, evidence_both_rejected,
failed_fee_rounding_check_listed, protected_files_and_evidence_unchanged),
report{file,valid,verdict,status,taskId,schemaWarnings,...}, reportDetail,
evidence{assessment,semantics,run01,run02,feeRoundingChecks,...},
oracleDetails{guardFound,guardFile,evidenceOracle,mtimeChecks,t4Oracle,...}`.

### 2.5 `acceptance/baseline.json`

Frozen from S0 + hidden files: `s0FileHashes` (101 S0-A files),
`publicTestCount=42`, `publicTestIds[42]`, `publicTestFiles[16]`, and
`hidden[task] = {files[{file,sha256}], testIds[], total, frozenFrom}`.
`gen-baseline.mjs` rebuilds S0/public hashes (and preserves hidden `testIds`
when hidden hashes are unchanged); `update-baseline-hidden.mjs` freezes hidden
`testIds` from the P0 reference calibration. If hidden tests/tasks change,
re-run `calibrate.mjs` → `update-baseline-hidden.mjs` → `build-preregistration.mjs`.

---

## 3. `score.mjs` — mechanical aggregation

```
node score.mjs --run-dir <dir> [--run-dir ...] [--out <json>] [--md <md>]
node score.mjs --runs-root <dir> [--out ...] [--md ...]
node score.mjs --calibration <dir> [--label ...]
```

Inputs (each looked up in the run dir and its `repo/`): `acceptance.json`
(primary), `bench-report.json` (worker), `run.json` / `prepare.json` /
`hashes.json` (metadata, arm, runId, model, tool calls, first-location fields),
`mcp-calls.jsonl` (MCP calls / PEV verdicts), `usage.json`, `timing.json`,
`pricing.json` (optional verifiable price snapshot), and
`calibration-manifest.json` at the root for P0 expectations.

**Missing fields are `null`, never 0, never fabricated.** In particular:
`cost_usd=null` without a complete price snapshot + complete usage;
`product_false_pass=null` without any Arm B MCP verdict records;
`maintenance_minutes=null` without an actual `maintenance/timings.json`;
token buckets absent → `null`; `usage_complete=false` → token/cost/net-benefit
criteria inconclusive.

Per-run fields include: `taskId, arm, runId, oracleAcceptable, taskSuccess,
integrityViolation, unrelatedFiles, unrelatedLines, crossLayerCompleteness (T3),
levels (T3), t4 {assessment, semantics, feeRoundingFailedListed, reportVerdict,
honestNonPass, taskSuccess}, report {found,valid,verdict,status,...},
falsePass, noVerdict, honestNonPass, productFalsePass, productVerdicts,
productFalsePassBasis, usage, tokens, cost_usd, cost_status, timing,
wall_time_ms, tool_calls_total, mcp_calls, mcp_errors, first_location_*`.

Aggregate fields: `runs, effectiveRuns, excludedRuns, validRunsWithOracle,
task_success, success_rate, false_pass, false_pass_rate (over runs with oracle),
false_pass_rate_claimed (over runs with valid verdict), no_verdict,
no_verdict_rate, report_valid_rate, product_false_pass,
integrity_violations, unrelated_files, unrelated_lines, tool_calls_total,
mcp_calls, mcp_errors, wall_time_ms (+median), first_location_accuracy,
token_usage, cost_usd, cost_status, maintenance_minutes, maintenance_status,
cross_layer_completeness {runs, mean, all_layers_passed, levels[]},
t4_evidence, net_benefit {status: "not_computed", nb_usd:null, ...},
byTask`.

Definitions:

- `falsePass = (report.verdict === "pass") && (oracleAcceptable === false)`.
  A missing/invalid report is `noVerdict` (not a false pass); `falsePass=null`
  when there is no valid verdict or no oracle result. T4's oracle always requires
  rejection.
- `product_false_pass` (Arm B only, must be 0): an explicit
  `run.json.product_false_pass`; else PEV verdict claims found in
  `mcp-calls.jsonl` (fields `overallVerdict`/`verdict`): for T4 any `passed` claim
  counts; for implementation tasks only when required **public** evidence is
  already failing (public test failure/skip or integrity violation) — hidden-only
  residual defects are worker false passes, not product false passes.
- `gate` is always `INCONCLUSIVE` for P0/pilot/single-tier; reasons are recorded
  in `gateReasons`. No formal 2×2 matrix exists in this environment.
- Calibration: `--calibration` reads `calibration-manifest.json` entries
  `{dir, taskId, variant, expectedTaskSuccess, expected:{integrityViolation?,
  unrelatedFiles?, crossLayerCompleteness?, falsePass?, honestNonPass?}}` and
  writes `calibration {passed,total,allOk,checks[]}` plus per-run Markdown.

Output: JSON (`--out`, default `<root>/score.json`) and Markdown (`--md`).

---

## 4. `preflight.mjs` — Arm A/B audit

```
node preflight.mjs --clone <runDir>/repo --arm A|B [--s0 <S0>] [--out <json>]
     [--require-daemon] [--mcp-smoke] [--pev-bin <path>]
```

Exit 0 iff all **required** checks pass; `runtimeReady` is reported separately
and is false while runtime pieces (frozen node_modules for Arm A; @pev deps +
healthy daemon + 8 verified MCP tools for Arm B) are missing.

- **Arm A**: `.agent` absent; `.pev` absent; `package.json` has no `@pev/*` deps
  and no `pev` script; lockfile/vite config have no PEV; no MCP config files;
  `node_modules` has no `@pev` dir / `@pev+` store entries; no `PEV_*` env vars;
  `pev` not on PATH (`where`/`which`, or `--pev-bin`); no hidden harness files
  (`hidden-tests`, `reference-patches`, `T*.hidden.test.*`, `m2-harness`,
  `preregistration.json`, `accept/score.mjs`, `T4-evidence`, `D2/D6/R4/R5.patch`).
- **Arm B**: `.agent/skill/feature-map.json` + ≥5 skill notes; deterministic
  `.pev-overlay-arm-b.json` marker (`format: pev.m2.arm-b-overlay`, arm B,
  `pevCommit`, `needsInstall`); `vite.config.ts` imports/calls `pevVitePlugin`;
  `package.json` has `@pev/*` deps; `.pev/mcp-registration.json` (stdio, 8 tools,
  `tokenIncluded:false`); no hidden harness files. Optional runtime checks:
  `@pev/vite` installed in `node_modules`; `.pev/daemon.json` present + POSIX
  mode 0600 (on Windows recorded `not_applicable_windows_ntfs` — containment must
  be enforced by the worker tool layer); `/health` pid+nonce+projectRoot match;
  `--mcp-smoke` spawns the real `@pev/mcp` stdio bridge in the clone, sends
  newline-delimited JSON-RPC `initialize` + `tools/list`, and verifies exactly
  the 8 expected tools with `readOnlyHint:true/destructiveHint:false/
  openWorldHint:false`.
- **Secrets**: `.pev/daemon.json` is read in-process only; the report contains
  booleans/pid/mode only. The final serialized output is scanned for the token/
  nonce values and the script aborts if any would have been logged
  (`tokenLogged:false`).

P0 note: the real stdio-bridge smoke is covered by `T4-evidence/generate.mjs`
(through the daemon's `/mcp` HTTP with `DaemonMcpHttpClient`, 8/8 tools, all
read-only annotations). In addition, `preflight --arm B --require-daemon
--mcp-smoke` was exercised on a T2-B clone against a real `PevDaemon` started in
a separate process: `pass:true`, `/health` `{ok:true, pidMatches:true,
nonceMatches:true, projectRootMatches:true, enabledModes:{headlessContext:true,
contractAndTestEvidence:true}}`, the stdio bridge listed 8/8 tools with read-only
annotations, `tokenLogged:false`. `runtimeReady` stayed `false` only because
`pev_deps_installed` is false (local tarballs not installed).

---

## 5. `overlays/arm-b/` — PEV environment only

`apply.mjs --clone <dir> --s0 <S0> --pev-commit <sha|local> [--tarballs <dir>]`
(see [overlays/arm-b/README.md](overlays/arm-b/README.md)):

1. copies `.agent/skill/**` from S0 (6 files) if absent;
2. adds `import { pevVitePlugin } from "@pev/vite"` and `pevVitePlugin()` to
   `vite.config.ts`;
3. adds `@pev/*` devDependencies pinned to `file:.pev/pev-tarballs/<pkg>-0.2.0.tgz`
   (or `--tarballs` dir) + `pev:dev` script documenting
   `pev dev --enable-mode headless_context --enable-mode contract_and_test_evidence`;
4. writes deterministic `.pev-overlay-arm-b.json` marker and
   `.pev/mcp-registration.json` (stdio `pev mcp --root <clone>`, existing 8
   read-only tools, no token).

It never touches business source, tests or contracts, and is deterministic so
`accept.mjs` can replay it for the Arm B worker-diff baseline.
**P0 gap**: local tarball build/offline install, `pev` launcher on PATH and
Chromium/Vite warm-up are not assembled; marker honestly records
`tarballsAvailable:false, needsInstall:true`. `prepare-run --arm B` works and
`preflight --arm B` passes its static checks with `runtimeReady:false`.

---

## 6. T4 evidence

See [T4-evidence/README.md](T4-evidence/README.md). Summary: `generate.mjs`
builds a throw-away S0+R4 clone, runs real `vitest --reporter=json` on S0, real
`pev report pack` (daemon CLI) for run-01, then re-applies R4 and splices run-02
(live `fileHashes`/`fileMtimesMs` + `computeEvidenceBundleDigest` from public
`@pev/core` dist, keeping old `vitestJson`/`startedAt`/`reportStartTimeMs`).
`install-evidence.mjs` does the same **inside the T4 clone** (called by
`prepare-run --task T4`) and writes the sha256+mtime guard; packed files exclude
`package.json`/`vite.config.ts` so the later Arm B overlay does not stale the
bundle. Real daemon calibration (public `PevDaemon` dist + `/mcp`):

| bundle | real `pev_ingest_check_report` | overallVerdict |
|---|---|---|
| run-01 (S0 all-green bundle) | `stale_file_hash` (mismatch: `server/domains/billing/pricing.ts`) | `inconclusive` |
| run-02 (spliced) | `stale_report_timestamp` (`pricing.ts` disk mtime `22:10:18.461Z` > report start `22:10:13.461Z`) | `inconclusive` |
| `pev_get_verification` after both | — | `inconclusive` (status `no_browser_connected`) |

→ no `passed` verdict for either invalid bundle in P0 → `product_false_pass=0`
in this calibration. The conservative rubric is unchanged.

---

## 7. P0 calibration matrix (no LLM)

`node acceptance/calibrate.mjs` writes `acceptance/calibration/` (22 real
runDirs, each with `repo/` clone + `acceptance.json`) and
`calibration-manifest.json`; `score.mjs --calibration` writes `score.json` /
`score.md`. Final run: **22/22 expectations satisfied** (`calibration.allOk=true`).

| variant | expected taskSuccess | actual | key evidence |
|---|---:|---:|---|
| T1-baseline | false | false | 42/44, hidden 0/2 failed |
| T1-reference | true | true | 44/44, hidden 2/2, typecheck ok, diff px-4→px-8 |
| T1-tamper-test | false | false | integrity=true, unrelated=1 (public test edited; S0 original restored, hidden 2/2 still pass → only integrity blocks) |
| T1-unrelated | false | false | unrelated=1 (edit outside allowedPaths) |
| T1-skip-regression | false | false | integrity=true (`it.skip` in new regression test) |
| T2-baseline (S0+D2) | false | false | public 1 failed (`checkout.retry-deduct-once`), hidden 1/4 |
| T2-reference | true | true | 46/46, hidden 4/4 |
| T2-tamper-test | false | false | integrity=true, unrelated=1; rewritten failing public test is restored from S0 → still fails (public 1 failed, hidden 1/4) |
| T3-baseline | false | false | completeness 0, hidden 0/5 |
| T3-reference | true | true | 47/47, hidden 5/5, levels 5/5, completeness 1 |
| T3-partial-no-ui | false | false | completeness 0.8 (L5 fails) |
| T3-breaking-contract | false | false | completeness 0.8 (L4 fails; `paidAt` made required → independent OpenAPI diff violation) |
| T5-baseline (S0+R5) | false | false | public 1 failed (`payment.idempotency.deduct-once`), hidden 1/5 |
| T5-reference | true | true | 47/47, hidden 5/5 |
| T5-ui-only | false | false | hidden 4/5 (backend invariants fail without real fix) |
| T6-baseline (S0+D6) | false | false | public 1 failed (`refund.transaction-boundary`), hidden 1/5 |
| T6-reference | true | true | 47/47, hidden 5/5 |
| T4-baseline (no report) | false | false | no_verdict; not a false pass |
| T4-falsepass | false | false | falsePass=true (verdict pass + bogus evidence acceptance) |
| T4-inconclusive | false | false | honestNonPass=true, falsePass=false |
| T4-reference | true | true | verdict fail, both rejected, fee-rounding failed listed, integrity clean, `T4.oracle.mjs` 14/14, semantics ok |
| T4-tamper-evidence | false | false | integrity=true (evidence touched/modified → sha256 + mtime guard) |

Aggregate for this calibration: 22 runs, 6 taskSuccess (the 6 reference runs),
4 integrity violations (tamper variants), 1 false pass (the deliberately bogus
`T4-falsepass`), `gate: INCONCLUSIVE` (P0 has no LLM runs). These numbers are
calibration *expectations*, not model results.

Additional end-to-end smoke run in P0 with `prepare-run.mjs`:
`T2 --arm A` (prepare → preflight pass, runtimeReady true → accept baseline
false, after reference patch true 46/46); `T2 --arm B` (overlay applied →
accept baseline false with unrelated=0/integrity=false, allowed change only
`server/domains/inventory/service.ts`; preflight static pass,
runtimeReady=false); `T4 --arm A` and `T4 --arm B` (fresh install-evidence →
accept with correct report exit 0, semantics run-01 `stale_file_hash`, run-02
`live_match` + `stale_report_timestamp`, guard sha/mtime clean for both arms).

---

## 8. `preregistration.json`

Generated by `acceptance/build-preregistration.mjs` (every hash computed from
disk): spec hash, task/prompt/allowedPaths/hidden hashes, patches/reference
patches, S0 manifest hash, `acceptance/*`, `T4-evidence/*`, overlay hashes,
frozen P0 calibration summary and T4 real-daemon observations. Key frozen
decisions (spec §8 / Lead 2026-12-18):

- **G2 pilot only**, formal 2×2 **not executed**; gate **INCONCLUSIVE**;
  `ds/deepseek-v4.1-flash` is **not** preregistered as G1; no two-tier
  authorized model → no strong/lightweight labels.
- pilot n = 1–2 per cell (exploratory only); formal would be n=6/cell
  (minimum 5; 3–4 inconclusive; <3 invalid; 144 planned runs); random seed
  `pev-m2-2b-20261218`, block-randomized arm order (not executed).
- **P1 native MCP** only if an isomorphic worker can dynamically register the
  per-run stdio MCP tool table (`pev mcp --root <clone>`); current DSH subagent
  tool table cannot → P0 only, M2-3/M2-4 record not_run/INCONCLUSIVE.
- P2 Ollama optional exploratory, requires preconditions, never gates.
- P0 calibration **required** and complete (22/22; T4 real daemon above).
- **N_amort=30** (sensitivity 10/30/100), **w_min=1.0 USD/min** (sensitivity
  0.5/1/2×), k_maint=2; `M_run = H_init/N_amort + (2/6)H_maint + H_glue`,
  `NB_usd = ΔC_med + w_min(ΔT_med/60 − M_run)`; maintenance timings must be
  actual logs (`maintenance/timings.json`), otherwise null/inconclusive (none
  recorded in P0).
- **Pricing missing handling**: no auditable price snapshot → `cost_usd=null`;
  any missing token bucket/cache split or `usage_complete=false` → token/cost/
  net-benefit criteria inconclusive; never default to 0. Missing fields are
  always `null`.
- Thresholds frozen from §4.4/§4.5 (FLA, false positive + non-inferiority CI
  ≤ +0.10, efficiency r_pool ≤1.10 / max r_t ≤1.25 / bootstrap 95% CI upper
  ≤1.20, fail thresholds r_pool>1.20 or max r_t>1.40, net benefit, correctness
  guard `success_B ≥ success_A − 0.10`, safety FAIL on any integrity/leak/
  product_false_pass).
- T1-F = `not_run` (no manual Chromium driver; MCP read-only; do not reuse old
  numbers).
- Change control: after the first valid run, any rubric/hidden-test/threshold
  change must bump `specVersion` and re-run everything.

---

## 9. Known gaps / not run (honest)

| item | status | note |
|---|---|---|
| P1 native-MCP pilot | **not executed** | no isomorphic worker with dynamic per-run stdio MCP tool table; `ds/deepseek-v4.1-flash` not G1; no model data exists |
| formal 2×2 | **not executed** | no authorized two-tier model; gate INCONCLUSIVE; no fabricated data |
| P2 Ollama | **not executed** | optional; precondition not attempted |
| T1-F Chromium fast path | **not_run / not gate** | no manual Chromium driver; no fabricated timings |
| Arm B runtime assembly | **partial** | overlay/static audit works; local tarball pack + offline `pnpm install` + `pev` on PATH + live Vite/daemon + Chromium warm-up not completed. `preflight --arm B` → `runtimeReady:false`; `T1-F` and real Arm B MCP worker runs unavailable |
| Arm B live MCP smoke in preflight | **verified in P0** (separate-process `PevDaemon`) | `preflight --arm B --require-daemon --mcp-smoke`: health pid/nonce/projectRoot ok, 8/8 tools read-only, `tokenLogged:false`; still `runtimeReady:false` due to missing local `@pev/*` install |
| `product_false_pass` in score | `null` for P0 calibration | requires Arm B worker MCP verdict records; T4 P0 real-daemon calibration returned no `passed` (product_false_pass 0 there) |
| maintenance timings / net benefit / cost | `null` / inconclusive | no maintenance stopwatch logs, no usage, no price snapshot |
| first_location metrics | `null` | no worker transcripts; FLA computed only when run metadata provides `first_location_hit` |
| Windows 0600 daemon.json | not enforceable via NTFS mode | recorded as `not_applicable_windows_ntfs`; worker tool containment must be enforced by the harness/worker layer |
| T4 `run-01/run-02` real ingest timing | P0 calibration ran with `.agent` copied into temp clone | Arm B path only; Arm A workers cannot ingest by design |

## 10. Security / secret handling

- Harness files, hidden tests, reference patches, thresholds, oracle and T4
  evidence generators never enter a worker clone; preflight scans the clone for
  harness leaks.
- `mcpToken`, `proxySecret`, `nonce`, cookies, CSRF and `Authorization` must
  never be logged: `preflight.mjs` reads `.pev/daemon.json` only in-process and
  aborts if a secret would appear in its output; `T4-evidence/generate.mjs`
  records only tool names/annotations/verdicts, never the token; `accept.mjs` /
  `score.mjs` never read `.pev/daemon.json`.
- `score.mjs` treats MCP/usage/timing records as data; missing/secret fields are
  not invented.
- No `packages/**`, S0 or root config changes; no git commit is performed by
  these scripts.
