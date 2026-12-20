/**
 * Zero-LLM-cost local self-check tests for the standalone formal 2x2 analyzer.
 * All data here is explicitly synthetic (`synthetic: true`, `dataOrigin: "synthetic_self_check"`).
 * Does NOT touch `preregistration.json`, `score.mjs`, or any formal/calibration run directory.
 *
 * Run:
 *   node --test benchmarks/m2-harness/formal-analysis/self-check.test.mjs
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
