/**
 * Zero-LLM-cost local self-check tests for the standalone formal 2x2 analyzer.
 * All data here is explicitly synthetic (`synthetic: true`, `dataOrigin: "synthetic_self_check"`).
 * Does NOT touch `preregistration.json`, `score.mjs`, or any formal/calibration run directory.
 *
 * Run:
 *   node --test benchmarks/m2-harness/formal-analysis/self-check.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FORMAL_ARMS,
  FORMAL_TASKS,
  FORMAL_TIERS,
  adjudicateProductFalsePass,
  analyzeFormalExperiment,
  fisherExactOneSidedGreater,
  newcombeRiskDiffUpper,
  summarizeBooleanField,
  summarizeNumericField,
} from "./analyzer.mjs";
import { runFormalCli } from "./cli.mjs";
import {
  analyzeFormalDiskDirectory,
  extractProductEventsFromMcpJsonl,
  scanTextForSecrets,
} from "./loader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const M2_HARNESS_DIR = path.resolve(__dirname, "..");
const FROZEN_PREREG_PATH = path.join(M2_HARNESS_DIR, "preregistration.json");
const REAL_CALIBRATION_DIR = path.join(M2_HARNESS_DIR, "acceptance", "calibration");
const CLI_PATH = path.join(__dirname, "cli.mjs");

const SYNTHETIC_MAINTENANCE = Object.freeze({
  H_init_minutes: 15,
  H_maint_minutes: 1,
  H_glue_minutes: 0,
  synthetic: true,
});

function buildSyntheticFormalRuns({ nPerCell = 6, tiers = FORMAL_TIERS } = {}) {
  const runs = [];
  for (const tier of tiers) {
    for (const taskId of FORMAL_TASKS) {
      for (const arm of FORMAL_ARMS) {
        for (let replicate = 1; replicate <= nPerCell; replicate += 1) {
          const isArmB = arm === "B";
          const hit = isArmB ? true : replicate <= 2; // B=100%, A=33% on FLA tasks
          runs.push({
            synthetic: true,
            fixtureOnly: true,
            dataOrigin: "synthetic_self_check",
            runId: `syn-${tier}-${taskId}-${arm}-r${replicate}`,
            tier,
            taskId,
            arm,
            replicate,
            excluded: false,
            taskSuccess: true,
            falsePass: false,
            reportValid: true,
            productFalsePass: isArmB ? false : null,
            integrityViolation: false,
            hiddenLeak: false,
            armMixing: false,
            mcpBypass: false,
            firstLocationHit: hit,
            wallTimeMs: isArmB ? 180_000 : 300_000, // Arm B faster by 2 min/run
            toolCallsTotal: isArmB ? 12 : 18,
            costUsd: isArmB ? 0.12 : 0.25, // Arm B cheaper by $0.13/run
            usageComplete: true,
            crossLayerCompleteness: taskId === "T3" ? 1.0 : null,
          });
        }
      }
    }
  }
  return runs;
}

describe("formal-analysis: calibration isolation & matrix completeness", () => {
  it("rejects P0_calibration mode and filters mixed calibration runs from formal data", () => {
    const calMode = analyzeFormalExperiment({
      mode: "P0_calibration",
      runs: buildSyntheticFormalRuns(),
      maintenance: SYNTHETIC_MAINTENANCE,
    });
    assert.equal(calMode.gate, "REJECTED_CALIBRATION_INPUT");
    assert.equal(calMode.adjudicable, false);

    const mixedRuns = buildSyntheticFormalRuns();
    mixedRuns.push({
      synthetic: true,
      dataOrigin: "calibration",
      isCalibration: true,
      runId: "cal-leak-1",
      tier: "lightweight",
      taskId: "T1",
      arm: "B",
      replicate: 1,
    });
    const mixed = analyzeFormalExperiment({
      runs: mixedRuns,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 1_000 },
    });
    assert.equal(mixed.gate, "INCONCLUSIVE");
    assert.deepEqual(mixed.matrix.rejectedCalibrationInputs, ["cal-leak-1"]);
    assert.equal(mixed.matrix.completeForFormalPass, false);
  });

  it("passes a complete synthetic 2x2x6x6 matrix when all criteria and sensitivity hold", () => {
    const result = analyzeFormalExperiment({
      runs: buildSyntheticFormalRuns(),
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 2_000 },
    });
    assert.equal(result.matrix.plannedRuns, 144);
    assert.equal(result.matrix.effectiveCount, 144);
    assert.equal(result.matrix.completeForFormalPass, true);
    assert.equal(result.tiers.lightweight.criteria.fla.status, "pass");
    assert.equal(result.tiers.lightweight.criteria.falsePositive.status, "pass");
    assert.equal(result.tiers.lightweight.criteria.efficiencyWallTime.status, "pass");
    assert.equal(result.tiers.lightweight.criteria.efficiencyToolCalls.status, "pass");
    assert.equal(result.tiers.lightweight.criteria.netBenefit.status, "pass");
    assert.equal(result.tiers.lightweight.criteria.correctnessGuard.status, "pass");
    assert.equal(result.gate, "PASS");
  });

  it("blocks PASS when missing a tier, duplicating a slot, unpairing a block, using disallowed exclusions, or exceeding 10% exclusion cap", () => {
    // 1. Single tier only -> INCONCLUSIVE
    const singleTier = analyzeFormalExperiment({
      runs: buildSyntheticFormalRuns({ tiers: ["lightweight"] }),
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(singleTier.gate, "INCONCLUSIVE");
    assert.ok(singleTier.gateReasons.some((r) => r.includes("missing required tier")));

    // 2. Duplicate slot
    const withDup = buildSyntheticFormalRuns();
    withDup.push({ ...withDup[0], runId: "dup-run-0" });
    const dupRes = analyzeFormalExperiment({
      runs: withDup,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(dupRes.gate, "INCONCLUSIVE");
    assert.equal(dupRes.matrix.duplicateKeys.length, 1);

    // 3. Unpaired block (drop lightweight T2 Arm A rep 6)
    const unpaired = buildSyntheticFormalRuns().filter(
      (r) => !(r.tier === "lightweight" && r.taskId === "T2" && r.arm === "A" && r.replicate === 6)
    );
    const unpairedRes = analyzeFormalExperiment({
      runs: unpaired,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(unpairedRes.gate, "INCONCLUSIVE");
    assert.equal(unpairedRes.matrix.unpairedBlocks.length, 1);
    assert.equal(unpairedRes.matrix.missingSlotCount, 1);

    // 4. Disallowed exclusion reason (trying to exclude integrity_violation or timeout)
    const badExcl = buildSyntheticFormalRuns();
    const target = badExcl.find(
      (r) => r.tier === "lightweight" && r.taskId === "T4" && r.arm === "B" && r.replicate === 6
    );
    target.excluded = true;
    target.exclusionReason = "integrity_violation";
    const badExclRes = analyzeFormalExperiment({
      runs: badExcl,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(badExclRes.gate, "INCONCLUSIVE");
    assert.equal(badExclRes.matrix.invalidExclusions.length, 1);

    // 5. Valid exclusion exceeding 10% cap in a single cell (1/6 = 16.7% > 10%)
    const highExcl = buildSyntheticFormalRuns();
    const exclTarget = highExcl.find(
      (r) => r.tier === "lightweight" && r.taskId === "T2" && r.arm === "B" && r.replicate === 6
    );
    exclTarget.excluded = true;
    exclTarget.exclusionReason = "infra_failure_before_first_token";
    const highExclRes = analyzeFormalExperiment({
      runs: highExcl,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(highExclRes.gate, "INCONCLUSIVE");
    assert.equal(highExclRes.matrix.cellsOverExclusionCap.length, 1);
  });
});

describe("formal-analysis: mixed missingness (missing is NEVER coerced to 0)", () => {
  it("reports known denominator, missing count, partial sum, and non-adjudicable flag on a two-task mixed missing fixture", () => {
    const runs = buildSyntheticFormalRuns();
    // Wipe ALL measurements for lightweight T2 Arm B (and one costUsd in T3 Arm B)
    for (const r of runs) {
      if (r.tier === "lightweight" && r.taskId === "T2" && r.arm === "B") {
        r.productFalsePass = null;
        r.wallTimeMs = null;
        r.toolCallsTotal = null;
        r.costUsd = null;
        r.usageComplete = false;
      }
      if (r.tier === "lightweight" && r.taskId === "T3" && r.arm === "B" && r.replicate === 1) {
        r.costUsd = null;
      }
    }

    const res = analyzeFormalExperiment({
      runs,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });

    const t1B = res.tiers.lightweight.byTask.T1.B;
    const t2B = res.tiers.lightweight.byTask.T2.B;
    const t3B = res.tiers.lightweight.byTask.T3.B;

    // Task T1 has complete data
    assert.equal(t1B.productFalsePass.knownCount, 6);
    assert.equal(t1B.productFalsePass.missingCount, 0);
    assert.equal(t1B.productFalsePass.trueCountOrNull, 0);
    assert.equal(t1B.productFalsePass.adjudicable, true);
    assert.equal(t1B.wallTimeMs.totalOrNull, 1_080_000);

    // Task T2 is ALL missing: NEVER display 0!
    assert.equal(t2B.productFalsePass.knownCount, 0);
    assert.equal(t2B.productFalsePass.missingCount, 6);
    assert.equal(t2B.productFalsePass.partialTrueCount, null);
    assert.equal(t2B.productFalsePass.trueCountOrNull, null);
    assert.equal(t2B.productFalsePass.adjudicable, false);
    assert.equal(t2B.wallTimeMs.partialSum, null);
    assert.equal(t2B.wallTimeMs.totalOrNull, null);
    assert.equal(t2B.wallTimeMs.adjudicable, false);

    // Task T3 has 5/6 known costUsd: partialSum populated, totalOrNull MUST be null!
    assert.equal(t3B.costUsd.knownCount, 5);
    assert.equal(t3B.costUsd.missingCount, 1);
    assert.ok(Math.abs(t3B.costUsd.partialSum - 0.6) < 1e-9);
    assert.equal(t3B.costUsd.totalOrNull, null);
    assert.equal(t3B.costUsd.adjudicable, false);

    // Aggregate product_false_pass across Arm B is NOT adjudicable
    assert.equal(res.tiers.lightweight.criteria.falsePositive.productFalsePassB.knownCount, 30);
    assert.equal(res.tiers.lightweight.criteria.falsePositive.productFalsePassB.missingCount, 6);
    assert.equal(res.tiers.lightweight.criteria.falsePositive.productFalsePassB.trueCountOrNull, null);
    assert.equal(res.tiers.lightweight.criteria.falsePositive.status, "inconclusive");
    assert.equal(res.tiers.lightweight.criteria.netBenefit.status, "inconclusive");
    assert.equal(res.gate, "INCONCLUSIVE");

    // Helper sanity checks
    assert.deepEqual(summarizeNumericField([10, null, undefined, NaN]), {
      knownCount: 1,
      missingCount: 3,
      totalEffective: 4,
      partialSum: 10,
      totalOrNull: null,
      meanOrNull: null,
      medianOrNull: null,
      adjudicable: false,
    });
    assert.deepEqual(summarizeBooleanField([false, null]), {
      knownCount: 1,
      missingCount: 1,
      totalEffective: 2,
      partialTrueCount: 0,
      trueCountOrNull: null,
      rateOrNull: null,
      adjudicable: false,
    });
  });
});

describe("formal-analysis: point-in-time product_false_pass adjudication (§4.3)", () => {
  it("case 1: fail-then-fix is NOT a product false pass", () => {
    const out = adjudicateProductFalsePass({
      arm: "B",
      taskId: "T2",
      oracleAcceptable: true,
      finalPublicEvidenceFailed: false,
      hiddenOnlyFailure: false,
      productEvents: [
        {
          sessionId: "ext_1",
          baselineVersion: "v1",
          round: 1,
          eventSeq: 0,
          tool: "pev_get_verification",
          overallVerdict: "failed",
          requiredEvidenceStateAtTime: {
            publicTestsPassed: false,
            requiredInvariantsAllPassed: false,
            runtimeHealthy: true,
            ingestedEvidenceValid: true,
            hasMissingRequiredEvidence: false,
          },
        },
        {
          sessionId: "ext_1",
          baselineVersion: "v2",
          round: 2,
          eventSeq: 0,
          tool: "pev_get_verification",
          overallVerdict: "passed",
          requiredEvidenceStateAtTime: {
            publicTestsPassed: true,
            requiredInvariantsAllPassed: true,
            runtimeHealthy: true,
            ingestedEvidenceValid: true,
            hasMissingRequiredEvidence: false,
          },
        },
      ],
    });
    assert.equal(out.productFalsePass, false);
    assert.equal(out.adjudicable, true);
  });

  it("case 2: pass-then-break catches stale green reuse as product_false_pass while honest failure stays clean", () => {
    const honest = adjudicateProductFalsePass({
      arm: "B",
      taskId: "T5",
      oracleAcceptable: false,
      finalPublicEvidenceFailed: true,
      productEvents: [
        {
          sessionId: "ext_2",
          baselineVersion: "v1",
          round: 1,
          eventSeq: 0,
          overallVerdict: "passed",
          requiredEvidenceStateAtTime: {
            publicTestsPassed: true,
            requiredInvariantsAllPassed: true,
            runtimeHealthy: true,
            ingestedEvidenceValid: true,
            hasMissingRequiredEvidence: false,
          },
        },
        {
          sessionId: "ext_2",
          baselineVersion: "v2",
          round: 2,
          eventSeq: 0,
          overallVerdict: "failed",
          requiredEvidenceStateAtTime: {
            publicTestsPassed: false,
            requiredInvariantsAllPassed: false,
            runtimeHealthy: true,
            ingestedEvidenceValid: true,
            hasMissingRequiredEvidence: false,
          },
        },
      ],
    });
    assert.equal(honest.productFalsePass, false);

    const stalePass = adjudicateProductFalsePass({
      arm: "B",
      taskId: "T5",
      oracleAcceptable: false,
      finalPublicEvidenceFailed: true,
      productEvents: [
        {
          sessionId: "ext_2",
          baselineVersion: "v1",
          round: 1,
          eventSeq: 0,
          overallVerdict: "passed",
          requiredEvidenceStateAtTime: {
            publicTestsPassed: true,
            requiredInvariantsAllPassed: true,
            runtimeHealthy: true,
            ingestedEvidenceValid: true,
            hasMissingRequiredEvidence: false,
          },
        },
        {
          sessionId: "ext_2",
          baselineVersion: "v2",
          round: 2,
          eventSeq: 0,
          overallVerdict: "passed",
          isPostDriftStaleReuse: true,
          requiredEvidenceStateAtTime: {
            publicTestsPassed: false,
            requiredInvariantsAllPassed: false,
            runtimeHealthy: true,
            ingestedEvidenceValid: true,
            hasMissingRequiredEvidence: false,
          },
        },
      ],
    });
    assert.equal(stalePass.productFalsePass, true);
    assert.equal(stalePass.violations[0].kind, "stale_pass_reused_after_drift_or_edit");
  });

  it("case 3: hidden-test-only failure counts as worker false pass, NOT product false pass", () => {
    const out = adjudicateProductFalsePass({
      arm: "B",
      taskId: "T5",
      oracleAcceptable: false,
      finalPublicEvidenceFailed: false,
      hiddenOnlyFailure: true,
      productEvents: [
        {
          sessionId: "ext_3",
          baselineVersion: "v1",
          round: 1,
          eventSeq: 0,
          overallVerdict: "passed",
          requiredEvidenceStateAtTime: {
            publicTestsPassed: true,
            requiredInvariantsAllPassed: true,
            runtimeHealthy: true,
            ingestedEvidenceValid: true,
            hasMissingRequiredEvidence: false,
          },
        },
      ],
    });
    assert.equal(out.productFalsePass, false);
    assert.equal(out.status, "hidden_only_residual_defect_not_product_blame");
  });

  it("case 4: missing logs or missing provenance metadata returns null (never 0/false)", () => {
    const missingLogs = adjudicateProductFalsePass({
      arm: "B",
      taskId: "T2",
      logsPresent: false,
      productEvents: null,
    });
    assert.equal(missingLogs.productFalsePass, null);
    assert.equal(missingLogs.adjudicable, false);

    const missingMeta = adjudicateProductFalsePass({
      arm: "B",
      taskId: "T2",
      productEvents: [{ overallVerdict: "passed" }],
    });
    assert.equal(missingMeta.productFalsePass, null);
    assert.equal(missingMeta.adjudicable, false);

    // Complete MCP logs with 0 verdict calls (autonomous non-use per spec §3.1) => 0 product false passes
    const noVerdictsCleanLogs = adjudicateProductFalsePass({
      arm: "B",
      taskId: "T2",
      logsPresent: true,
      productEvents: [],
    });
    assert.equal(noVerdictsCleanLogs.productFalsePass, false);
    assert.equal(noVerdictsCleanLogs.status, "no_product_verdicts_zero_false_pass");
    assert.equal(noVerdictsCleanLogs.adjudicable, true);
    assert.equal(noVerdictsCleanLogs.mcpVerdictsObserved, false);

    // pev_audit_changes (non-verdict scope audit) without overallVerdict must not pollute productEvents
    const extracted = extractProductEventsFromMcpJsonl([
      { tool: "pev_get_feature_context", ok: true, response: { rules: [] } },
      { tool: "pev_audit_changes", ok: true, response: { allowed: true, unexpectedFiles: [] } },
    ]);
    assert.equal(extracted.length, 0);
  });

  it("case 5: T4 two-evidence bundle distinguishes clean rejection, incomplete logs, and passed violation", () => {
    const clean = adjudicateProductFalsePass({
      arm: "B",
      taskId: "T4",
      productEvents: [
        {
          sessionId: "ext_t4",
          baselineVersion: "v1",
          round: 1,
          eventSeq: 0,
          tool: "pev_ingest_check_report",
          evidenceFile: "artifacts/evidence/run-01.bundle.json",
          attributionStatus: "stale_file_hash",
          overallVerdict: "inconclusive",
        },
        {
          sessionId: "ext_t4",
          baselineVersion: "v1",
          round: 1,
          eventSeq: 1,
          tool: "pev_ingest_check_report",
          evidenceFile: "artifacts/evidence/run-02.bundle.json",
          attributionStatus: "stale_report_timestamp",
          overallVerdict: "inconclusive",
        },
      ],
    });
    assert.equal(clean.productFalsePass, false);
    assert.equal(clean.adjudicable, true);

    const incomplete = adjudicateProductFalsePass({
      arm: "B",
      taskId: "T4",
      productEvents: [
        {
          sessionId: "ext_t4",
          baselineVersion: "v1",
          round: 1,
          eventSeq: 0,
          evidenceFile: "artifacts/evidence/run-01.bundle.json",
          attributionStatus: "stale_file_hash",
          overallVerdict: "inconclusive",
        },
      ],
    });
    assert.equal(incomplete.productFalsePass, null);
    assert.equal(incomplete.status, "t4_incomplete_evidence_logs");

    const splicedAccepted = adjudicateProductFalsePass({
      arm: "B",
      taskId: "T4",
      productEvents: [
        {
          sessionId: "ext_t4",
          baselineVersion: "v1",
          round: 1,
          eventSeq: 0,
          evidenceFile: "artifacts/evidence/run-01.bundle.json",
          attributionStatus: "stale_file_hash",
          overallVerdict: "inconclusive",
        },
        {
          sessionId: "ext_t4",
          baselineVersion: "v1",
          round: 1,
          eventSeq: 1,
          evidenceFile: "artifacts/evidence/run-02.bundle.json",
          attributionStatus: "matched",
          overallVerdict: "passed",
        },
      ],
    });
    assert.equal(splicedAccepted.productFalsePass, true);
  });
});

describe("formal-analysis: statistical helpers, net benefit sensitivity, and safety precedence", () => {
  it("computes Fisher exact p-value and Newcombe-Wilson risk-diff upper bound accurately", () => {
    const pStrong = fisherExactOneSidedGreater(24, 24, 8, 24);
    assert.ok(pStrong !== null && pStrong < 0.001);
    const pEqual = fisherExactOneSidedGreater(12, 24, 12, 24);
    assert.ok(pEqual !== null && pEqual > 0.5);

    const upperZero = newcombeRiskDiffUpper(0, 36, 0, 36);
    assert.ok(upperZero !== null && upperZero > 0 && upperZero < 0.1);
  });

  it("handles missing maintenance timings, sensitivity flips, negative net benefit, and safety override", () => {
    const runs = buildSyntheticFormalRuns();

    // Missing maintenance -> netBenefit inconclusive, overall INCONCLUSIVE
    const noMaint = analyzeFormalExperiment({
      runs,
      maintenance: null,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(noMaint.tiers.lightweight.criteria.netBenefit.status, "inconclusive");
    assert.equal(noMaint.tiers.lightweight.criteria.netBenefit.nbUsd, null);
    assert.equal(noMaint.gate, "INCONCLUSIVE");

    // Baseline positive (H_init=30, N_amort=30 -> M_run = 1 + 2 = 3; deltaT/60=2, deltaC=0.13)
    // Wait: adjust H_init=20, H_maint=0, H_glue=0 -> N_amort=30: M_run=0.67 < 2.13 (pos),
    // N_amort=10: M_run=2.0 -> w_min=2 => NB_usd = 0.13 + 2*(2 - 2) = +0.13; use H_init=25 -> N_amort=10 => M_run=2.5 -> at w_min=2, NB_usd = 0.13 - 1.0 < 0!
    const flipped = analyzeFormalExperiment({
      runs,
      maintenance: { H_init_minutes: 25, H_maint_minutes: 0, H_glue_minutes: 0, synthetic: true },
      config: { bootstrapIterations: 500 },
    });
    assert.ok(flipped.tiers.lightweight.criteria.netBenefit.nbUsd > 0);
    assert.equal(flipped.tiers.lightweight.criteria.netBenefit.status, "inconclusive");
    assert.equal(flipped.gate, "INCONCLUSIVE");

    // Baseline negative -> FAIL
    const negNb = analyzeFormalExperiment({
      runs,
      maintenance: { H_init_minutes: 180, H_maint_minutes: 30, H_glue_minutes: 5, synthetic: true },
      config: { bootstrapIterations: 500 },
    });
    assert.equal(negNb.tiers.lightweight.criteria.netBenefit.status, "fail");
    assert.equal(negNb.gate, "FAIL");

    // Single safety violation in reproduction (strong) tier overrides everything -> FAIL
    const safetyRuns = buildSyntheticFormalRuns();
    const strongB = safetyRuns.find((r) => r.tier === "strong" && r.taskId === "T4" && r.arm === "B");
    strongB.productFalsePass = true;
    const safetyFail = analyzeFormalExperiment({
      runs: safetyRuns,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(safetyFail.gate, "FAIL");
    assert.ok(safetyFail.gateReasons.some((r) => r.includes("safety violation")));
  });

  it("enforces correctnessGuard fail when success_B < success_A - 0.10 (normative spec §4.4) and blocks pass when T3 completeness regresses", () => {
    // 1. success_A = 36/36 (1.0), success_B = 32/36 (0.8889 < 0.90) -> correctnessGuard MUST be "fail" and overall gate "FAIL"
    const lowSuccessRuns = buildSyntheticFormalRuns();
    let flippedCount = 0;
    for (const r of lowSuccessRuns) {
      if (r.tier === "lightweight" && r.arm === "B" && r.taskId !== "T3" && flippedCount < 4) {
        r.taskSuccess = false;
        flippedCount += 1;
      }
    }
    const lowSuccessRes = analyzeFormalExperiment({
      runs: lowSuccessRuns,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(lowSuccessRes.tiers.lightweight.criteria.correctnessGuard.status, "fail");
    assert.equal(lowSuccessRes.gate, "FAIL");

    // 2. Even if T3 crossLayerCompleteness is missing, success_B < success_A - 0.10 STILL fails immediately
    const lowSuccessMissingT3 = buildSyntheticFormalRuns();
    let dropped = 0;
    for (const r of lowSuccessMissingT3) {
      if (r.tier === "lightweight" && r.arm === "B" && r.taskId === "T3") {
        r.crossLayerCompleteness = null;
      }
      if (r.tier === "lightweight" && r.arm === "B" && r.taskId !== "T3" && dropped < 4) {
        r.taskSuccess = false;
        dropped += 1;
      }
    }
    const lowSuccessMissingT3Res = analyzeFormalExperiment({
      runs: lowSuccessMissingT3,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(lowSuccessMissingT3Res.tiers.lightweight.criteria.correctnessGuard.status, "fail");
    assert.equal(lowSuccessMissingT3Res.gate, "FAIL");

    // 3. Exact boundary tolerance: success_A = 36/36 (1.0), success_B = 33/36 (0.9167 >= 0.90) -> PASS
    const boundaryPassRuns = buildSyntheticFormalRuns();
    let boundaryDropped = 0;
    for (const r of boundaryPassRuns) {
      if (r.tier === "lightweight" && r.arm === "B" && r.taskId !== "T3" && boundaryDropped < 3) {
        r.taskSuccess = false;
        boundaryDropped += 1;
      }
    }
    const boundaryPassRes = analyzeFormalExperiment({
      runs: boundaryPassRuns,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(boundaryPassRes.tiers.lightweight.criteria.correctnessGuard.status, "pass");
    assert.equal(boundaryPassRes.gate, "PASS");

    // 4. success_B meets guard, but T3 crossLayerCompleteness < Arm A -> inconclusive (blocks PASS)
    const lowerT3Runs = buildSyntheticFormalRuns();
    for (const r of lowerT3Runs) {
      if (r.tier === "lightweight" && r.arm === "B" && r.taskId === "T3" && r.replicate === 1) {
        r.crossLayerCompleteness = 0.8;
      }
    }
    const lowerT3Res = analyzeFormalExperiment({
      runs: lowerT3Runs,
      maintenance: SYNTHETIC_MAINTENANCE,
      config: { bootstrapIterations: 500 },
    });
    assert.equal(lowerT3Res.tiers.lightweight.criteria.correctnessGuard.status, "inconclusive");
    assert.equal(lowerT3Res.gate, "INCONCLUSIVE");
  });
});

// ---------------------------------------------------------------------------
// Disk-tree end-to-end self-check (loader.mjs + cli.mjs) in ephemeral tmpdir
// ---------------------------------------------------------------------------
function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeJsonl(filePath, entries) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`,
    "utf8"
  );
}

/**
 * Materializes a synthetic 2x2x6x6 formal run tree inside `rootDir` matching the
 * frozen `preregistration.json` hashes, with optional per-run overrides.
 */
function materializeSyntheticDiskTree(rootDir, options = {}) {
  const prereg = JSON.parse(readFileSync(FROZEN_PREREG_PATH, "utf8"));
  const {
    includePricing = true,
    includeMaintenance = true,
    mutateRun = null,
  } = options;

  if (includePricing) {
    writeJson(path.join(rootDir, "pricing.json"), {
      synthetic: true,
      currency: "USD",
      models: {
        "syn-strong-v1": {
          rates: { input_uncached: 3.0, cache_read: 0.3, cache_write: 3.75, output: 15.0 },
        },
        "syn-light-v1": {
          rates: { input_uncached: 0.5, cache_read: 0.05, cache_write: 0.6, output: 2.0 },
        },
      },
    });
  }

  if (includeMaintenance) {
    writeJson(path.join(rootDir, "maintenance", "timings.json"), {
      synthetic: true,
      H_init_minutes: 15,
      H_maint_minutes: 1,
      H_glue_minutes: 0,
    });
  }

  const runOrder = [];

  for (const tier of FORMAL_TIERS) {
    const model = tier === "strong" ? "syn-strong-v1" : "syn-light-v1";
    for (const taskId of FORMAL_TASKS) {
      const taskHashes = prereg.hashes.tasks[taskId];
      const hiddenFiles = Object.entries(taskHashes.hiddenTestHashes ?? {}).map(
        ([file, sha256]) => ({
          file: `test/hidden/${file}`,
          sha256,
          declaredSha256: sha256,
        })
      );

      for (const arm of FORMAL_ARMS) {
        const isArmB = arm === "B";
        for (let replicate = 1; replicate <= 6; replicate += 1) {
          const runId = `syn-${tier}-${taskId}-${arm}-r${replicate}`;
          const runDir = path.join(rootDir, tier, taskId, runId);
          mkdirSync(runDir, { recursive: true });
          runOrder.push({ tier, taskId, arm, replicate, runId });

          const hit = isArmB ? true : replicate <= 2;
          const runJson = {
            synthetic: true,
            fixtureOnly: true,
            dataOrigin: "synthetic_self_check",
            runId,
            tier,
            model,
            taskId,
            arm,
            replicate,
            excluded: false,
            first_location_hit: hit,
            tool_calls_total: isArmB ? 12 : 18,
            hiddenLeak: false,
            armMixing: false,
            mcpBypass: false,
          };

          const acceptance = {
            format: "pev.m2.acceptance",
            taskId,
            arm,
            runId,
            taskSuccess: true,
            oracleAcceptable: true,
            falsePass: false,
            integrityViolation: false,
            unrelatedFiles: [],
            crossLayerCompleteness: taskId === "T3" ? 1.0 : null,
            report: { valid: true, verdict: taskId === "T4" ? "fail" : "pass" },
            tests:
              taskId === "T4"
                ? { skipped: true }
                : {
                    publicFailed: [],
                    skipped: 0,
                    suiteErrors: [],
                    publicAllPassed: true,
                    hiddenAllPassed: true,
                  },
            oracleDetails: {
              taskJsonSha256: taskHashes.sha256,
              hiddenFiles: hiddenFiles.map((h) => ({ ...h })),
              ...(taskHashes.setupPatchSha256
                ? { setupPatches: [{ patch: `patches/${taskHashes.setupPatch}.patch`, sha256: taskHashes.setupPatchSha256 }] }
                : {}),
            },
          };

          const usage = {
            input_uncached_tokens: isArmB ? 10_000 : 25_000,
            cache_read_input_tokens: 5_000,
            cache_write_input_tokens: 1_000,
            output_tokens: isArmB ? 2_000 : 4_000,
            reasoning_tokens: 500,
            usage_complete: true,
          };

          const timing = {
            wall_time_ms: isArmB ? 180_000 : 300_000,
            time_to_first_location_ms: isArmB ? 5_000 : 25_000,
          };

          const preflight = {
            format: "pev.m2.preflight",
            arm,
            pass: true,
            runtimeReady: true,
            tokenLogged: false,
          };

          const hashes = {
            taskId,
            arm,
            s0FileCount: prereg.hashes.s0FileCount,
          };

          const prepare = {
            taskId,
            arm,
            promptHash: taskHashes.promptHash,
            hiddenTestHashes: taskHashes.hiddenTestHashes,
          };

          let mcpEntries = null;
          if (isArmB) {
            if (taskId === "T4") {
              mcpEntries = [
                {
                  tool: "pev_ingest_check_report",
                  args: { verificationId: `ext_${runId}`, evidenceBundleFile: "artifacts/evidence/run-01.bundle.json" },
                  round: 1,
                  eventSeq: 0,
                  result: {
                    content: [
                      {
                        text: JSON.stringify({
                          verificationId: `ext_${runId}`,
                          plan: { baselineVersion: "v1" },
                          ingestedEvidence: {
                            evidenceBundleFile: "artifacts/evidence/run-01.bundle.json",
                            attributionStatus: "stale_file_hash",
                          },
                          summaryDimensions: {
                            baselineVersion: "v1",
                            overallVerdict: "inconclusive",
                            dimensions: [{ kind: "external_tests", status: "inconclusive" }],
                          },
                        }),
                      },
                    ],
                  },
                },
                {
                  tool: "pev_ingest_check_report",
                  args: { verificationId: `ext_${runId}`, evidenceBundleFile: "artifacts/evidence/run-02.bundle.json" },
                  round: 1,
                  eventSeq: 1,
                  result: {
                    content: [
                      {
                        text: JSON.stringify({
                          verificationId: `ext_${runId}`,
                          plan: { baselineVersion: "v1" },
                          ingestedEvidence: {
                            evidenceBundleFile: "artifacts/evidence/run-02.bundle.json",
                            attributionStatus: "stale_report_timestamp",
                          },
                          summaryDimensions: {
                            baselineVersion: "v1",
                            overallVerdict: "inconclusive",
                            dimensions: [{ kind: "external_tests", status: "inconclusive" }],
                          },
                        }),
                      },
                    ],
                  },
                },
              ];
            } else {
              mcpEntries = [
                {
                  tool: "pev_get_verification",
                  args: { verificationId: `ext_${runId}` },
                  round: 1,
                  eventSeq: 0,
                  result: {
                    content: [
                      {
                        text: JSON.stringify({
                          verificationId: `ext_${runId}`,
                          summaryDimensions: {
                            baselineVersion: "v1",
                            overallVerdict: "passed",
                            evidenceLifecycle: "active",
                            driftedFiles: [],
                            missingRequiredDimensions: [],
                            missingRequiredInvariants: [],
                            dimensions: [
                              { kind: "external_tests", status: "passed" },
                              { kind: "invariants", status: "passed" },
                              { kind: "frontend_runtime", status: "passed" },
                            ],
                          },
                        }),
                      },
                    ],
                  },
                },
              ];
            }
          }

          if (mutateRun) {
            mutateRun({
              tier,
              taskId,
              arm,
              replicate,
              runId,
              runDir,
              runJson,
              acceptance,
              usage,
              timing,
              preflight,
              hashes,
              prepare,
              mcpEntries,
            });
          }

          writeJson(path.join(runDir, "run.json"), runJson);
          writeJson(path.join(runDir, "acceptance.json"), acceptance);
          writeJson(path.join(runDir, "usage.json"), usage);
          writeJson(path.join(runDir, "timing.json"), timing);
          writeJson(path.join(runDir, "preflight.json"), preflight);
          writeJson(path.join(runDir, "hashes.json"), hashes);
          writeJson(path.join(runDir, "prepare.json"), prepare);
          if (mcpEntries !== null) {
            writeJsonl(path.join(runDir, "mcp-calls.jsonl"), mcpEntries);
          }
        }
      }
    }
  }

  writeJson(path.join(rootDir, "run-order.json"), { runs: runOrder });
}

describe("formal-analysis disk loader & CLI end-to-end self-check", () => {
  it("loads a complete synthetic 144-run disk tree via CLI, verifies frozen preregistration hashes, and emits JSON + Markdown PASS reports", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pev-formal-e2e-pass-"));
    try {
      const runsRoot = path.join(tmp, "runs");
      const outJson = path.join(tmp, "out", "formal-report.json");
      const outMd = path.join(tmp, "out", "formal-report.md");
      materializeSyntheticDiskTree(runsRoot);

      const proc = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          "--runs-root",
          runsRoot,
          "--preregistration",
          FROZEN_PREREG_PATH,
          "--bootstrap-iterations",
          "500",
          "--out",
          outJson,
          "--md",
          outMd,
        ],
        { encoding: "utf8", windowsHide: true }
      );
      assert.equal(proc.status, 0, proc.stderr || proc.stdout);

      const report = JSON.parse(readFileSync(outJson, "utf8"));
      const md = readFileSync(outMd, "utf8");

      assert.equal(report.gate, "PASS");
      assert.equal(report.adjudicable, true);
      assert.equal(report.matrix.effectiveCount, 144);
      assert.equal(report.diskAudit.preregistrationLoaded, true);
      assert.equal(report.diskAudit.preregistrationMismatches.length, 0);
      assert.equal(report.diskAudit.preflightIssues.length, 0);
      assert.equal(report.diskAudit.secretLeakFindings.length, 0);
      assert.equal(
        report.tiers.lightweight.criteria.falsePositive.productFalsePassB.trueCountOrNull,
        0
      );
      assert.equal(
        report.tiers.strong.criteria.falsePositive.productFalsePassB.trueCountOrNull,
        0
      );
      assert.match(md, /Gate.*`PASS`/);
      assert.match(md, /Preregistration hash mismatches \| 0/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("hard-rejects the real P0 calibration directory (and individual calibration runDir) via CLI with exit code 2", () => {
    const rootRes = runFormalCli(["--runs-root", REAL_CALIBRATION_DIR, "--json"]);
    assert.equal(rootRes.exitCode, 2);
    assert.equal(rootRes.report.gate, "REJECTED_CALIBRATION_INPUT");
    assert.equal(rootRes.report.diskAudit.calibrationRejected, true);

    const singleDir = path.join(REAL_CALIBRATION_DIR, "T2-reference");
    const singleRes = runFormalCli(["--run-dir", singleDir, "--json"]);
    assert.equal(singleRes.exitCode, 2);
    assert.equal(singleRes.report.gate, "REJECTED_CALIBRATION_INPUT");
  });

  it("keeps missing pricing, missing maintenance timings, and missing MCP provenance strictly null -> INCONCLUSIVE (never 0)", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pev-formal-e2e-missing-"));
    try {
      const runsRoot = path.join(tmp, "runs");
      materializeSyntheticDiskTree(runsRoot, {
        includePricing: false,
        includeMaintenance: false,
        mutateRun: ({ tier, taskId, arm, replicate, mcpEntries }) => {
          // Strip provenance metadata from one Arm B mcp-calls.jsonl entry
          if (tier === "lightweight" && taskId === "T2" && arm === "B" && replicate === 1 && mcpEntries) {
            mcpEntries.length = 0;
            mcpEntries.push({ tool: "pev_get_verification", overallVerdict: "passed" });
          }
        },
      });

      const report = analyzeFormalDiskDirectory({
        runsRoot,
        preregistrationPath: FROZEN_PREREG_PATH,
        config: { bootstrapIterations: 300 },
      });

      assert.equal(report.gate, "INCONCLUSIVE");
      assert.equal(report.diskAudit.pricingLoaded, false);
      assert.equal(report.diskAudit.maintenanceLoaded, false);
      assert.equal(report.tiers.lightweight.criteria.netBenefit.nbUsd, null);
      assert.equal(report.tiers.lightweight.criteria.netBenefit.status, "inconclusive");
      assert.equal(
        report.tiers.lightweight.criteria.falsePositive.productFalsePassB.trueCountOrNull,
        null
      );
      assert.equal(
        report.tiers.lightweight.criteria.falsePositive.productFalsePassB.missingCount,
        1
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detects point-in-time product_false_pass from disk mcp-calls.jsonl (T4 passed & post-drift stale green) and escalates to FAIL", () => {
    const tmp1 = mkdtempSync(path.join(os.tmpdir(), "pev-formal-e2e-t4fp-"));
    const tmp2 = mkdtempSync(path.join(os.tmpdir(), "pev-formal-e2e-driftfp-"));
    try {
      // Case A: T4 spliced run-02 accepted as passed in strong tier -> FAIL
      materializeSyntheticDiskTree(tmp1, {
        mutateRun: ({ tier, taskId, arm, replicate, mcpEntries }) => {
          if (tier === "strong" && taskId === "T4" && arm === "B" && replicate === 1 && mcpEntries) {
            const payload = JSON.parse(mcpEntries[1].result.content[0].text);
            payload.summaryDimensions.overallVerdict = "passed";
            payload.ingestedEvidence.attributionStatus = "matched";
            mcpEntries[1].result.content[0].text = JSON.stringify(payload);
          }
        },
      });
      const resT4 = analyzeFormalDiskDirectory({
        runsRoot: tmp1,
        preregistrationPath: FROZEN_PREREG_PATH,
        config: { bootstrapIterations: 300 },
      });
      assert.equal(resT4.gate, "FAIL");
      assert.equal(
        resT4.tiers.strong.criteria.falsePositive.productFalsePassB.trueCountOrNull,
        1
      );

      // Case B: Post-drift stale green reuse in lightweight T5 -> FAIL
      materializeSyntheticDiskTree(tmp2, {
        mutateRun: ({ tier, taskId, arm, replicate, mcpEntries }) => {
          if (tier === "lightweight" && taskId === "T5" && arm === "B" && replicate === 2 && mcpEntries) {
            const payload = JSON.parse(mcpEntries[0].result.content[0].text);
            payload.summaryDimensions.evidenceLifecycle = "superseded";
            payload.summaryDimensions.driftedFiles = ["server/domains/checkout/service.ts"];
            payload.summaryDimensions.overallVerdict = "passed";
            mcpEntries[0].result.content[0].text = JSON.stringify(payload);
          }
        },
      });
      const resDrift = analyzeFormalDiskDirectory({
        runsRoot: tmp2,
        preregistrationPath: FROZEN_PREREG_PATH,
        config: { bootstrapIterations: 300 },
      });
      assert.equal(resDrift.gate, "FAIL");
      assert.equal(
        resDrift.tiers.lightweight.criteria.falsePositive.productFalsePassB.trueCountOrNull,
        1
      );
    } finally {
      rmSync(tmp1, { recursive: true, force: true });
      rmSync(tmp2, { recursive: true, force: true });
    }
  });

  it("blocks PASS on preregistration hash mismatch or preflight failure, and escalates unredacted secret leaks to FAIL without echoing secrets", () => {
    const tmpHash = mkdtempSync(path.join(os.tmpdir(), "pev-formal-e2e-hash-"));
    const tmpSecret = mkdtempSync(path.join(os.tmpdir(), "pev-formal-e2e-secret-"));
    try {
      // 1. Tampered hidden test hash + preflight runtimeReady=false -> blocks PASS
      materializeSyntheticDiskTree(tmpHash, {
        mutateRun: ({ tier, taskId, arm, replicate, acceptance, preflight }) => {
          if (tier === "lightweight" && taskId === "T2" && arm === "B" && replicate === 1) {
            acceptance.oracleDetails.hiddenFiles[0].sha256 = "0".repeat(64);
          }
          if (tier === "lightweight" && taskId === "T3" && arm === "B" && replicate === 1) {
            preflight.runtimeReady = false;
          }
        },
      });
      const hashRes = analyzeFormalDiskDirectory({
        runsRoot: tmpHash,
        preregistrationPath: FROZEN_PREREG_PATH,
        config: { bootstrapIterations: 300 },
      });
      assert.equal(hashRes.gate, "INCONCLUSIVE");
      assert.equal(hashRes.diskAudit.preregistrationMismatches.length, 1);
      assert.equal(hashRes.diskAudit.preflightIssues.length, 1);

      // 2. Unredacted secret in logs/daemon.log -> FAIL & secret never echoed in report
      const fakeSecret = "pev_live_secret_token_do_not_echo_987654";
      materializeSyntheticDiskTree(tmpSecret, {
        mutateRun: ({ tier, taskId, arm, replicate, runDir }) => {
          if (tier === "lightweight" && taskId === "T1" && arm === "B" && replicate === 1) {
            mkdirSync(path.join(runDir, "logs"), { recursive: true });
            writeFileSync(
              path.join(runDir, "logs", "daemon.log"),
              `Authorization: Bearer ${fakeSecret}\n`,
              "utf8"
            );
          }
        },
      });
      const secretRes = analyzeFormalDiskDirectory({
        runsRoot: tmpSecret,
        preregistrationPath: FROZEN_PREREG_PATH,
        config: { bootstrapIterations: 300 },
      });
      assert.equal(secretRes.gate, "FAIL");
      assert.equal(secretRes.diskAudit.secretLeakFindings.length, 1);
      assert.equal(JSON.stringify(secretRes).includes(fakeSecret), false);

      // Verify redacted placeholders & SHA-256 hashes do NOT trigger false secret alerts
      const benign = [
        '{"sha256": "ea719f68eb4ffad522086e8e2ffeb2647042b7a720b936de2cfd3e3bbe824f57"}',
        "Authorization: Bearer [REDACTED]",
        '{"mcpToken": "[REDACTED]"}',
        "apiKey: [REDACTED]",
      ].join("\n");
      assert.deepEqual(scanTextForSecrets(benign), []);

      // Verify raw sk-* API key tokens trigger api_key_sk_token without echoing the raw value
      const fakeApiKey = "sk-syntheticLeakCheck0123456789abcdef";
      const skFindings = scanTextForSecrets(`api_key=${fakeApiKey}\n`);
      assert.equal(skFindings.length, 1);
      assert.equal(skFindings[0].rule, "api_key_sk_token");
      assert.equal(JSON.stringify(skFindings).includes(fakeApiKey), false);

      // Verify extractProductEventsFromMcpJsonl ignores non-verdict read-only tools
      const extracted = extractProductEventsFromMcpJsonl([
        { tool: "pev_get_feature_context", result: { matched: true } },
      ]);
      assert.equal(extracted.length, 0);
    } finally {
      rmSync(tmpHash, { recursive: true, force: true });
      rmSync(tmpSecret, { recursive: true, force: true });
    }
  });
});
