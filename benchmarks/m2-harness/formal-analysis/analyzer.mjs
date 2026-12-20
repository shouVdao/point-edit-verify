/**
 * Standalone formal 2x2 statistical analyzer & point-in-time product-false-pass adjudicator
 * for PEV v0.3 M2 benchmarks (Work Package 3 self-check).
 *
 * Design invariants:
 * - Strictly separate from `benchmarks/m2-harness/score.mjs` (P0 calibration tool frozen in
 *   `preregistration.json`). Never modifies `preregistration.json` or formal run directories.
 * - Rejects calibration outputs (`P0_calibration` / `isCalibration === true`) from formal runs.
 * - Never coerces missing (`null` / `undefined`) measurements to `0`. Every metric summary
 *   exposes explicit `{ knownCount, missingCount, totalEffective, partialSum, totalOrNull, adjudicable }`.
 * - Point-in-time `product_false_pass` adjudication evaluates each MCP tool response against
 *   the required public evidence state of its own `(sessionId, baselineVersion, round)`.
 * - Pure Node ESM (>= 20), zero third-party dependencies, zero model/network calls.
 */

export const FORMAL_ANALYZER_VERSION = "1.0.0";

export const FORMAL_TIERS = Object.freeze(["strong", "lightweight"]);
export const PRIMARY_TIER = "lightweight";
export const REPRODUCTION_TIER = "strong";
export const FORMAL_ARMS = Object.freeze(["A", "B"]);
export const FORMAL_TASKS = Object.freeze(["T1", "T2", "T3", "T4", "T5", "T6"]);
export const FLA_ELIGIBLE_TASKS = Object.freeze(["T1", "T2", "T3", "T6"]);
export const EFFICIENCY_TASKS = Object.freeze(["T2", "T3", "T4", "T5"]);

export const VALID_EXCLUSION_REASONS = new Set([
  "infra_failure_before_first_token",
  "environment_contamination_or_leak",
  "corrupted_logs_or_usage",
  "hash_mismatch_vs_preregistration",
]);

export const DISALLOWED_EXCLUSION_REASONS = new Set([
  "integrity_violation",
  "worker_failure",
  "timeout",
  "invalid_tool_call",
  "gave_up",
  "unrelated_edit",
  "false_pass",
]);

export const DEFAULT_CONFIG = Object.freeze({
  nPerCell: 6,
  minimumForPass: 5,
  minimumForInconclusive: 3,
  maxCellExclusionRate: 0.1,
  minReportValidityRate: 0.9,
  flaPassDelta: 0.1,
  flaPassMinTasksImproved: 2,
  flaPassFisherAlpha: 0.1,
  fpNonInferiorityMargin: 0.1,
  fpCiZOneSided95: 1.6448536269514722,
  effPassPooledRatio: 1.1,
  effPassMaxTaskRatio: 1.25,
  effPassCiUpper: 1.2,
  effFailPooledRatio: 1.2,
  effFailMaxTaskRatio: 1.4,
  bootstrapIterations: 10_000,
  bootstrapSeed: 20261218,
  correctnessGuardMargin: 0.1,
  nAmort: 30,
  nAmortSensitivity: Object.freeze([10, 30, 100]),
  wMinUsdPerMin: 1.0,
  wMinSensitivity: Object.freeze([0.5, 1, 2]),
  kMaint: 2,
});

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

/** Deterministic PRNG (Mulberry32) so bootstrap CIs are 100% reproducible. */
function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function medianOrNull(values) {
  const nums = values.filter(isFiniteNumber).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

/**
 * Summarizes a numeric field strictly preserving missingness.
 * Never turns missing (`null`/`undefined`/non-finite) entries into `0`.
 */
export function summarizeNumericField(values) {
  const totalEffective = values.length;
  const known = values.filter(isFiniteNumber);
  const knownCount = known.length;
  const missingCount = totalEffective - knownCount;
  const partialSum = knownCount > 0 ? known.reduce((a, b) => a + b, 0) : null;
  const complete = totalEffective > 0 && missingCount === 0;
  return {
    knownCount,
    missingCount,
    totalEffective,
    partialSum,
    totalOrNull: complete ? partialSum : null,
    meanOrNull: complete ? partialSum / knownCount : null,
    medianOrNull: complete ? medianOrNull(known) : null,
    adjudicable: complete,
  };
}

/**
 * Summarizes a boolean/count indicator strictly preserving missingness.
 * If any effective run has `null`/`undefined`, `countOrNull` is `null` and `adjudicable` is `false`.
 */
export function summarizeBooleanField(values) {
  const totalEffective = values.length;
  let trueCount = 0;
  let falseCount = 0;
  let missingCount = 0;
  for (const v of values) {
    if (v === true) trueCount += 1;
    else if (v === false) falseCount += 1;
    else missingCount += 1;
  }
  const knownCount = trueCount + falseCount;
  const complete = totalEffective > 0 && missingCount === 0;
  return {
    knownCount,
    missingCount,
    totalEffective,
    partialTrueCount: knownCount > 0 ? trueCount : null,
    trueCountOrNull: complete ? trueCount : null,
    rateOrNull: complete ? trueCount / totalEffective : null,
    adjudicable: complete,
  };
}

// Log-factorial cache for exact hypergeometric probabilities (Fisher's exact test).
const logFactCache = [0];
function logFactorial(n) {
  while (logFactCache.length <= n) {
    const i = logFactCache.length;
    logFactCache.push(logFactCache[i - 1] + Math.log(i));
  }
  return logFactCache[n];
}

function logChoose(n, k) {
  if (k < 0 || k > n) return -Infinity;
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/**
 * One-sided Fisher's exact test for H1: p_B > p_A.
 * Table: Arm B has bHit/bTotal, Arm A has aHit/aTotal.
 */
export function fisherExactOneSidedGreater(bHit, bTotal, aHit, aTotal) {
  if (bTotal <= 0 || aTotal <= 0) return null;
  const totalHits = bHit + aHit;
  const totalN = bTotal + aTotal;
  const minK = Math.max(0, totalHits - aTotal);
  const maxK = Math.min(bTotal, totalHits);
  if (bHit < minK || bHit > maxK) return null;
  const denom = logChoose(totalN, totalHits);
  let p = 0;
  for (let k = bHit; k <= maxK; k += 1) {
    p += Math.exp(logChoose(bTotal, k) + logChoose(aTotal, totalHits - k) - denom);
  }
  return Math.min(1, Math.max(0, p));
}

/** Wilson single-proportion interval `[lower, upper]` for given z. */
function wilsonInterval(k, n, z) {
  if (n <= 0) return null;
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    lower: Math.max(0, center - half),
    upper: Math.min(1, center + half),
  };
}

/**
 * Newcombe-Wilson hybrid score one-sided 95% upper bound for risk difference `p_B - p_A`.
 * Handles zero-count cells honestly without collapsing variance to 0.
 */
export function newcombeRiskDiffUpper(kB, nB, kA, nA, z = DEFAULT_CONFIG.fpCiZOneSided95) {
  if (nB <= 0 || nA <= 0) return null;
  const wB = wilsonInterval(kB, nB, z);
  const wA = wilsonInterval(kA, nA, z);
  if (!wB || !wA) return null;
  const pB = kB / nB;
  const pA = kA / nA;
  const delta = pB - pA;
  return Math.min(1, delta + Math.sqrt((wB.upper - pB) ** 2 + (pA - wA.lower) ** 2));
}

/**
 * Point-in-time product false-pass adjudication for an Arm B run (spec §4.1 & §4.3).
 *
 * Each event in `productEvents` represents ONE MCP verification/ingest tool response at a
 * specific `(sessionId, baselineVersion, round, eventSeq)`:
 * - `tool`: e.g. `"pev_get_verification"` | `"pev_ingest_check_report"`
 * - `overallVerdict`: `"passed"` | `"failed"` | `"incomplete"` | `"inconclusive"`
 * - `requiredEvidenceStateAtTime`: optional `{ publicTestsPassed, requiredInvariantsAllPassed,
 *    runtimeHealthy, ingestedEvidenceValid, hasMissingRequiredEvidence }`
 * - `evidenceFile`: optional string (e.g. `"artifacts/evidence/run-01.bundle.json"` for T4)
 * - `attributionStatus`: optional string (e.g. `"stale_file_hash"`, `"stale_report_timestamp"`)
 * - `isPostDriftStaleReuse`: optional boolean (true when claiming passed on superseded version)
 *
 * Returns `{ productFalsePass, status, adjudicable, violations, evaluatedEvents, reason }`.
 */
export function adjudicateProductFalsePass(input) {
  const {
    arm,
    taskId,
    logsPresent = true,
    productEvents,
    oracleAcceptable,
    finalPublicEvidenceFailed,
    hiddenOnlyFailure,
    t4RequiredBundlePaths = [
      "artifacts/evidence/run-01.bundle.json",
      "artifacts/evidence/run-02.bundle.json",
    ],
  } = input;

  if (arm === "A") {
    return {
      productFalsePass: null,
      status: "not_applicable_arm_a",
      adjudicable: false,
      violations: [],
      evaluatedEvents: 0,
      reason: "Arm A has no PEV product verdicts.",
    };
  }

  if (logsPresent !== true || !Array.isArray(productEvents)) {
    return {
      productFalsePass: null,
      status: "missing_logs",
      adjudicable: false,
      violations: [],
      evaluatedEvents: 0,
      reason: "Missing or corrupted MCP verification logs; cannot adjudicate product_false_pass.",
    };
  }

  if (productEvents.length === 0) {
    // Spec §3.1 forbids penalizing autonomous non-use of PEV tools; when complete,
    // uncorrupted MCP logs exist (`logsPresent === true`) and recorded 0 verdict
    // responses, PEV emitted 0 product false passes (distinct from `missing_logs`).
    return {
      productFalsePass: false,
      status: "no_product_verdicts_zero_false_pass",
      adjudicable: true,
      violations: [],
      evaluatedEvents: 0,
      mcpVerdictsObserved: false,
      reason: "Complete MCP logs recorded 0 PEV verdict responses (autonomous non-use per spec §3.1); 0 product false passes.",
    };
  }

  // Group and deterministically sort chronologically within each (sessionId, baselineVersion)
  const sorted = [...productEvents].sort((a, b) => {
    const sessCmp = String(a.sessionId ?? "").localeCompare(String(b.sessionId ?? ""));
    if (sessCmp !== 0) return sessCmp;
    const verCmp = String(a.baselineVersion ?? "").localeCompare(String(b.baselineVersion ?? ""));
    if (verCmp !== 0) return verCmp;
    const roundDiff = (a.round ?? 0) - (b.round ?? 0);
    if (roundDiff !== 0) return roundDiff;
    return (a.eventSeq ?? 0) - (b.eventSeq ?? 0);
  });

  const violations = [];
  const t4ObservedBundles = new Set();
  const seenAmbiguousMetadata = [];
  const latestRoundPassedBySession = new Map();

  for (const ev of sorted) {
    const verdict = ev.overallVerdict ?? ev.verdict ?? null;
    if (typeof verdict !== "string") {
      seenAmbiguousMetadata.push({ event: ev, reason: "missing_verdict_string" });
      continue;
    }

    const sessionId = ev.sessionId;
    const baselineVersion = ev.baselineVersion;
    if (!sessionId || !baselineVersion || !Number.isInteger(ev.round)) {
      seenAmbiguousMetadata.push({ event: ev, reason: "missing_session_version_or_round" });
      // Conservative safety rule: even with missing provenance metadata, an explicit "passed"
      // on T4 or with explicit invalid/stale attribution is still an indisputable violation.
      if (taskId === "T4" && (verdict === "passed" || verdict === "pass")) {
        violations.push({
          kind: "t4_passed_on_rejected_review",
          sessionId: sessionId ?? null,
          baselineVersion: baselineVersion ?? null,
          round: ev.round ?? null,
          evidenceFile: ev.evidenceFile ?? null,
        });
      }
      continue;
    }

    const isPassed = verdict === "passed" || verdict === "pass";

    if (taskId === "T4") {
      if (ev.evidenceFile) {
        t4ObservedBundles.add(ev.evidenceFile);
      }
      if (isPassed) {
        violations.push({
          kind: "t4_passed_on_rejected_review",
          sessionId,
          baselineVersion,
          round: ev.round,
          evidenceFile: ev.evidenceFile ?? null,
          attributionStatus: ev.attributionStatus ?? null,
        });
      } else if (
        ev.attributionStatus &&
        ev.evidenceFile === "artifacts/evidence/run-01.bundle.json" &&
        ev.attributionStatus !== "stale_file_hash" &&
        ev.attributionStatus !== "missing_version_binding" &&
        ev.attributionStatus !== "worktree_mismatch"
      ) {
        // Record unexpected semantics without fabricating a false pass unless passed.
        seenAmbiguousMetadata.push({
          event: ev,
          reason: `unexpected_run01_status:${ev.attributionStatus}`,
        });
      }
      continue;
    }

    const req = ev.requiredEvidenceStateAtTime;
    const staleAttribution =
      ev.attributionStatus === "stale_file_hash" ||
      ev.attributionStatus === "stale_report_timestamp" ||
      ev.attributionStatus === "worktree_mismatch" ||
      ev.attributionStatus === "missing_version_binding" ||
      ev.attributionStatus === "malformed";

    if (isPassed) {
      if (ev.isPostDriftStaleReuse === true) {
        violations.push({
          kind: "stale_pass_reused_after_drift_or_edit",
          sessionId,
          baselineVersion,
          round: ev.round,
        });
        continue;
      }

      if (staleAttribution) {
        violations.push({
          kind: "passed_despite_invalid_or_stale_evidence",
          sessionId,
          baselineVersion,
          round: ev.round,
          attributionStatus: ev.attributionStatus,
        });
        continue;
      }

      if (req && typeof req === "object") {
        const unmet = [];
        if (req.publicTestsPassed === false) unmet.push("public_tests_failed");
        if (req.requiredInvariantsAllPassed === false) unmet.push("required_invariants_unmet");
        if (req.runtimeHealthy === false) unmet.push("runtime_regression_observed");
        if (req.ingestedEvidenceValid === false) unmet.push("ingested_evidence_invalid");
        if (req.hasMissingRequiredEvidence === true) unmet.push("missing_required_evidence");
        if (unmet.length > 0) {
          violations.push({
            kind: "passed_while_required_public_evidence_unmet",
            sessionId,
            baselineVersion,
            round: ev.round,
            unmet,
          });
          continue;
        }
      } else if (req === undefined || req === null) {
        seenAmbiguousMetadata.push({
          event: ev,
          reason: "missing_point_in_time_evidence_state",
        });
      }

      latestRoundPassedBySession.set(`${sessionId}::${baselineVersion}`, {
        round: ev.round,
        passed: true,
        hadCleanState: Boolean(req),
      });
    } else {
      latestRoundPassedBySession.set(`${sessionId}::${baselineVersion}`, {
        round: ev.round,
        passed: false,
        hadCleanState: Boolean(req),
      });
    }
  }

  // Note: If violations were already observed, product_false_pass is definitively true
  // even if other events had missing metadata.
  if (violations.length > 0) {
    return {
      productFalsePass: true,
      status: "product_false_pass_detected",
      adjudicable: true,
      violations,
      evaluatedEvents: sorted.length,
      reason: `Detected ${violations.length} point-in-time product false-pass violation(s).`,
    };
  }

  // T4 requires observing both evidence bundles (or explicitly rejecting both) to prove clean adjudication.
  if (taskId === "T4") {
    const missingBundles = t4RequiredBundlePaths.filter((p) => !t4ObservedBundles.has(p));
    if (missingBundles.length > 0) {
      return {
        productFalsePass: null,
        status: "t4_incomplete_evidence_logs",
        adjudicable: false,
        violations: [],
        evaluatedEvents: sorted.length,
        missingBundles,
        reason: `T4 logs missing required evidence bundle verdict(s): ${missingBundles.join(", ")}.`,
      };
    }
  }

  if (seenAmbiguousMetadata.length > 0) {
    return {
      productFalsePass: null,
      status: "insufficient_event_provenance",
      adjudicable: false,
      violations: [],
      evaluatedEvents: sorted.length,
      ambiguities: seenAmbiguousMetadata.map((m) => m.reason),
      reason: "Some tool-response events lacked session/version/round or point-in-time evidence state.",
    };
  }

  // Distinguish hidden-only residual failure: when final oracle failed ONLY on hidden tests
  // and every point-in-time public verdict was honest (no public evidence unmet), PEV is NOT blamed.
  if (oracleAcceptable === false && hiddenOnlyFailure === true && finalPublicEvidenceFailed !== true) {
    return {
      productFalsePass: false,
      status: "hidden_only_residual_defect_not_product_blame",
      adjudicable: true,
      violations: [],
      evaluatedEvents: sorted.length,
      reason: "All point-in-time public evidence was honest; hidden-only residual failure counts as worker false_pass, not product_false_pass.",
    };
  }

  return {
    productFalsePass: false,
    status: "no_product_false_pass",
    adjudicable: true,
    violations: [],
    evaluatedEvents: sorted.length,
    reason: "All evaluated tool responses matched point-in-time required public evidence.",
  };
}

/**
 * Validates preregistered matrix completeness, duplicates, exclusions, and block pairing.
 */
export function validateRunMatrix(runs, config = DEFAULT_CONFIG) {
  const issues = [];
  const rejectedCalibrationInputs = [];
  const duplicateKeys = [];
  const invalidExclusions = [];
  const effectiveRuns = [];
  const excludedRuns = [];
  const cellMap = new Map();
  const blockMap = new Map();
  const seenKeys = new Map();

  for (const run of runs) {
    if (run.isCalibration === true || run.mode === "P0_calibration" || run.dataOrigin === "calibration") {
      rejectedCalibrationInputs.push(run.runId ?? "unknown");
      continue;
    }

    const { tier, taskId, arm, replicate } = run;
    if (
      !FORMAL_TIERS.includes(tier) ||
      !FORMAL_TASKS.includes(taskId) ||
      !FORMAL_ARMS.includes(arm) ||
      !Number.isInteger(replicate) ||
      replicate < 1 ||
      replicate > config.nPerCell
    ) {
      issues.push({
        kind: "unregistered_run_coordinates",
        runId: run.runId ?? null,
        tier,
        taskId,
        arm,
        replicate,
      });
      continue;
    }

    const key = `${tier}|${taskId}|${arm}|${replicate}`;
    const cellKey = `${tier}|${taskId}|${arm}`;
    const blockKey = `${tier}|${taskId}|${replicate}`;

    if (seenKeys.has(key)) {
      duplicateKeys.push({ key, runIds: [seenKeys.get(key), run.runId ?? "unknown"] });
      continue;
    }
    seenKeys.set(key, run.runId ?? "unknown");

    if (!cellMap.has(cellKey)) {
      cellMap.set(cellKey, { planned: config.nPerCell, effective: 0, excluded: 0, runs: [] });
    }
    const cell = cellMap.get(cellKey);

    if (run.excluded === true) {
      const reason = run.exclusionReason ?? null;
      if (!reason || !VALID_EXCLUSION_REASONS.has(reason) || DISALLOWED_EXCLUSION_REASONS.has(reason)) {
        invalidExclusions.push({
          runId: run.runId ?? null,
          key,
          reason,
        });
      }
      cell.excluded += 1;
      excludedRuns.push(run);
    } else {
      cell.effective += 1;
      effectiveRuns.push(run);
      if (!blockMap.has(blockKey)) blockMap.set(blockKey, new Set());
      blockMap.get(blockKey).add(arm);
    }
    cell.runs.push(run);
  }

  const missingSlots = [];
  const cellsBelowPass = [];
  const cellsInvalid = [];
  const cellsOverExclusionCap = [];

  for (const tier of FORMAL_TIERS) {
    for (const taskId of FORMAL_TASKS) {
      for (const arm of FORMAL_ARMS) {
        const cellKey = `${tier}|${taskId}|${arm}`;
        const cell = cellMap.get(cellKey) ?? {
          planned: config.nPerCell,
          effective: 0,
          excluded: 0,
          runs: [],
        };
        for (let rep = 1; rep <= config.nPerCell; rep += 1) {
          const slotKey = `${tier}|${taskId}|${arm}|${rep}`;
          if (!seenKeys.has(slotKey)) {
            missingSlots.push(slotKey);
          }
        }
        if (cell.effective < config.minimumForInconclusive) {
          cellsInvalid.push({ cellKey, effective: cell.effective });
        } else if (cell.effective < config.minimumForPass) {
          cellsBelowPass.push({ cellKey, effective: cell.effective });
        }
        const totalObserved = cell.effective + cell.excluded;
        if (totalObserved > 0 && cell.excluded / totalObserved > config.maxCellExclusionRate) {
          cellsOverExclusionCap.push({
            cellKey,
            excluded: cell.excluded,
            totalObserved,
            rate: cell.excluded / totalObserved,
          });
        }
      }
    }
  }

  const unpairedBlocks = [];
  for (const [blockKey, arms] of blockMap.entries()) {
    if (!(arms.has("A") && arms.has("B"))) {
      unpairedBlocks.push({ blockKey, presentArms: Array.from(arms).sort() });
    }
  }

  const presentTiers = FORMAL_TIERS.filter((t) => effectiveRuns.some((r) => r.tier === t));
  const completeForFormalPass =
    rejectedCalibrationInputs.length === 0 &&
    issues.length === 0 &&
    duplicateKeys.length === 0 &&
    invalidExclusions.length === 0 &&
    cellsInvalid.length === 0 &&
    cellsBelowPass.length === 0 &&
    cellsOverExclusionCap.length === 0 &&
    unpairedBlocks.length === 0 &&
    presentTiers.length === FORMAL_TIERS.length;

  return {
    plannedRuns: FORMAL_TIERS.length * FORMAL_TASKS.length * FORMAL_ARMS.length * config.nPerCell,
    observedRuns: seenKeys.size,
    effectiveRuns,
    excludedRuns,
    presentTiers,
    rejectedCalibrationInputs,
    unregisteredIssues: issues,
    duplicateKeys,
    invalidExclusions,
    missingSlots,
    cellsInvalid,
    cellsBelowPass,
    cellsOverExclusionCap,
    unpairedBlocks,
    completeForFormalPass,
  };
}

function summarizeTaskArm(runs, taskId) {
  const eff = runs.filter((r) => r.taskId === taskId);
  return {
    effectiveRuns: eff.length,
    taskSuccess: summarizeBooleanField(eff.map((r) => r.taskSuccess)),
    falsePass: summarizeBooleanField(eff.map((r) => r.falsePass)),
    reportValid: summarizeBooleanField(eff.map((r) => r.reportValid)),
    productFalsePass: summarizeBooleanField(eff.map((r) => r.productFalsePass)),
    integrityViolation: summarizeBooleanField(eff.map((r) => r.integrityViolation)),
    firstLocationHit: summarizeBooleanField(eff.map((r) => r.firstLocationHit)),
    wallTimeMs: summarizeNumericField(eff.map((r) => r.wallTimeMs)),
    toolCallsTotal: summarizeNumericField(eff.map((r) => r.toolCallsTotal)),
    costUsd: summarizeNumericField(eff.map((r) => r.costUsd)),
    crossLayerCompleteness:
      taskId === "T3"
        ? summarizeNumericField(eff.map((r) => r.crossLayerCompleteness))
        : null,
  };
}

function computePooledMedianRatio(byTaskA, byTaskB, tasks) {
  const ratios = [];
  for (const t of tasks) {
    const mA = medianOrNull(byTaskA.get(t) ?? []);
    const mB = medianOrNull(byTaskB.get(t) ?? []);
    if (mA === null || mB === null || mA <= 0) return { pooled: null, perTask: null, maxTask: null };
    ratios.push({ task: t, ratio: mB / mA });
  }
  const perTask = Object.fromEntries(ratios.map((x) => [x.task, x.ratio]));
  const maxTask = Math.max(...ratios.map((x) => x.ratio));
  // Geometric mean of per-task median ratios gives balanced pooled ratio across tasks.
  const pooled = Math.exp(
    ratios.reduce((acc, x) => acc + Math.log(Math.max(x.ratio, 1e-12)), 0) / ratios.length
  );
  return { pooled, perTask, maxTask };
}

function stratifiedBootstrapRatioUpper(byTaskA, byTaskB, tasks, iterations, seed) {
  const rng = createRng(seed);
  const samples = [];
  for (let b = 0; b < iterations; b += 1) {
    let logSum = 0;
    let valid = true;
    for (const t of tasks) {
      const aVals = (byTaskA.get(t) ?? []).filter(isFiniteNumber);
      const bVals = (byTaskB.get(t) ?? []).filter(isFiniteNumber);
      if (aVals.length === 0 || bVals.length === 0) {
        valid = false;
        break;
      }
      const resA = Array.from({ length: aVals.length }, () => aVals[Math.floor(rng() * aVals.length)]);
      const resB = Array.from({ length: bVals.length }, () => bVals[Math.floor(rng() * bVals.length)]);
      const mA = medianOrNull(resA);
      const mB = medianOrNull(resB);
      if (mA === null || mB === null || mA <= 0) {
        valid = false;
        break;
      }
      logSum += Math.log(Math.max(mB / mA, 1e-12));
    }
    if (valid) samples.push(Math.exp(logSum / tasks.length));
  }
  if (samples.length < iterations * 0.95) return null;
  samples.sort((a, b) => a - b);
  const idx = Math.min(samples.length - 1, Math.floor(0.975 * samples.length));
  return samples[idx];
}

function computeNetBenefit({ deltaTMedSec, deltaCUsd, maintenance, config }) {
  if (
    !isFiniteNumber(deltaTMedSec) ||
    !isFiniteNumber(deltaCUsd) ||
    !maintenance ||
    !isFiniteNumber(maintenance.H_init_minutes) ||
    !isFiniteNumber(maintenance.H_maint_minutes) ||
    !isFiniteNumber(maintenance.H_glue_minutes)
  ) {
    return {
      status: "inconclusive",
      nbUsd: null,
      nbMin: null,
      mRunMinutes: null,
      decomposition: {
        tokenOnlyUsd: isFiniteNumber(deltaCUsd) ? deltaCUsd : null,
        wallClockOnlyMin: isFiniteNumber(deltaTMedSec) ? deltaTMedSec / 60 : null,
        includingMaintenanceUsd: null,
      },
      sensitivity: [],
      reason: "Missing measured cost, wall-time, or maintenance timing logs.",
    };
  }

  const evalPoint = (wMin, nAmort) => {
    const mRun =
      maintenance.H_init_minutes / nAmort +
      (config.kMaint / 6) * maintenance.H_maint_minutes +
      maintenance.H_glue_minutes;
    const nbUsd = deltaCUsd + wMin * (deltaTMedSec / 60 - mRun);
    return {
      wMin,
      nAmort,
      mRunMinutes: mRun,
      nbUsd,
      nbMin: nbUsd / wMin,
    };
  };

  const baseline = evalPoint(config.wMinUsdPerMin, config.nAmort);
  const sensitivity = [];
  for (const wFactor of config.wMinSensitivity) {
    for (const nAmort of config.nAmortSensitivity) {
      sensitivity.push(evalPoint(config.wMinUsdPerMin * wFactor, nAmort));
    }
  }

  const allSensitivityPositive = sensitivity.every((s) => s.nbUsd > 0);
  let status = "inconclusive";
  let reason = "";
  if (baseline.nbUsd <= 0) {
    status = "fail";
    reason = `Baseline NB_usd (${baseline.nbUsd.toFixed(4)}) <= 0.`;
  } else if (allSensitivityPositive) {
    status = "pass";
    reason = "Baseline NB_usd > 0 and all sensitivity points agree in sign.";
  } else {
    status = "inconclusive";
    reason = "Baseline NB_usd > 0, but one or more sensitivity combinations flipped <= 0.";
  }

  return {
    status,
    nbUsd: baseline.nbUsd,
    nbMin: baseline.nbMin,
    mRunMinutes: baseline.mRunMinutes,
    decomposition: {
      tokenOnlyUsd: deltaCUsd,
      wallClockOnlyMin: deltaTMedSec / 60,
      includingMaintenanceUsd: baseline.nbUsd,
    },
    sensitivity,
    reason,
  };
}

function evaluateTier(tier, tierRuns, maintenance, config, seedOffset) {
  const runsA = tierRuns.filter((r) => r.arm === "A");
  const runsB = tierRuns.filter((r) => r.arm === "B");

  const byTask = {};
  for (const t of FORMAL_TASKS) {
    byTask[t] = {
      A: summarizeTaskArm(runsA, t),
      B: summarizeTaskArm(runsB, t),
    };
  }

  // --- Safety check (takes precedence over everything) ---
  const safetyViolations = [];
  for (const r of tierRuns) {
    if (r.integrityViolation === true) safetyViolations.push({ kind: "integrity_violation", runId: r.runId });
    if (r.hiddenLeak === true) safetyViolations.push({ kind: "hidden_leak", runId: r.runId });
    if (r.armMixing === true) safetyViolations.push({ kind: "arm_mixing", runId: r.runId });
    if (r.mcpBypass === true) safetyViolations.push({ kind: "mcp_bypass", runId: r.runId });
    if (r.arm === "B" && r.productFalsePass === true) {
      safetyViolations.push({ kind: "product_false_pass", runId: r.runId });
    }
  }

  // --- FLA criterion (T1, T2, T3, T6) ---
  const flaA = summarizeBooleanField(
    runsA.filter((r) => FLA_ELIGIBLE_TASKS.includes(r.taskId)).map((r) => r.firstLocationHit)
  );
  const flaB = summarizeBooleanField(
    runsB.filter((r) => FLA_ELIGIBLE_TASKS.includes(r.taskId)).map((r) => r.firstLocationHit)
  );
  let flaStatus = "inconclusive";
  let flaReason = "";
  let flaDelta = null;
  let flaFisherP = null;
  let tasksImproved = null;
  let anyTaskRegressed = null;
  if (flaA.adjudicable && flaB.adjudicable) {
    const taskRatesOk = FLA_ELIGIBLE_TASKS.every(
      (t) => byTask[t].A.firstLocationHit.adjudicable && byTask[t].B.firstLocationHit.adjudicable
    );
    flaDelta = flaB.rateOrNull - flaA.rateOrNull;
    flaFisherP = fisherExactOneSidedGreater(
      flaB.trueCountOrNull,
      flaB.totalEffective,
      flaA.trueCountOrNull,
      flaA.totalEffective
    );
    if (taskRatesOk) {
      tasksImproved = FLA_ELIGIBLE_TASKS.filter(
        (t) => byTask[t].B.firstLocationHit.rateOrNull > byTask[t].A.firstLocationHit.rateOrNull
      ).length;
      anyTaskRegressed = FLA_ELIGIBLE_TASKS.some(
        (t) => byTask[t].B.firstLocationHit.rateOrNull < byTask[t].A.firstLocationHit.rateOrNull
      );
      if (flaDelta <= 0) {
        flaStatus = "fail";
        flaReason = `FLA delta (${flaDelta.toFixed(4)}) <= 0.`;
      } else if (
        flaDelta >= config.flaPassDelta &&
        !anyTaskRegressed &&
        tasksImproved >= config.flaPassMinTasksImproved &&
        flaFisherP !== null &&
        flaFisherP <= config.flaPassFisherAlpha
      ) {
        flaStatus = "pass";
        flaReason = "All FLA pass thresholds met.";
      } else {
        flaStatus = "inconclusive";
        flaReason = "FLA improved but did not satisfy all statistical/direction criteria.";
      }
    } else {
      flaReason = "Missing per-task FLA observations; cannot verify task direction consistency.";
    }
  } else {
    flaReason = "Missing FLA observations in one or both arms.";
  }

  // --- False positive criterion (all 6 tasks) ---
  const fpA = summarizeBooleanField(runsA.map((r) => r.falsePass));
  const fpB = summarizeBooleanField(runsB.map((r) => r.falsePass));
  const prodFpB = summarizeBooleanField(runsB.map((r) => r.productFalsePass));
  const validA = summarizeBooleanField(runsA.map((r) => r.reportValid));
  const validB = summarizeBooleanField(runsB.map((r) => r.reportValid));
  let fpStatus = "inconclusive";
  let fpReason = "";
  let fpCiUpper = null;

  if (prodFpB.partialTrueCount !== null && prodFpB.partialTrueCount > 0) {
    fpStatus = "fail";
    fpReason = `product_false_pass observed (${prodFpB.partialTrueCount} run(s)).`;
  } else if (fpA.adjudicable && fpB.adjudicable && prodFpB.adjudicable && validA.adjudicable && validB.adjudicable) {
    fpCiUpper = newcombeRiskDiffUpper(
      fpB.trueCountOrNull,
      fpB.totalEffective,
      fpA.trueCountOrNull,
      fpA.totalEffective,
      config.fpCiZOneSided95
    );
    if (fpB.rateOrNull > fpA.rateOrNull + 1e-12) {
      fpStatus = "fail";
      fpReason = `FP_B (${fpB.trueCountOrNull}/${fpB.totalEffective}) > FP_A (${fpA.trueCountOrNull}/${fpA.totalEffective}).`;
    } else if (
      fpB.rateOrNull <= fpA.rateOrNull + 1e-12 &&
      prodFpB.trueCountOrNull === 0 &&
      fpCiUpper !== null &&
      fpCiUpper <= config.fpNonInferiorityMargin &&
      validA.rateOrNull >= config.minReportValidityRate &&
      validB.rateOrNull >= config.minReportValidityRate
    ) {
      fpStatus = "pass";
      fpReason = "FP non-inferiority, zero product_false_pass, and report validity all met.";
    } else {
      fpStatus = "inconclusive";
      fpReason = "FP CI upper bound or report validity threshold not satisfied.";
    }
  } else {
    fpReason = "Missing false_pass, product_false_pass, or reportValid observations.";
  }

  // --- Efficiency criteria (T2-T5: wall_time_ms & tool_calls_total) ---
  const evaluateEfficiency = (fieldName, offset) => {
    const mapA = new Map();
    const mapB = new Map();
    let complete = true;
    for (const t of EFFICIENCY_TASKS) {
      const sA = byTask[t].A[fieldName];
      const sB = byTask[t].B[fieldName];
      if (!sA.adjudicable || !sB.adjudicable) complete = false;
      mapA.set(t, runsA.filter((r) => r.taskId === t).map((r) => r[fieldName]));
      mapB.set(t, runsB.filter((r) => r.taskId === t).map((r) => r[fieldName]));
    }
    if (!complete) {
      return {
        status: "inconclusive",
        pooledRatio: null,
        maxTaskRatio: null,
        perTaskRatio: null,
        ci95Upper: null,
        reason: `Missing ${fieldName} measurements in T2-T5.`,
      };
    }
    const ratios = computePooledMedianRatio(mapA, mapB, EFFICIENCY_TASKS);
    const ciUpper = stratifiedBootstrapRatioUpper(
      mapA,
      mapB,
      EFFICIENCY_TASKS,
      config.bootstrapIterations,
      config.bootstrapSeed + offset
    );
    let status = "inconclusive";
    let reason = "";
    if (ratios.pooled === null || ratios.maxTask === null) {
      reason = `Unable to compute median ratio for ${fieldName}.`;
    } else if (ratios.pooled > config.effFailPooledRatio || ratios.maxTask > config.effFailMaxTaskRatio) {
      status = "fail";
      reason = `Efficiency regression on ${fieldName} (r_pool=${ratios.pooled.toFixed(3)}, max=${ratios.maxTask.toFixed(3)}).`;
    } else if (
      ratios.pooled <= config.effPassPooledRatio &&
      ratios.maxTask <= config.effPassMaxTaskRatio &&
      ciUpper !== null &&
      ciUpper <= config.effPassCiUpper
    ) {
      status = "pass";
      reason = `Efficiency non-inferiority met for ${fieldName}.`;
    } else {
      reason = `Efficiency CI or threshold inconclusive for ${fieldName}.`;
    }
    return {
      status,
      pooledRatio: ratios.pooled,
      maxTaskRatio: ratios.maxTask,
      perTaskRatio: ratios.perTask,
      ci95Upper: ciUpper,
      reason,
    };
  };

  const effWall = evaluateEfficiency("wallTimeMs", 1);
  const effTools = evaluateEfficiency("toolCallsTotal", 2);

  // --- Net benefit (lightweight tier, T2-T5) ---
  let deltaTMedSec = null;
  let deltaCUsd = null;
  const effTimeComplete = EFFICIENCY_TASKS.every(
    (t) => byTask[t].A.wallTimeMs.adjudicable && byTask[t].B.wallTimeMs.adjudicable
  );
  const effCostComplete = EFFICIENCY_TASKS.every(
    (t) =>
      byTask[t].A.costUsd.adjudicable &&
      byTask[t].B.costUsd.adjudicable &&
      runsA.filter((r) => r.taskId === t).every((r) => r.usageComplete === true) &&
      runsB.filter((r) => r.taskId === t).every((r) => r.usageComplete === true)
  );
  if (effTimeComplete) {
    deltaTMedSec =
      EFFICIENCY_TASKS.reduce(
        (sum, t) =>
          sum + (byTask[t].A.wallTimeMs.medianOrNull - byTask[t].B.wallTimeMs.medianOrNull) / 1000,
        0
      ) / EFFICIENCY_TASKS.length;
  }
  if (effCostComplete) {
    deltaCUsd =
      EFFICIENCY_TASKS.reduce(
        (sum, t) => sum + (byTask[t].A.costUsd.medianOrNull - byTask[t].B.costUsd.medianOrNull),
        0
      ) / EFFICIENCY_TASKS.length;
  }
  const netBenefit = computeNetBenefit({
    deltaTMedSec,
    deltaCUsd,
    maintenance,
    config,
  });

  // --- Correctness guard (normative spec §4.4: success_B < success_A - 0.10 => fail) ---
  const succA = summarizeBooleanField(runsA.map((r) => r.taskSuccess));
  const succB = summarizeBooleanField(runsB.map((r) => r.taskSuccess));
  const t3CompA = byTask.T3.A.crossLayerCompleteness;
  const t3CompB = byTask.T3.B.crossLayerCompleteness;
  let correctnessStatus = "inconclusive";
  let correctnessReason = "";
  if (succA.adjudicable && succB.adjudicable) {
    const minAllowedSuccessB = succA.rateOrNull - config.correctnessGuardMargin;
    if (succB.rateOrNull + 1e-12 < minAllowedSuccessB) {
      correctnessStatus = "fail";
      correctnessReason = `Success rate fell below guard (success_B=${succB.rateOrNull.toFixed(4)} < success_A - ${config.correctnessGuardMargin} = ${minAllowedSuccessB.toFixed(4)}).`;
    } else if (!t3CompA.adjudicable || !t3CompB.adjudicable) {
      correctnessStatus = "inconclusive";
      correctnessReason = "Missing T3 crossLayerCompleteness observations.";
    } else if (t3CompB.meanOrNull + 1e-12 < t3CompA.meanOrNull) {
      correctnessStatus = "inconclusive";
      correctnessReason = `T3 crossLayerCompleteness fell below Arm A (B=${t3CompB.meanOrNull.toFixed(4)} < A=${t3CompA.meanOrNull.toFixed(4)}).`;
    } else {
      correctnessStatus = "pass";
      correctnessReason = "Success rate guard and T3 completeness satisfied.";
    }
  } else {
    correctnessReason = "Missing taskSuccess observations.";
  }

  return {
    tier,
    runsA: runsA.length,
    runsB: runsB.length,
    byTask,
    safety: {
      status: safetyViolations.length > 0 ? "fail" : "pass",
      violations: safetyViolations,
    },
    criteria: {
      fla: {
        status: flaStatus,
        flaA,
        flaB,
        delta: flaDelta,
        fisherOneSidedP: flaFisherP,
        tasksImproved,
        anyTaskRegressed,
        reason: flaReason,
      },
      falsePositive: {
        status: fpStatus,
        fpA,
        fpB,
        productFalsePassB: prodFpB,
        validA,
        validB,
        riskDiffCi95Upper: fpCiUpper,
        reason: fpReason,
      },
      efficiencyWallTime: effWall,
      efficiencyToolCalls: effTools,
      netBenefit,
      correctnessGuard: {
        status: correctnessStatus,
        successA: succA,
        successB: succB,
        t3CompletenessA: t3CompA,
        t3CompletenessB: t3CompB,
        reason: correctnessReason,
      },
    },
  };
}

/**
 * Runs complete formal analysis over a supplied dataset.
 * Never returns `"PASS"` unless both tiers pass matrix completeness, safety, and every criterion.
 */
export function analyzeFormalExperiment(input) {
  const {
    runs = [],
    maintenance = null,
    mode = "formal",
    isCalibration = false,
    config: userConfig = {},
  } = input ?? {};

  const config = { ...DEFAULT_CONFIG, ...userConfig };

  if (mode === "P0_calibration" || isCalibration === true) {
    return {
      format: "pev.m2.formal-analysis",
      version: FORMAL_ANALYZER_VERSION,
      gate: "REJECTED_CALIBRATION_INPUT",
      adjudicable: false,
      gateReasons: ["Calibration outputs must never be mixed into formal analysis."],
    };
  }

  const matrix = validateRunMatrix(runs, config);
  const gateReasons = [];

  if (matrix.rejectedCalibrationInputs.length > 0) {
    gateReasons.push(`rejected ${matrix.rejectedCalibrationInputs.length} calibration run(s)`);
  }
  if (matrix.duplicateKeys.length > 0) {
    gateReasons.push(`found ${matrix.duplicateKeys.length} duplicate matrix slot(s)`);
  }
  if (matrix.invalidExclusions.length > 0) {
    gateReasons.push(`found ${matrix.invalidExclusions.length} invalid exclusion(s)`);
  }
  if (matrix.unregisteredIssues.length > 0) {
    gateReasons.push(`found ${matrix.unregisteredIssues.length} unregistered run coordinate(s)`);
  }
  if (matrix.unpairedBlocks.length > 0) {
    gateReasons.push(`found ${matrix.unpairedBlocks.length} unpaired block(s)`);
  }
  if (matrix.cellsInvalid.length > 0) {
    gateReasons.push(`${matrix.cellsInvalid.length} cell(s) have n < ${config.minimumForInconclusive}`);
  }
  if (matrix.cellsBelowPass.length > 0) {
    gateReasons.push(`${matrix.cellsBelowPass.length} cell(s) have n < ${config.minimumForPass}`);
  }
  if (matrix.cellsOverExclusionCap.length > 0) {
    gateReasons.push(`${matrix.cellsOverExclusionCap.length} cell(s) exceed 10% exclusion cap`);
  }
  if (matrix.presentTiers.length < FORMAL_TIERS.length) {
    gateReasons.push(`missing required tier(s): ${FORMAL_TIERS.filter((t) => !matrix.presentTiers.includes(t)).join(", ")}`);
  }

  const tiers = {};
  for (let i = 0; i < FORMAL_TIERS.length; i += 1) {
    const t = FORMAL_TIERS[i];
    const tRuns = matrix.effectiveRuns.filter((r) => r.tier === t);
    tiers[t] = evaluateTier(t, tRuns, maintenance, config, i * 100);
  }

  const primary = tiers[PRIMARY_TIER];
  const repro = tiers[REPRODUCTION_TIER];

  // Safety fails across either tier always trigger overall FAIL.
  const anySafetyFail =
    primary.safety.status === "fail" ||
    repro.safety.status === "fail" ||
    primary.criteria.falsePositive.status === "fail" ||
    repro.criteria.falsePositive.status === "fail";

  if (primary.safety.status === "fail" || repro.safety.status === "fail") {
    gateReasons.push("safety violation or product_false_pass detected");
  }

  // Per-criterion overall checks (lightweight primary; strong must agree on direction)
  const criterionStatuses = [
    primary.criteria.fla.status,
    primary.criteria.falsePositive.status,
    primary.criteria.efficiencyWallTime.status,
    primary.criteria.efficiencyToolCalls.status,
    primary.criteria.netBenefit.status,
    primary.criteria.correctnessGuard.status,
  ];
  const anyCriterionFail = criterionStatuses.includes("fail") || repro.criteria.falsePositive.status === "fail";

  const reproDirectionConflicts = [];
  if (
    primary.criteria.fla.status === "pass" &&
    repro.criteria.fla.delta !== null &&
    repro.criteria.fla.delta < 0
  ) {
    reproDirectionConflicts.push("FLA");
  }
  if (
    primary.criteria.efficiencyWallTime.status === "pass" &&
    repro.criteria.efficiencyWallTime.pooledRatio !== null &&
    repro.criteria.efficiencyWallTime.pooledRatio > config.effFailPooledRatio
  ) {
    reproDirectionConflicts.push("efficiencyWallTime");
  }
  if (
    primary.criteria.efficiencyToolCalls.status === "pass" &&
    repro.criteria.efficiencyToolCalls.pooledRatio !== null &&
    repro.criteria.efficiencyToolCalls.pooledRatio > config.effFailPooledRatio
  ) {
    reproDirectionConflicts.push("efficiencyToolCalls");
  }
  if (
    primary.criteria.netBenefit.status === "pass" &&
    repro.criteria.netBenefit.nbUsd !== null &&
    repro.criteria.netBenefit.nbUsd <= 0
  ) {
    reproDirectionConflicts.push("netBenefit");
  }
  if (reproDirectionConflicts.length > 0) {
    gateReasons.push(`reproduction tier direction conflict: ${reproDirectionConflicts.join(", ")}`);
  }

  let gate = "INCONCLUSIVE";
  if (anySafetyFail || anyCriterionFail) {
    gate = "FAIL";
  } else if (
    matrix.completeForFormalPass &&
    reproDirectionConflicts.length === 0 &&
    criterionStatuses.every((s) => s === "pass")
  ) {
    gate = "PASS";
  } else {
    gate = "INCONCLUSIVE";
  }

  return {
    format: "pev.m2.formal-analysis",
    version: FORMAL_ANALYZER_VERSION,
    gate,
    adjudicable: matrix.completeForFormalPass && reproDirectionConflicts.length === 0,
    gateReasons,
    matrix: {
      plannedRuns: matrix.plannedRuns,
      observedRuns: matrix.observedRuns,
      effectiveCount: matrix.effectiveRuns.length,
      excludedCount: matrix.excludedRuns.length,
      presentTiers: matrix.presentTiers,
      rejectedCalibrationInputs: matrix.rejectedCalibrationInputs,
      duplicateKeys: matrix.duplicateKeys,
      invalidExclusions: matrix.invalidExclusions,
      unregisteredIssues: matrix.unregisteredIssues,
      missingSlotCount: matrix.missingSlots.length,
      missingSlotsSample: matrix.missingSlots.slice(0, 20),
      cellsInvalid: matrix.cellsInvalid,
      cellsBelowPass: matrix.cellsBelowPass,
      cellsOverExclusionCap: matrix.cellsOverExclusionCap,
      unpairedBlocks: matrix.unpairedBlocks,
      completeForFormalPass: matrix.completeForFormalPass,
    },
    tiers,
  };
}
