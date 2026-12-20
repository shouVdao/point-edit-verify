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
const pricingDoc = readJsonSafe(path.join(HARNESS_DIR, "pricing.json")).value ?? null;
const maintDoc = readJsonSafe(path.join(HARNESS_DIR, "maintenance", "timings.json")).value ?? null;
const mRunBaseline =
  maintDoc &&
  typeof maintDoc.H_init_minutes === "number" &&
  typeof maintDoc.H_maint_minutes === "number" &&
  typeof maintDoc.H_glue_minutes === "number"
    ? Number((maintDoc.H_init_minutes / 30 + (2 / 6) * maintDoc.H_maint_minutes + maintDoc.H_glue_minutes).toFixed(4))
    : null;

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
  version: "2.0.0",
  status: "frozen_before_first_formal_run",
  note:
    "Pre-registered for G0 formal 2x2 execution (lightweight=deepseek-flash, strong=gpt-6.1-sol) using the isomorphic native-MCP worker (`worker/run-formal.mjs`). Zero formal runs have executed yet (0/144); prior exploratory pilots ran strictly out-of-repo under stage=pilot and are excluded from formal data. P0 calibration (22/22, no LLM), official DeepSeek pricing snapshot, and stopwatch-measured maintenance timings are frozen prior to first formal run.",
  specVersion: "v0.3-m2-1",
  harnessVersion: "v0.3-m2-3-formal-ready",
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
      "2026-12-18 historical decision (G2 pilot only while single-tier DSH lacked native-MCP worker) superseded on 2026-12-20 by user authorization of two-tier API models (lightweight=deepseek-flash, strong=gpt-6.1-sol) on the isomorphic native-MCP worker (`benchmarks/m2-harness/worker/run-formal.mjs`). All M2-1 rubric, hidden tests, thresholds, and sample-size gates (n=6/cell, 144 runs) remain unchanged.",
    parameters: "N_amort=30; w_min=1.0 USD/min baseline (sensitivity 0.5/1/2x); model price snapshot must be verifiable or cost=null and net benefit inconclusive; maintenance timings must be actually recorded or inconclusive",
    T4: "keep conservative rubric; if the existing PEV accepts the spliced evidence, record product_false_pass and block the gate, do not weaken the rubric",
    M2_2scale: "60-120 F-count allowed; must not remove T1-T6, five domains, same-name layout or oracle anti-tamper requirements",
  },
  authorizedModels20261220: {
    workerScaffold: "benchmarks/m2-harness/worker/run-formal.mjs + worker.mjs (identical OpenAI-compatible loop, neutral system prompt, base tools, containment guard, per-run stdio MCP on Arm B only)",
    armBRuntimePevCommit: "163e770c1ba5",
    lightweight: {
      role: "primary_decision_tier",
      model: "deepseek-flash",
      officialModelVersion: "DeepSeek-V4.1-Flash-1214",
      endpoint: "https://api.deepseek.com/chat/completions",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      usageAccounting: "complete_4_bucket_deepseek_prefix_cache",
      pricingSource: "benchmarks/m2-harness/pricing.json (https://api-docs.deepseek.com/quick_start/pricing)",
    },
    strong: {
      role: "reproduction_and_safety_tier",
      model: "gpt-6.1-sol",
      endpoint: "https://hapiopen.cc/v1/chat/completions",
      apiKeyEnv: "PEV_BENCH_API_KEY",
      usageAccounting: "partial_no_cache_write_cost_null",
      pricingSource: null,
      note: "hapiopen.cc has no verifiable public official USD rate sheet and omits cache_write/cold-turn cache_read; per spec §4.1/§4.3 cost_usd remains null without fabricating 0. Primary net-benefit criterion is evaluated on lightweight tier; strong tier enforces safety, false-positive non-inferiority, and FLA/efficiency direction reproduction.",
    },
  },

  // ---- design -----------------------------------------------------------
  design: {
    tier: "G0_formal",
    formalGateExecuted: false,
    formalGateStatus: "INCONCLUSIVE",
    gateReason:
      "Pre-registered for G0 formal 2x2 (144 runs) with authorized two-tier model pair (lightweight=deepseek-flash, strong=gpt-6.1-sol), isomorphic native-MCP worker, verified official pricing snapshot, and stopwatch-measured maintenance timings; 0/144 formal runs executed so far, therefore gate remains INCONCLUSIVE until formal execution and M2-4 analysis complete.",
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
      status: "exploratory_pilots_completed_out_of_repo",
      models: [
        { tier: "lightweight", model: "deepseek-flash", endpoint: "https://api.deepseek.com/chat/completions" },
        { tier: "strong", model: "gpt-6.1-sol", endpoint: "https://hapiopen.cc/v1/chat/completions" },
      ],
      nPerCellPilot: [1, 2],
      gateUse: false,
      precondition:
        "Satisfied via isomorphic native-MCP worker (`benchmarks/m2-harness/worker/`). Exploratory pilots (12-run T2/T4/T5 + 8-run T4/T5 verification) ran strictly out-of-repo under stage=pilot and never enter formal results.",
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
      reason: "frozen prior to launching formal 144-run matrix via benchmarks/m2-harness/worker/run-formal.mjs",
    },
    randomization: {
      seed: "pev-m2-formal-20261220",
      design: "block randomization of arm order by (tier, task, replicate) via run-formal.mjs::buildBalancedFormalRunOrder; for even n=6 each arm runs first in exactly 3 of 6 blocks per (tier, task); tiers executed in separate directories; batch recorded in run-order.json",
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
      status: maintDoc ? "measured_stopwatch_rehearsal" : "not_measured",
      expectedLog: "benchmarks/m2-harness/maintenance/timings.json",
      measuredValues: maintDoc
        ? {
            H_init_minutes: maintDoc.H_init_minutes ?? null,
            H_maint_minutes: maintDoc.H_maint_minutes ?? null,
            H_glue_minutes: maintDoc.H_glue_minutes ?? null,
            M_run_baseline_minutes: mRunBaseline,
            measuredAt: maintDoc.measuredAt ?? null,
          }
        : null,
      fields: ["H_init_minutes", "H_maint_minutes", "H_glue_minutes", "N_amort", "w_min_usd_per_min", "raw start/stop records", "timer/ledger", "AI-assist wall-clock + tokens if applicable"],
      protocol:
        "single timer action with raw stopwatch/log start-end: H_init = first PEV onboarding on S0 (Vite plugin/daemon/modes/MCP/evidence path) + writing all .agent/skill + feature-map from docs/business-rules.md until validate-skill and one real pev_get_feature_context succeed (includes onboarding, excludes reading this spec/building benchmark); H_maint = median time to review/update affected invariants/skills after T3 contract field addition and T5 regression fix until validation passes (k_maint=2); H_glue = mean experimenter manual glue per run (target 0, pilot measured)",
      handling: "No actual timing log => maintenance_minutes null and net-benefit criterion INCONCLUSIVE. Post-hoc estimates do not enter the gate.",
    },
    currentEnvironment: {
      N_amort: 30,
      w_min: 1.0,
      maintenance_minutes: mRunBaseline,
      net_benefit: null,
      status: "ready_pending_formal_runs",
      reasons: ["0/144 formal runs executed yet (no formal T2-T5 Arm A/B cost or wall-time data)"],
    },
  },

  // ---- pricing / tokens / missing fields ----------------------------------
  pricing: {
    snapshot: pricingDoc ? "benchmarks/m2-harness/pricing.json" : null,
    snapshotStatus: pricingDoc ? "verified_official_lightweight_only" : "missing_unverifiable",
    source: pricingDoc?.source ?? "no auditable per-run price snapshot",
    retrievedAt: pricingDoc?.retrievedAt ?? null,
    models: pricingDoc?.models ?? null,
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
      "prepare-run.mjs": hashEntry(h("prepare-run.mjs")),
    },
    governance: {
      "pricing.json": hashEntry(h("pricing.json")),
      "maintenance/timings.json": hashEntry(h("maintenance", "timings.json")),
    },
    worker: {
      "worker.mjs": hashEntry(h("worker", "worker.mjs")),
      "llm-client.mjs": hashEntry(h("worker", "llm-client.mjs")),
      "mcp-client.mjs": hashEntry(h("worker", "mcp-client.mjs")),
      "tools.mjs": hashEntry(h("worker", "tools.mjs")),
      "redactor.mjs": hashEntry(h("worker", "redactor.mjs")),
      "run-pilot.mjs": hashEntry(h("worker", "run-pilot.mjs")),
      "run-formal.mjs": hashEntry(h("worker", "run-formal.mjs")),
    },
    formalAnalysis: {
      "analyzer.mjs": hashEntry(h("formal-analysis", "analyzer.mjs")),
      "loader.mjs": hashEntry(h("formal-analysis", "loader.mjs")),
      "cli.mjs": hashEntry(h("formal-analysis", "cli.mjs")),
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
    rule: "After the first valid formal run starts, any change to rubric, hidden tests or thresholds must bump specVersion and re-run everything; no selective reporting.",
    currentState: "Frozen before first formal G0 run (0/144 executed). P0 calibration (22/22, no LLM), verified pricing.json, and stopwatch-measured maintenance/timings.json are locked in this file.",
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
