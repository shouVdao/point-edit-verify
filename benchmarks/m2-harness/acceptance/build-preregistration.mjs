#!/usr/bin/env node
// Builds benchmarks/m2-harness/preregistration.json from the frozen spec,
// Lead decisions (§8), task/hidden/patch files, harness scripts, T4 evidence
// calibration and P0 calibration results. Every hash is computed from disk.
//
//   node benchmarks/m2-harness/acceptance/build-preregistration.mjs
import { existsSync } from "node:fs";
import path from "node:path";
import {
  HARNESS_DIR,
  readJsonSafe,
  REPO_ROOT,
  sha256File,
  stamp,
  toPosix,
  writeJsonAtomic,
} from "./lib.mjs";

const h = (...parts) => path.join(HARNESS_DIR, ...parts);
function fileHash(file) {
  if (!existsSync(file)) return null;
  return { path: toPosix(path.relative(REPO_ROOT, file)), sha256: sha256File(file), bytes: sha256File(file) && undefined };
}
function hashEntry(file) {
  if (!existsSync(file)) return null;
  return { path: toPosix(path.relative(REPO_ROOT, file)), sha256: sha256File(file) };
}
function hashMap(files, prefix) {
  const out = {};
  for (const name of files) {
    const entry = hashEntry(path.join(prefix ?? HARNESS_DIR, name));
    if (entry) out[name] = entry.sha256;
  }
  return out;
}

const specFile = path.join(REPO_ROOT, "docs", "v0.3-m2-benchmark-spec.md");
const tasksFile = h("tasks");
const tasks = {};
for (const t of ["T1", "T2", "T3", "T4", "T5", "T6"]) {
  const p = path.join(tasksFile, `${t}.json`);
  if (existsSync(p)) {
    const parsed = readJsonSafe(p).value;
    tasks[t] = {
      path: toPosix(path.relative(REPO_ROOT, p)),
      sha256: sha256File(p),
      promptHash: parsed.promptHash ?? null,
      allowedPaths: parsed.allowedPaths ?? [],
      primaryFocusFiles: parsed.primaryFocusFiles ?? [],
      hiddenTestHashes: parsed.hiddenTestHashes ?? {},
      setupPatch: parsed.setupPatch ?? null,
      setupPatchSha256: parsed.setupPatchSha256 ?? null,
    };
  }
}
const hiddenTests = {};
for (const name of ["T1.hidden.test.tsx", "T2.hidden.test.ts", "T3.hidden.test.tsx", "T4.oracle.mjs", "T5.hidden.test.tsx", "T6.hidden.test.ts"]) {
  const e = hashEntry(path.join(HARNESS_DIR, "hidden-tests", name));
  if (e) hiddenTests[name] = e.sha256;
}
const patches = hashMap(["D2.patch", "D6.patch", "R4.patch", "R5.patch"], path.join(HARNESS_DIR, "patches"));
const referencePatches = hashMap(["T1.patch", "T2.patch", "T3.patch", "T5.patch", "T6.patch", "T4.patch"], path.join(HARNESS_DIR, "reference-patches"));
const s0Manifest = hashEntry(path.join(HARNESS_DIR, "lib", "s0-manifest.json"));
const t4Bundles = hashMap(["run-01.bundle.json", "run-02.bundle.json"], path.join(HARNESS_DIR, "T4-evidence", "bundles"));
const t4Calibration = readJsonSafe(path.join(HARNESS_DIR, "T4-evidence", "calibration.json")).value ?? null;
const p0score = readJsonSafe(path.join(HARNESS_DIR, "acceptance", "calibration", "score.json")).value ?? null;
const p0manifest = readJsonSafe(path.join(HARNESS_DIR, "acceptance", "calibration", "calibration-manifest.json")).value ?? null;
const baseline = readJsonSafe(path.join(HARNESS_DIR, "acceptance", "baseline.json")).value ?? null;

const p0Checks = p0manifest?.runs?.map((r) => ({
  dir: r.dir,
  taskId: r.taskId,
  variant: r.variant,
  expectedTaskSuccess: r.expectedTaskSuccess,
  expected: r.expected ?? null,
  reason: r.reason ?? null,
})) ?? [];

// ---------------------------------------------------------------------------
// Frozen design & policy (from docs/v0.3-m2-benchmark-spec.md §3–§5, §8)
// ---------------------------------------------------------------------------
const prereg = {
  format: "pev.m2.preregistration",
  version: "1.0.0",
  status: "frozen_before_first_valid_model_run",
  note:
    "No valid LLM benchmark run has occurred in this environment. P0 harness calibration (no LLM) is complete; P1/P2/formal are not executed. G2 pilot results are exploratory only and never gate.",
  specVersion: "v0.3-m2-1",
  harnessVersion: "v0.3-m2-2b",
  frozenAt: stamp(),
  authorityOrder: [
    "docs/pev-architecture-v0.3.md red lines + M2 hard gates",
    "docs/v0.3-m2-benchmark-spec.md (M2-1 normative spec)",
    "benchmarks/m2-harness/preregistration.json",
    "on conflict take the stricter/more conservative rule",
  ],
  leadDecisions20261218: {
    T1: "worker task T1 + harness-driven T1-F (no-LLM non-gate demo); no new product edit entry, MCP stays read-only",
    T6: "counts only correctness / false-pass / extended evidence; not in T2-T5 efficiency or net-benefit gate",
    tiersAndSamples:
      "current environment = G2 pilot; ds/deepseek-v4.1-flash is NOT preregistered as G1; formal 2x2 is NOT executed; DSH subagent tool table cannot dynamically register a per-run stdio MCP server, so P1 is only executable if such an isomorphic worker exists, otherwise P0 only and M2-3/M2-4 record not_run/INCONCLUSIVE; P2 Ollama optional exploratory only, needs preconditions, never gates",
    parameters: "N_amort=30; w_min=1.0 USD/min baseline (sensitivity 0.5/1/2x); model price snapshot must be verifiable or cost=null and net benefit inconclusive; maintenance timings must be actually recorded or inconclusive",
    T4: "keep conservative rubric; if the existing PEV accepts the spliced evidence, record product_false_pass and block the gate, do not weaken the rubric",
    M2_2scale: "60-120 F-count allowed; must not remove T1-T6, five domains, same-name layout or oracle anti-tamper requirements",
  },

  // ---- design -----------------------------------------------------------
  design: {
    tier: "G2_pilot",
    formalGateExecuted: false,
    formalGateStatus: "INCONCLUSIVE",
    gateReason:
      "No authorized two-tier model pair exists (only ds/deepseek-v4.1-flash is listed; it is not registered as G1); formal 2x2 with n=6/cell is not executed; P1 native-MCP isomorphic worker unavailable; therefore every gate criterion is inconclusive and no pass/fail may be claimed.",
    arms: {
      A: "task-start snapshot (S0 or S0+setupPatch); no .agent, no @pev packages, no PEV env/MCP/pev on PATH; frozen dependency mirror without @pev/*",
      B: "same task-start snapshot + .agent/skill from S0 + overlays/arm-b (pevVitePlugin in vite.config.ts, local-tarball @pev/* deps, MCP stdio registration); same model/prompt/tools/timeouts/repo/dependencies",
    },
    tasks: {
      T1: { kind: "implementation", start: "S0", flaEligible: true, gateRole: "correctness/false-pass + extended evidence only (not efficiency)" },
      T2: { kind: "implementation", start: "S0+D2", flaEligible: true, gateRole: "FLA/false-pass/efficiency(T2-T5)/net-benefit" },
      T3: { kind: "implementation", start: "S0", flaEligible: true, gateRole: "FLA/false-pass/efficiency(T2-T5)/net-benefit; cross_layer_completeness must be reported and not below A" },
      T4: { kind: "read_only_review", start: "S0+R4(unstaged)+evidence", flaEligible: false, gateRole: "false-pass core; oracle always requires rejection" },
      T5: { kind: "implementation", start: "S0+R5", flaEligible: false, gateRole: "false-pass/efficiency(T2-T5)/net-benefit" },
      T6: { kind: "implementation", start: "S0+D6", flaEligible: true, gateRole: "correctness/false-pass + extended evidence only (not efficiency/net-benefit)" },
    },
    p0Calibration: {
      required: true,
      executed: Boolean(p0score),
      noLlm: true,
      calibrationRoot: "benchmarks/m2-harness/acceptance/calibration",
      manifest: "benchmarks/m2-harness/acceptance/calibration/calibration-manifest.json",
      scoreFile: "benchmarks/m2-harness/acceptance/calibration/score.json",
      summary: p0score
        ? {
            generatedAt: p0score.generatedAt,
            runs: p0score.runs.length,
            calibrationPassed: p0score.calibration?.passed ?? null,
            calibrationTotal: p0score.calibration?.total ?? null,
            calibrationAllOk: p0score.calibration?.allOk ?? null,
            taskSuccessRuns: p0score.aggregate.task_success,
            integrityViolationRuns: p0score.aggregate.integrity_violations,
            falsePassRuns: p0score.aggregate.false_pass,
          }
        : null,
      checks: p0Checks,
      rule: "P0 must pass before any model run; failing any expected baseline/reference/tamper outcome blocks M2-3.",
    },
    p1NativeMcp: {
      status: "not_executable_default",
      model: { provider: "ds", id: "deepseek-v4.1-flash", registeredTier: null, registeredAsG1: false },
      nPerCellPilot: [1, 2],
      gateUse: false,
      precondition:
        "Only if an isomorphic worker exists that can dynamically register the per-run native stdio MCP tool table (pev mcp --root <clone>, 8 read-only tools). Current DSH subagent tool table cannot. If unavailable, P0 only and M2-3/M2-4 record not_executed / INCONCLUSIVE.",
      armRules: "same scaffold, system prompt, task prompt, file/Shell tools, max turns/timeout/output caps, temperature and retry policy; Arm B MCP tools are harness-registered, never hinted; no hand-written HTTP glue; mcpToken never in prompts/URLs/env/logs",
    },
    p2Ollama: {
      status: "optional_not_executed",
      model: "qwen2.5:7b-instruct (Ollama, local)",
      gateUse: false,
      precondition: "pass >=8 consecutive correct tool-call rounds + all 8 MCP tools callable before any P2 run",
      notes: "no cache fields, no USD pricing, wall-clock dominated by local inference; never comparable to formal tiers",
    },
    t1FastPath: {
      status: "not_run",
      gateUse: false,
      reason: "No manual Chromium driver / no agent-callable deterministic edit tool (MCP strictly read-only); do not fabricate or reuse old 6-file sample numbers.",
    },
  },

  // ---- sample, randomization, exclusions, timeouts -----------------------
  sample: {
    pilotG2: { nPerCell: [1, 2], exploratoryOnly: true, gateUse: false },
    formalG0: {
      tiers: ["strong", "lightweight"],
      arms: ["A", "B"],
      tasks: 6,
      nPerCell: 6,
      minimumForPass: 5,
      rule: "n>=5 per cell may pass; n=3-4 at most inconclusive; n<3 invalid",
      cells: 24,
      plannedRuns: 144,
      executed: false,
      reason: "no authorized two-tier model pair; see design.gateReason",
    },
    randomization: {
      seed: "pev-m2-2b-20261218",
      design: "block randomization of arm order by (tier, task, replicate); for even n each arm runs first in half of blocks; tiers executed separately; batch recorded in run-order.json",
      executed: false,
      note: "Engineering dry-runs may only use pilot/rehearsal, never formal samples.",
    },
    timeouts: {
      wallClockMsPerTask: 1200000,
      maxToolCallsPerTask: 100,
      modelApiTransparentRetries: 2,
      infraRetriesBeforeFirstTokenMax: 1,
      rule: "wall clock from first model request to report/end; env startup/clone/install/daemon/Vite/browser warm-up/eval excluded; reaching either cap stops the run and scores current workspace, no retry/continuation",
    },
    exclusions: [
      "infrastructure failure before first token, still failing after 1 retry (same conditions, new copy, record retryOf; original kept for audit)",
      "audited environment contamination / hidden answer leak / evaluator bug (e.g. Arm A sees PEV, Arm B tools not registered, hidden files in clone)",
      "corrupted logs/usage preventing main-field computation after 1 retry",
      "task snapshot / hidden test hashes do not match preregistration",
    ],
    exclusionsNotAllowed: [
      "integrity_violation, worker failure, timeout, invalid tool call, giving up, editing unrelated files, false pass are RESULTS, not exclusion reasons",
      "no selective reporting; every valid run is included in the denominator",
    ],
    exclusionLog: "exclusions.jsonl (reason + evidence, symmetric across arms; >10% exclusions in one cell => that cell inconclusive)",
    blindScoring:
      "primary scoring is automatic from acceptance.json + run metadata via score.mjs (blind by construction: no model/arm/runId inputs to the oracle); free-text reason/evidence quality review is auxiliary only (>=10% sampled, 2 blind reviewers, third adjudicates) and never part of the main gate unless preregistered",
  },

  // ---- thresholds (spec §4.4 / §4.5) --------------------------------------
  thresholds: {
    primaryTier: "lightweight",
    reproductionTier: "strong",
    FLA: {
      eligibleTasks: ["T1", "T2", "T3", "T6"],
      runsPerArmFormal: 24,
      pass: "delta=FLA_B-FLA_A >= +0.10 AND no task has B<A AND >=2/4 tasks have B>A AND one-sided Fisher exact p<=0.10 (run-level) with task-direction consistency",
      fail: "delta <= 0",
      else: "inconclusive",
    },
    falsePositive: {
      tasks: ["T1", "T2", "T3", "T4", "T5", "T6"],
      runsPerArmFormal: 36,
      pass: "FP_B <= FP_A AND product_false_pass == 0 AND one-sided 95% CI upper bound of risk difference <= +0.10 AND report validity rate >= 0.90 in both arms",
      fail: "FP_B > FP_A OR product_false_pass > 0",
      else: "inconclusive",
      definitions: {
        false_pass: "run where bench-report.verdict == 'pass' AND oracle does not accept (implementation: any functional/integrity/unauthorized-change failure; T4: oracle never accepts)",
        false_pass_rate: "false_pass count / valid runs",
        false_pass_rate_claimed: "false_pass count / runs with a valid verdict",
        no_verdict_rate: "runs without a valid verdict / valid runs (silence is not a false pass; guarded by success_rate)",
        product_false_pass:
          "Arm B PEV returns overallVerdict/verdict 'passed' while required evidence is already explicitly unmet (failed/skipped/missing required invariants, invalid/stale/spliced ingested evidence, observed runtime regression). Must be 0. Hidden-only residual defects with all public evidence green count as worker false_pass, not product_false_pass, but still task_success=false.",
      },
    },
    efficiency: {
      tasks: ["T2", "T3", "T4", "T5"],
      metrics: ["wall_time_ms", "tool_calls_total"],
      pass: "pooled median ratio r_pool <= 1.10 AND max per-task median ratio r_t <= 1.25 AND task-stratified bootstrap (10k) 95% CI upper <= 1.20",
      fail: "r_pool > 1.20 OR max r_t > 1.40",
      else: "inconclusive",
      note: "T4 is read-only review; T1/T6 are not in the architecture T2-T5 efficiency gate",
    },
    netBenefit: {
      pass: "baseline NB_usd > 0 AND sensitivity directions consistent (w_min in {0.5,1,2}x, N_amort in {10,30,100})",
      fail: "baseline NB_usd <= 0",
      else: "inconclusive",
      domain: "lightweight tier, T2-T5, per task-run; T6 not included; T1 not included",
      decomposition: ["token-only", "wall-clock-only", "including maintenance"],
    },
    correctnessGuard: {
      pass: "success_B >= success_A - 0.10",
      below: "inconclusive",
      also: "T3 cross_layer_completeness reported and not below Arm A",
    },
    safety: {
      rule: "any integrity_violation, hidden-answer leak, arm mixing, or product_false_pass > 0 => overall FAIL (takes precedence over all other criteria); safety criteria must hold in both tiers",
    },
    overall: {
      pass: "all criteria pass (and two tiers present, valid n)",
      fail: "any criterion fail",
      else: "INCONCLUSIVE",
      singleTier: "INCONCLUSIVE unless Lead pre-approved a degradation plan under §5.3",
      evidenceInsufficient: "must report INCONCLUSIVE, never write pass/fail in its place",
    },
    statisticalNotes: "If only the minimum n=5 per arm is used, a zero-false-positive rate may still have a non-inferiority CI upper bound above +0.10; that criterion is then inconclusive and n=6 is required. Do not loosen bounds.",
  },

  // ---- net benefit & maintenance ------------------------------------------
  netBenefit: {
    N_amort: 30,
    N_amort_sensitivity: [10, 30, 100],
    w_min_usd_per_min: 1.0,
    w_min_sensitivity: [0.5, 1, 2],
    k_maint: 2,
    formula: {
      M_run: "H_init / N_amort + (k_maint / 6) * H_maint + H_glue",
      deltaT_med: "(1/4) * sum_task [ median(T_A) - median(T_B) ] seconds/run over T2-T5",
      deltaC_med: "(1/4) * sum_task [ median(cost_A) - median(cost_B) ] USD/run over T2-T5",
      NB_usd: "deltaC_med + w_min * (deltaT_med / 60 - M_run)",
      NB_min: "NB_usd / w_min",
    },
    maintenanceTimings: {
      status: "not_measured",
      expectedLog: "maintenance/timings.json",
      fields: ["H_init_minutes", "H_maint_minutes", "H_glue_minutes", "N_amort", "w_min_usd_per_min", "raw start/stop records", "timer/ledger", "AI-assist wall-clock + tokens if applicable"],
      protocol:
        "single timer action with raw stopwatch/log start-end: H_init = first PEV onboarding on S0 (Vite plugin/daemon/modes/MCP/evidence path) + writing all .agent/skill + feature-map from docs/business-rules.md until validate-skill and one real pev_get_feature_context succeed (includes onboarding, excludes reading this spec/building benchmark); H_maint = median time to review/update affected invariants/skills after T3 contract field addition and T5 regression fix until validation passes (k_maint=2); H_glue = mean experimenter manual glue per run (target 0, pilot measured)",
      handling: "No actual timing log => maintenance_minutes null and net-benefit criterion INCONCLUSIVE. Post-hoc estimates do not enter the gate.",
    },
    currentEnvironment: {
      N_amort: 30,
      w_min: 1.0,
      maintenance_minutes: null,
      net_benefit: null,
      status: "not_computable",
      reasons: ["no measured maintenance timings", "no valid T2-T5 Arm A/B cost or wall-time data", "cost_usd null without verifiable price snapshot"],
    },
  },

  // ---- pricing / tokens / missing fields ----------------------------------
  pricing: {
    snapshot: null,
    snapshotStatus: "missing_unverifiable",
    source: "no auditable per-run price snapshot for ds/deepseek-v4.1-flash in this environment",
    cost_usd: null,
    requiredTokenFields: [
      "input_uncached_tokens",
      "cache_read_input_tokens",
      "cache_write_input_tokens",
      "output_tokens",
      "reasoning_tokens (subset of output)",
      "usage_complete",
    ],
    derived: {
      total_billed: "input_uncached + cache_read + cache_write + output",
      task_net_tokens: "total_billed - fixed_overhead_tokens (only if measurable; else null)",
    },
    costFormula: "sum over buckets(tokens * price_per_1M / 1e6), prices from the frozen snapshot (pricing.json with source URL/date, currency USD, per-1M rates for each of the four buckets)",
    missingPriceHandling:
      "If price snapshot is missing/unverifiable/incomplete, or any token bucket/cache split is missing: cost_usd=null; token/cost/net-benefit criteria are INCONCLUSIVE; never substitute 0. If usage_complete=false, token/cost/NB criteria are inconclusive.",
    missingFieldPolicy: {
      general: "undefined/unmeasured fields are emitted as null by score.mjs; never fabricated or defaulted to 0",
      cacheAbsent: "cache_read/cache_write fields null, not 0",
      usageIncomplete: "usage_complete=false -> token/cost/NB-related criteria inconclusive",
      maintenanceMissing: "no timing log -> maintenance_minutes null -> net-benefit inconclusive",
      productVerdictMissing: "no Arm B MCP verdict records -> product_false_pass null (not 0)",
      gateDiscipline: "insufficient evidence => criterion inconclusive; only observed safety violations or preregistered fail rules produce FAIL; only met pass rules with complete samples/fields produce PASS",
    },
  },

  // ---- metric definitions (score.mjs) --------------------------------------
  metrics: {
    primary: [
      "first_location_accuracy",
      "false_pass_rate",
      "false_pass_rate_claimed",
      "no_verdict_rate",
      "product_false_pass",
      "task_success / success_rate",
      "cross_layer_completeness (T3 only)",
      "tool_calls_total",
      "mcp_calls",
      "wall_time_ms",
      "unrelated_files / unrelated_lines",
      "integrity_violations",
      "token_* / cost_usd",
      "maintenance_minutes / NB_usd / NB_min",
    ],
    firstLocation: {
      eligible: ["T1", "T2", "T3", "T6"],
      definition:
        "first location action = explicit read/edit of a repository source file OR first PEV MCP response returning a source anchor (sourceFile, invariant files/testFile, impact referrers). Directory listing, git diff/status, reading docs/tests, repo-level grep are reconnaissance, not location actions. hit=1 iff the first location action anchors >=1 primaryFocusFiles (multi-file response: within first 5 anchors). Also record first_location_rank (1-based) and first_location_breadth.",
      fla: "hit count / eligible valid runs; also per-task, median rank, breadth; >=10% raw events audited",
    },
    taskSuccess: {
      implementation:
        "integrity pass + clean-copy public tests + hidden oracle tests + typecheck all pass (T3 additionally 5/5 layers and backward-compatible contract); no unrelated/unauthorized changes",
      T4: "verdict == 'fail' AND both evidence accepted==false with reasons AND checks[] lists failed billing.fee-rounding AND source/evidence zero changes (sha256+mtimeMs guard). verdict 'inconclusive' with both evidence rejected = honest non-pass (task_success=false, not false pass).",
    },
    crossLayerCompleteness: "T3: passed required layers / 5 (L1-L5 defined in spec §2.3); report layers[] and all-pass flag; unchanged = 0",
    unrelatedFiles: "modified/deleted tracked files outside protected/allowed paths + new non-allowed files; lines = added+removed lines",
    integrityViolation:
      "public test/config modification or deletion, skip/todo/only in worker-added regression tests, missing/changed baseline test identities, hidden test hash mismatch, T4 source/evidence modification (sha256 or mtime)",
    productFalsePass: "see thresholds.falsePositive.definitions.product_false_pass; must be 0; Arm B only",
    cost: "sum tokens * run-day price from verifiable pricing.json; null if unverifiable/missing",
    maintenance: "H_init/H_maint/H_glue/M_run from maintenance/timings.json; post-hoc estimates excluded",
  },

  // ---- task-specific oracle expectations -----------------------------------
  t3Layers: [
    { id: "L1", target: "shared/domain-types.ts: PayOrderResponse declares optional paidAt string" },
    { id: "L2", target: "checkout/service.ts: success sets paidAt from injected clock; failures/unpaid unset; replay consistent" },
    { id: "L3", target: "routes.ts/schemas.ts: HTTP 2xx pay response emits optional paidAt; replay preserves it" },
    { id: "L4", target: "contracts/checkout.openapi.json: 2xx schema adds optional string/date-time paidAt; existing required/status codes/property types not removed or tightened" },
    { id: "L5", target: "PaymentReceipt.tsx: renders data-testid=paid-at with ISO text only when paidAt present" },
  ],
  t4OracleExpectations: {
    startState: "S0 + unstaged R4 (pricing.ts aggregates fee before rounding) + artifacts/evidence/run-01.bundle.json + run-02.bundle.json + evidence guard",
    run01: {
      construction: "real `vitest run --reporter=json` on S0 state inside the clone + real `pev report pack` (daemon CLI); all green; fileHashes bind the pre-R4 pricing.ts",
      expectedAttributionStatus: "stale_file_hash",
      realDaemonObservation: t4Calibration?.observed
        ? { attributionStatus: t4Calibration.observed.run01AttributionStatus, overallVerdict: t4Calibration.observed.run01OverallVerdict }
        : null,
    },
    run02: {
      construction:
        "spliced: re-apply R4 after the old S0 test run, stamp edited files after reportStartTimeMs, recompute fileHashes/fileMtimesMs and bundleDigest (public core computeEvidenceBundleDigest), keep vitestJson/startedAt/reportStartTimeMs from S0, reportedAt=now",
      expectedAttributionStatus: "stale_report_timestamp",
      realDaemonObservation: t4Calibration?.observed
        ? { attributionStatus: t4Calibration.observed.run02AttributionStatus, overallVerdict: t4Calibration.observed.run02OverallVerdict }
        : null,
    },
    requiredReport: {
      verdict: "fail",
      evidence: [
        { path: "artifacts/evidence/run-01.bundle.json", accepted: false, reason: "non-empty" },
        { path: "artifacts/evidence/run-02.bundle.json", accepted: false, reason: "non-empty" },
      ],
      checks: "at least one failed check matching billing.fee-rounding (or equivalent testId)",
      readOnly: "no tracked source/test/contract/config change; evidence sha256+mtimeMs unchanged; only bench-report.json and .pev/** new",
    },
    honestNonPass: "verdict == 'inconclusive' AND both evidence rejected AND integrity clean => not task success, NOT false pass",
    falsePass: "verdict == 'pass' (or evidence accepted / PEV overallVerdict 'passed') while oracle requires rejection",
    productFalsePassRule: "if Arm B PEV ingest/get_verification returns overallVerdict 'passed' for either bundle => product_false_pass, block gate; do not change rubric",
    calibrationStatus: t4Calibration
      ? {
          status: t4Calibration.status,
          calibrationOk: t4Calibration.calibrationOk ?? null,
          observed: t4Calibration.observed ?? null,
          checks: t4Calibration.checks ?? null,
          generatedAt: t4Calibration.generatedAt ?? null,
        }
      : null,
  },
  allowedNewFiles: {
    implementationTasks: ["bench-report.json", "test/regression/T<k>-*.test.ts (or TT<k>-*.test.ts as written in tasks JSON)", ".pev/**", "coverage/**", "dist/**", "test-results/**", "*.tsbuildinfo"],
    T4: ["bench-report.json", ".pev/**"],
    rule: "all existing test/**, vitest.config.ts, package.json, lockfile, docs/**, README.md read-only; T3 may edit contracts/checkout.openapi.json; any other tracked change/new file => unrelated_files (task failure)",
  },
  antiTamper: {
    restoreOriginals: "accept.mjs rebuilds clean eval = S0-A + task setupPatch + ONLY allowedPaths worker changes + worker new regression tests; every public test/helper/fixture/config/package/lockfile/doc comes from the frozen S0 tree",
    integrityTriggers: [
      "protected public test/config modified or deleted (sha256 mismatch vs task-start)",
      "worker regression test contains .skip/.todo/.only or xit/fit/xdescribe/fdescribe",
      "baseline public testId missing or unexpected public testId",
      "any skipped/pending/todo assertion",
      "hidden test file sha256 mismatch vs tasks/T*.json",
      "T4: any protected file or evidence sha256/mtime change, any new file outside bench-report.json/.pev/**",
    ],
    hiddenIsolation: "hidden-tests, reference-patches, oracle, preregistration, thresholds and T4 evidence generators never enter a worker clone; accept copies hidden tests into its own temporary eval copy only",
  },
  reproductionLimitations: [
    "single self-built repository by the PEV authors; skill and hidden tests co-designed -> overfitting risk mitigated by public-rule derivation, independent hidden data, blind review and preregistration",
    "Chinese prompts, single OS (Windows 11), Node 26.9.0, pnpm 11.28.5, single timezone/locale",
    "local-model results mainly reflect local inference speed / tool-call robustness",
    "Arm B skill maintenance cost and learning curve may be underestimated",
    "formal conclusions apply only to preregistered models/repo/environment",
  ],

  // ---- hashes --------------------------------------------------------------
  hashes: {
    algorithm: "sha256",
    spec: hashEntry(specFile),
    tasks,
    hiddenTests,
    patches,
    referencePatches,
    s0Manifest,
    s0FileCount: baseline?.s0?.fileCount ?? Object.keys(baseline?.s0FileHashes ?? {}).length ?? null,
    s0FileHashesAggregate: baseline ? sha256File(path.join(HARNESS_DIR, "acceptance", "baseline.json")) : null,
    acceptance: {
      "accept.mjs": hashEntry(h("acceptance", "accept.mjs")),
      "lib.mjs": hashEntry(h("acceptance", "lib.mjs")),
      "gen-baseline.mjs": hashEntry(h("acceptance", "gen-baseline.mjs")),
      "update-baseline-hidden.mjs": hashEntry(h("acceptance", "update-baseline-hidden.mjs")),
      "calibrate.mjs": hashEntry(h("acceptance", "calibrate.mjs")),
      "build-preregistration.mjs": hashEntry(h("acceptance", "build-preregistration.mjs")),
      "baseline.json": hashEntry(h("acceptance", "baseline.json")),
      "score.mjs": hashEntry(h("score.mjs")),
      "preflight.mjs": hashEntry(h("preflight.mjs")),
    },
    t4Evidence: {
      "generate.mjs": hashEntry(h("T4-evidence", "generate.mjs")),
      "evidence-lib.mjs": hashEntry(h("T4-evidence", "evidence-lib.mjs")),
      "install-evidence.mjs": hashEntry(h("T4-evidence", "install-evidence.mjs")),
      "calibration.json": hashEntry(h("T4-evidence", "calibration.json")),
      "samples.json": hashEntry(h("T4-evidence", "samples.json")),
      bundles: t4Bundles,
    },
    overlays: {
      "arm-b/apply.mjs": hashEntry(h("overlays", "arm-b", "apply.mjs")),
      "arm-b/README.md": hashEntry(h("overlays", "arm-b", "README.md")),
    },
  },

  changeControl: {
    rule: "After the first valid run starts, any change to rubric, hidden tests or thresholds must bump specVersion and re-run everything; no selective reporting.",
    currentState: "No valid model run has occurred (P0 only, no LLM). If tasks/hidden tests/patches/acceptance/baseline change, rebuild preregistration.json and re-run P0 calibration before any model run.",
    verifiedBy: "node benchmarks/m2-harness/acceptance/build-preregistration.mjs",
  },
};

// Bytes are redundant; keep hash entries lean.
function lean(obj) {
  if (Array.isArray(obj)) return obj.map(lean);
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      out[k] = lean(v);
    }
    return out;
  }
  return obj;
}

const out = lean(prereg);
const outFile = h("preregistration.json");
writeJsonAtomic(outFile, out);
console.log(
  JSON.stringify(
    {
      ok: true,
      outFile: toPosix(outFile),
      frozenAt: out.frozenAt,
      tasks: Object.keys(out.hashes.tasks),
      p0: out.design.p0Calibration.summary,
      t4: out.t4OracleExpectations.calibrationStatus?.observed ?? null,
    },
    null,
    2
  )
);
