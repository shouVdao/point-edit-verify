import type {
  DimensionCheckState,
  IngestedExternalEvidence,
  MultiDimensionalVerificationSummary,
  ObservationDeliveryFailure,
  OverallVerificationVerdict,
  VerifiableInvariantRef,
  VerificationDimensionKind,
  VerificationDimensionResult,
  VerificationEvidence,
  VerificationOrigin,
  VerificationPlan,
  WriteAuditReport,
} from "@pev/protocol";
import { evaluateExternalEvidenceDimensions } from "./external-evidence.js";
import {
  EXTERNAL_EVIDENCE_DIMENSIONS,
  SUBSTANTIVE_VERIFICATION_DIMENSIONS,
  dedupPreserveOrder,
} from "./verification-plan.js";

export interface SessionInvalidationState {
  status: "superseded" | "expired";
  reason: string;
  driftedFiles?: readonly string[];
}

export interface BuildMultiDimensionalSummaryOptions {
  origin?: VerificationOrigin;
  evidenceVersion?: string;
  extraDimensions?: VerificationDimensionResult[];
  externalEvidence?: readonly IngestedExternalEvidence[];
  invariants?: readonly VerifiableInvariantRef[];
  writeAudit?: WriteAuditReport;
  /** Optional VerificationPlan governing required dimensions, invariants, and revision binding. */
  plan?: VerificationPlan;
  /**
   * Optional active workspace revision/snapshot identifier. When provided and different
   * from `plan.baselineVersion`, prior passing evidence is treated as superseded (`inconclusive`).
   */
  activeBaselineVersion?: string;
  /** Explicit session-level invalidation (e.g., TTL expiry after pruning or explicit drift invalidation). */
  sessionInvalidation?: SessionInvalidationState;
  /** Optional project-relative files detected as drifted since prior passing evidence was recorded. */
  driftedFiles?: readonly string[];
  /** Optional active unrecovered permanent browser observation delivery failure (v0.3 S5). */
  deliveryFailure?: ObservationDeliveryFailure;
}

function isEvidenceSupersededForDimension(
  ev: IngestedExternalEvidence,
  dimension: VerificationDimensionKind
): boolean {
  if (ev.lifecycleStatus !== "superseded") {
    return false;
  }
  if (!ev.supersededDimensions || ev.supersededDimensions.length === 0) {
    return true;
  }
  return ev.supersededDimensions.includes(dimension);
}

/**
 * Projects a `VerificationEvidence` snapshot plus optional external test, API contract,
 * invariant, and write-audit evidence into a multi-dimensional summary with an explicit
 * `overallVerdict` and `blockingReasons`.
 *
 * A green browser runtime NEVER masks a failed test, contract, invariant, or write audit.
 */
export function buildMultiDimensionalSummary(
  evidence: Omit<VerificationEvidence, "summaryDimensions">,
  options: BuildMultiDimensionalSummaryOptions = {}
): MultiDimensionalVerificationSummary {
  const origin: VerificationOrigin = options.origin ?? "pev_fast_path";
  const evidenceVersion =
    options.evidenceVersion ??
    (evidence.tabId && evidence.documentId
      ? `${evidence.tabId}:${evidence.documentId}`
      : evidence.tabId);

  const hasCompileError = evidence.newErrors.some(
    (e) => e.kind === "compile_error"
  );
  const hasRuntimeOrLayoutRegression =
    evidence.newErrors.some((e) => e.kind !== "compile_error") ||
    evidence.suspectedLayoutAnomalies.length > 0;

  let compileState: DimensionCheckState;
  let compileSummary: string;
  let runtimeState: DimensionCheckState;
  let runtimeSummary: string;

  switch (evidence.status) {
    case "no_browser_connected":
    case "multiple_tabs": {
      compileState = "unavailable";
      compileSummary = evidence.summary;
      runtimeState = "unavailable";
      runtimeSummary = evidence.summary;
      break;
    }
    case "waiting_for_runtime": {
      if (evidence.deliveryFailure ?? options.deliveryFailure) {
        compileState = "inconclusive";
        compileSummary =
          "Compile status not confirmed due to observation delivery failure.";
        runtimeState = "inconclusive";
        runtimeSummary = evidence.summary;
      } else {
        compileState = "pending";
        compileSummary = "Waiting for Vite compile/HMR confirmation.";
        runtimeState = "pending";
        runtimeSummary = evidence.summary;
      }
      break;
    }
    case "hmr_timeout":
    case "inconclusive":
    case "applied_unverified": {
      compileState = "inconclusive";
      compileSummary = `Compile status not confirmed (${evidence.status}).`;
      runtimeState = "inconclusive";
      runtimeSummary = evidence.summary;
      break;
    }
    case "regression_detected": {
      compileState = hasCompileError ? "failed" : "passed";
      compileSummary = hasCompileError
        ? "New compile error(s) detected relative to baseline."
        : "No new compile errors observed.";
      runtimeState = hasRuntimeOrLayoutRegression
        ? "failed"
        : hasCompileError
          ? "inconclusive"
          : "passed";
      runtimeSummary = hasRuntimeOrLayoutRegression
        ? evidence.summary
        : hasCompileError
          ? "Runtime execution blocked by compile error."
          : "No new runtime errors observed.";
      break;
    }
    case "checks_passed": {
      compileState = "passed";
      compileSummary = "No new compile errors observed.";
      runtimeState = "passed";
      runtimeSummary =
        evidence.fileAttribution === "unverified_missing_files"
          ? `${evidence.summary} (Note: appliedFiles omitted; file-level HMR attribution not proven.)`
          : evidence.summary;
      break;
    }
  }

  const byKind = new Map<
    VerificationDimensionResult["dimension"],
    VerificationDimensionResult
  >();

  byKind.set("static_compile", {
    dimension: "static_compile",
    state: compileState,
    ...(evidenceVersion ? { evidenceVersion } : {}),
    summary: compileSummary,
  });
  byKind.set("frontend_runtime", {
    dimension: "frontend_runtime",
    state: runtimeState,
    ...(evidenceVersion ? { evidenceVersion } : {}),
    summary: runtimeSummary,
  });

  // Merge explicitly registered invariants with any required invariant IDs declared in plan
  const effectiveInvariantsMap = new Map<string, VerifiableInvariantRef>();
  for (const inv of options.invariants ?? []) {
    effectiveInvariantsMap.set(inv.id, inv);
  }
  for (const reqInvId of options.plan?.requiredInvariants ?? []) {
    if (!effectiveInvariantsMap.has(reqInvId)) {
      effectiveInvariantsMap.set(reqInvId, {
        id: reqInvId,
        description: `Required invariant "${reqInvId}" declared in VerificationPlan`,
        severity: "critical",
      });
    }
  }
  const effectiveInvariants = Array.from(effectiveInvariantsMap.values());

  // Wire ingested external tests, API contract, and invariants dimensions
  const externalDims = evaluateExternalEvidenceDimensions(
    options.externalEvidence ?? [],
    effectiveInvariants
  );
  for (const dim of externalDims) {
    byKind.set(dim.dimension, dim);
  }

  // Wire write_audit dimension
  if (options.writeAudit) {
    const audit = options.writeAudit;
    const hardFindings = audit.findings.filter(
      (f) => f.kind !== "skill_sync_suggested"
    );
    const skillHints = audit.findings.filter(
      (f) => f.kind === "skill_sync_suggested"
    );
    const uncovered = audit.uncoveredBaselineFiles ?? [];
    const hasUncovered = uncovered.length > 0;
    byKind.set("write_audit", {
      dimension: "write_audit",
      state: !audit.passed
        ? "failed"
        : hasUncovered
          ? "inconclusive"
          : "passed",
      evidenceVersion: audit.auditedAt,
      summary: !audit.passed
        ? `Post-hoc write_audit flagged ${hardFindings.length} finding(s): ${hardFindings.map((f) => `${f.kind}(${f.file})`).join(", ")}.`
        : hasUncovered
          ? `Post-hoc write_audit incomplete: baseline snapshot was unavailable for ${uncovered.length} file(s) (${uncovered.slice(0, 5).join(", ")}${uncovered.length > 5 ? ", ..." : ""}); uncaptured files are never treated as unmodified.`
          : skillHints.length > 0
            ? `Post-hoc write_audit passed with ${skillHints.length} advisory skill_sync_suggested hint(s).`
            : "Post-hoc write_audit passed with zero scope/security findings.",
    });
  } else {
    byKind.set("write_audit", {
      dimension: "write_audit",
      state: "not_run",
      summary: "Post-hoc write_audit has not been run for this change.",
    });
  }

  for (const extra of options.extraDimensions ?? []) {
    byKind.set(extra.dimension, extra);
  }

  const dimensions = Array.from(byKind.values());
  const plan = options.plan;
  const clonedPlan: VerificationPlan | undefined = plan
    ? {
        ...plan,
        watchedFiles: [...plan.watchedFiles],
        requiredDimensions: [...plan.requiredDimensions],
        requiredInvariants: [...plan.requiredInvariants],
        optionalDimensions: [...plan.optionalDimensions],
      }
    : undefined;

  // Determine which individual required invariants remain unsatisfied (if any)
  const computeMissingRequiredInvariants = (
    requiredIds: readonly string[]
  ): string[] => {
    if (requiredIds.length === 0) {
      return [];
    }
    const invDim = byKind.get("invariants");
    if (invDim?.state === "passed") {
      return [];
    }
    // Evaluate each required invariant individually against latest external evidence
    // so blockingReasons can name exact missing/unverified invariant IDs.
    const missing: string[] = [];
    for (const reqId of requiredIds) {
      const invRef = effectiveInvariantsMap.get(reqId);
      if (!invRef) {
        missing.push(reqId);
        continue;
      }
      const singleEval = evaluateExternalEvidenceDimensions(
        options.externalEvidence ?? [],
        [invRef]
      ).find((d) => d.dimension === "invariants");
      if (singleEval?.state !== "passed") {
        missing.push(reqId);
      }
    }
    return missing.length > 0 ? missing : [...requiredIds];
  };

  const blockingReasons: string[] = [];
  const missingRequiredDimensions: VerificationDimensionKind[] = [];
  const missingRequiredInvariants: string[] = [];

  const externalList = options.externalEvidence ?? [];
  const supersededEvidenceCount = externalList.filter(
    (e) => e.lifecycleStatus === "superseded"
  ).length;
  const testEvidences = externalList.filter(
    (e) =>
      e.tests.length > 0 ||
      e.provenance.source === "vitest_json" ||
      (e.attributionStatus !== "verified_match" && e.contractCheck === undefined)
  );
  const contractEvidences = externalList.filter(
    (e) =>
      e.contractCheck !== undefined || e.provenance.source === "openapi_diff"
  );
  const latestTestEvidence = testEvidences[testEvidences.length - 1];
  const latestContractEvidence = contractEvidences[contractEvidences.length - 1];
  const latestTestSuperseded =
    latestTestEvidence !== undefined &&
    (isEvidenceSupersededForDimension(latestTestEvidence, "external_tests") ||
      isEvidenceSupersededForDimension(latestTestEvidence, "invariants"));
  const latestContractSuperseded =
    latestContractEvidence !== undefined &&
    isEvidenceSupersededForDimension(latestContractEvidence, "api_contract");

  const isPlanSuperseded =
    plan !== undefined &&
    options.activeBaselineVersion !== undefined &&
    plan.baselineVersion !== options.activeBaselineVersion;
  const isSessionExpired =
    options.sessionInvalidation?.status === "expired" ||
    (options.activeBaselineVersion?.startsWith("expired:") ?? false);
  const isSessionSuperseded =
    options.sessionInvalidation?.status === "superseded" ||
    (options.activeBaselineVersion?.startsWith("superseded:") ?? false) ||
    latestTestSuperseded ||
    latestContractSuperseded;

  const driftedFiles = dedupPreserveOrder([
    ...(options.driftedFiles ?? []),
    ...(options.sessionInvalidation?.driftedFiles ?? []),
  ]);

  const evidenceLifecycle: "active" | "superseded" | "expired" =
    isSessionExpired
      ? "expired"
      : isPlanSuperseded || isSessionSuperseded || driftedFiles.length > 0
        ? "superseded"
        : "active";

  // 4-Tier Top-Level Verdict Priority:
  //   1. failed       — ANY dimension (including optional) is explicitly "failed"
  //   2. inconclusive — expired/superseded baselineVersion or evidence, OR any required dimension
  //                     (or submitted external evidence / legacy dimension) is "inconclusive"
  //   3. incomplete   — any required dimension != "passed", OR any required/registered invariant
  //                     not satisfied, OR no substantive (non-write_audit) pass
  //   4. passed       — all required dimensions & invariants passed (with non-empty substantive
  //                     requirement or confirmed fast-path baseline pass)
  for (const dim of dimensions) {
    if (dim.state === "failed") {
      blockingReasons.push(`[${dim.dimension}] ${dim.summary}`);
    }
  }

  let overallVerdict: OverallVerificationVerdict;
  if (blockingReasons.length > 0) {
    overallVerdict = "failed";
  } else {
    const effectiveRequiredDims = plan
      ? dedupPreserveOrder([
          ...plan.requiredDimensions,
          ...(plan.requiredInvariants.length > 0
            ? (["invariants"] as const)
            : []),
        ])
      : undefined;
    const effectiveRequiredSet = effectiveRequiredDims
      ? new Set<VerificationDimensionKind>(effectiveRequiredDims)
      : undefined;

    const inconclusiveDims = dimensions.filter((dim) => {
      if (dim.state !== "inconclusive") {
        return false;
      }
      if (!effectiveRequiredSet) {
        // Legacy mode without VerificationPlan: any inconclusive dimension blocks
        return true;
      }
      // With VerificationPlan: required dimensions OR explicitly submitted external evidence
      // (external_tests / api_contract / invariants) OR write_audit trigger inconclusive;
      // optional browser dimensions on backend-only plans do not poison backend verification.
      return (
        effectiveRequiredSet.has(dim.dimension) ||
        EXTERNAL_EVIDENCE_DIMENSIONS.has(dim.dimension) ||
        dim.dimension === "write_audit"
      );
    });

    if (
      isPlanSuperseded ||
      isSessionExpired ||
      isSessionSuperseded ||
      inconclusiveDims.length > 0
    ) {
      overallVerdict = "inconclusive";
      if (isPlanSuperseded && plan) {
        blockingReasons.push(
          `[plan] VerificationPlan baselineVersion "${plan.baselineVersion}" is superseded by active workspace version "${options.activeBaselineVersion}"; prior passing evidence cannot be reused.`
        );
      } else if (options.sessionInvalidation) {
        blockingReasons.push(`[session] ${options.sessionInvalidation.reason}`);
      } else if (isSessionExpired) {
        blockingReasons.push(
          `[session] Verification session "${evidence.changeId}" is expired (${options.activeBaselineVersion ?? `expired:${evidence.changeId}`}); prior passing evidence cannot be reused.`
        );
      } else if (isSessionSuperseded) {
        if (latestTestSuperseded && latestTestEvidence) {
          blockingReasons.push(
            `[external_tests] Prior test evidence was superseded${latestTestEvidence.supersededReason ? `: ${latestTestEvidence.supersededReason}` : "."}`
          );
        }
        if (latestContractSuperseded && latestContractEvidence) {
          blockingReasons.push(
            `[api_contract] Prior API contract evidence was superseded${latestContractEvidence.supersededReason ? `: ${latestContractEvidence.supersededReason}` : "."}`
          );
        }
        if (!latestTestSuperseded && !latestContractSuperseded) {
          blockingReasons.push(
            `[session] Workspace drift superseded prior verification evidence (${options.activeBaselineVersion ?? "superseded"}).`
          );
        }
      }
      for (const dim of inconclusiveDims) {
        blockingReasons.push(`[${dim.dimension}] ${dim.summary}`);
      }
    } else if (plan && effectiveRequiredDims) {
      // Tier 3 (Plan-driven): every required dimension & required invariant must pass
      for (const reqDim of effectiveRequiredDims) {
        const dim = byKind.get(reqDim);
        if (!dim || dim.state !== "passed") {
          missingRequiredDimensions.push(reqDim);
          blockingReasons.push(
            `[${reqDim}] Required dimension "${reqDim}" is ${dim?.state ?? "not_run"}: ${dim?.summary ?? "Not evaluated."}`
          );
        }
      }

      const uniqueReqInvariants = dedupPreserveOrder(plan.requiredInvariants);
      const unverifiedReqInvs =
        computeMissingRequiredInvariants(uniqueReqInvariants);
      for (const invId of unverifiedReqInvs) {
        missingRequiredInvariants.push(invId);
      }
      if (unverifiedReqInvs.length > 0) {
        blockingReasons.push(
          `[invariants] Missing required invariant(s): ${unverifiedReqInvs.join(", ")}.`
        );
      }

      // Also guard any extra registered invariants beyond plan.requiredInvariants
      const registeredInvIds = (options.invariants ?? []).map((i) => i.id);
      if (
        registeredInvIds.length > 0 &&
        byKind.get("invariants")?.state !== "passed" &&
        !missingRequiredDimensions.includes("invariants") &&
        unverifiedReqInvs.length === 0
      ) {
        blockingReasons.push(
          `[invariants] ${byKind.get("invariants")?.summary ?? "Registered invariants have not passed."}`
        );
      }

      // Guard: empty substantive required set or write_audit-only MUST NOT pass
      const substantiveRequiredDims = effectiveRequiredDims.filter((d) =>
        SUBSTANTIVE_VERIFICATION_DIMENSIONS.has(d)
      );
      const hasSubstantivePass = dimensions.some(
        (d) =>
          SUBSTANTIVE_VERIFICATION_DIMENSIONS.has(d.dimension) &&
          d.state === "passed"
      );
      const hasFastPathBaselinePass =
        origin === "pev_fast_path" &&
        byKind.get("static_compile")?.state === "passed" &&
        byKind.get("frontend_runtime")?.state === "passed";

      if (
        substantiveRequiredDims.length === 0 &&
        uniqueReqInvariants.length === 0 &&
        !hasFastPathBaselinePass
      ) {
        blockingReasons.push(
          '[plan] VerificationPlan defines no required substantive dimensions or invariants; auxiliary write_audit alone cannot endorse overallVerdict="passed".'
        );
      } else if (!hasSubstantivePass) {
        blockingReasons.push(
          '[verification] No substantive verification dimension has passed; write_audit alone cannot endorse overallVerdict="passed".'
        );
      }

      overallVerdict = blockingReasons.length > 0 ? "incomplete" : "passed";
    } else {
      // Tier 3 (Legacy fallback without explicit VerificationPlan):
      // Still strictly forbids write_audit alone from producing overallVerdict="passed".
      const pendingDims = dimensions.filter((d) => d.state === "pending");
      const hasUnverifiedRegisteredInvariants =
        (options.invariants?.length ?? 0) > 0 &&
        byKind.get("invariants")?.state !== "passed";
      const hasSubstantivePass = dimensions.some(
        (d) =>
          SUBSTANTIVE_VERIFICATION_DIMENSIONS.has(d.dimension) &&
          d.state === "passed"
      );

      if (
        pendingDims.length > 0 ||
        hasUnverifiedRegisteredInvariants ||
        !hasSubstantivePass
      ) {
        overallVerdict = "incomplete";
        for (const dim of pendingDims) {
          blockingReasons.push(`[${dim.dimension}] ${dim.summary}`);
        }
        if (hasUnverifiedRegisteredInvariants) {
          const registeredMissing = computeMissingRequiredInvariants(
            (options.invariants ?? []).map((i) => i.id)
          );
          for (const invId of registeredMissing) {
            missingRequiredInvariants.push(invId);
          }
          blockingReasons.push(
            `[invariants] ${byKind.get("invariants")?.summary ?? "Registered invariants have not passed."}`
          );
        }
        if (!hasSubstantivePass && pendingDims.length === 0) {
          const writeAuditPassed = byKind.get("write_audit")?.state === "passed";
          blockingReasons.push(
            writeAuditPassed
              ? '[verification] Only auxiliary write_audit passed; at least one substantive verification dimension must pass before overallVerdict="passed".'
              : "[verification] No substantive verification dimension has passed yet."
          );
        }
      } else {
        overallVerdict = "passed";
      }
    }
  }

  const activeDeliveryFailure = evidence.deliveryFailure ?? options.deliveryFailure;

  return {
    changeId: evidence.changeId,
    origin,
    legacyStatus: evidence.status,
    overallVerdict,
    blockingReasons,
    dimensions,
    ...(clonedPlan ? { plan: clonedPlan } : {}),
    ...(missingRequiredDimensions.length > 0
      ? { missingRequiredDimensions }
      : {}),
    ...(missingRequiredInvariants.length > 0
      ? { missingRequiredInvariants }
      : {}),
    ...(driftedFiles.length > 0 ? { driftedFiles } : {}),
    ...(evidenceLifecycle !== "active" ? { evidenceLifecycle } : {}),
    ...(supersededEvidenceCount > 0 ? { supersededEvidenceCount } : {}),
    ...(activeDeliveryFailure
      ? {
          deliveryFailure: {
            ...(activeDeliveryFailure.verificationId !== undefined
              ? { verificationId: activeDeliveryFailure.verificationId }
              : {}),
            kind: activeDeliveryFailure.kind,
            sequence: { ...activeDeliveryFailure.sequence },
            attempts: activeDeliveryFailure.attempts,
            reason: activeDeliveryFailure.reason,
            failedAt: activeDeliveryFailure.failedAt,
          },
        }
      : {}),
    manualReviewRequired: true,
    evaluatedAt: evidence.observedAt,
  };
}
