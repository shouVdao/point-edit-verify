import type {
  IngestedExternalEvidence,
  VerifiableInvariantRef,
  VerificationDimensionResult,
} from "@pev/protocol";
import { matchTestToInvariant } from "./invariant-matcher.js";

/**
 * Evaluates external test, API contract, and invariant verification dimensions
 * strictly respecting attribution provenance. Stale, mismatched-worktree, or
 * unversioned reports NEVER produce `"passed"`.
 */
export function evaluateExternalEvidenceDimensions(
  evidences: readonly IngestedExternalEvidence[],
  invariants: readonly VerifiableInvariantRef[] = []
): VerificationDimensionResult[] {
  const results: VerificationDimensionResult[] = [];

  const testEvidences = evidences.filter(
    (e) =>
      e.tests.length > 0 ||
      e.provenance.source === "vitest_json" ||
      (e.attributionStatus !== "verified_match" && e.contractCheck === undefined)
  );
  const contractEvidences = evidences.filter(
    (e) =>
      e.contractCheck !== undefined || e.provenance.source === "openapi_diff"
  );

  // 1. external_tests dimension
  if (testEvidences.length === 0) {
    results.push({
      dimension: "external_tests",
      state: "not_run",
      summary: "No external test results ingested for this change.",
    });
  } else {
    const latest = testEvidences[testEvidences.length - 1]!;
    if (latest.attributionStatus !== "verified_match") {
      results.push({
        dimension: "external_tests",
        state: "inconclusive",
        summary: `External test evidence rejected (${latest.attributionStatus}): ${latest.attributionReason}`,
      });
    } else {
      const failed = latest.tests.filter((t) => t.status === "failed");
      const passed = latest.tests.filter((t) => t.status === "passed");
      const skipped = latest.tests.filter((t) => t.status === "skipped");
      const versionTag = `${latest.provenance.source}@${latest.matchedFiles.length}files:${latest.provenance.reportedAt}`;
      const meta = latest.reportMetadata;
      const metadataFailureReasons: string[] = [];
      if (meta) {
        for (const suiteError of meta.suiteErrors) {
          metadataFailureReasons.push(
            `suite/runner error in ${suiteError.suiteFile}: ${suiteError.message}`
          );
        }
        if ((meta.numFailedTestSuites ?? 0) > 0) {
          metadataFailureReasons.push(
            `runner reported numFailedTestSuites=${meta.numFailedTestSuites}`
          );
        }
        if ((meta.numFailedTests ?? 0) > 0) {
          metadataFailureReasons.push(
            `runner reported numFailedTests=${meta.numFailedTests}`
          );
        }
      }

      if (failed.length > 0 || metadataFailureReasons.length > 0) {
        const detailParts: string[] = [];
        if (failed.length > 0) {
          detailParts.push(
            `${failed.length} external test(s) failed (${failed.map((f) => f.testId).join(", ")})`
          );
        }
        if (metadataFailureReasons.length > 0) {
          detailParts.push(metadataFailureReasons.join("; "));
        }
        results.push({
          dimension: "external_tests",
          state: "failed",
          evidenceVersion: versionTag,
          summary: `${detailParts.join(". ")}.`,
        });
      } else if (meta && meta.success === false) {
        results.push({
          dimension: "external_tests",
          state: "inconclusive",
          evidenceVersion: versionTag,
          summary:
            "External test report declared success=false without a concrete failed assertion or suite/runner error detail; it cannot be trusted as passed.",
        });
      } else if (meta && !meta.countsConsistent) {
        results.push({
          dimension: "external_tests",
          state: "inconclusive",
          evidenceVersion: versionTag,
          summary: `External test report counters contradict parsed assertion results: ${
            meta.countContradictions.length > 0
              ? meta.countContradictions.join("; ")
              : "report declared countsConsistent=false"
          }.`,
        });
      } else if (latest.tests.length === 0) {
        results.push({
          dimension: "external_tests",
          state: "inconclusive",
          evidenceVersion: versionTag,
          summary: "Ingested test report contained 0 test cases.",
        });
      } else if (passed.length > 0) {
        results.push({
          dimension: "external_tests",
          state: "passed",
          evidenceVersion: versionTag,
          summary:
            skipped.length > 0
              ? `${passed.length} external test(s) passed against verified file hashes; ${skipped.length} test(s) were skipped.`
              : `${passed.length} external test(s) passed against verified file hashes.`,
        });
      } else {
        results.push({
          dimension: "external_tests",
          state: "inconclusive",
          evidenceVersion: versionTag,
          summary: "All ingested external tests were skipped; none executed.",
        });
      }
    }
  }

  // 2. api_contract dimension
  if (contractEvidences.length === 0) {
    results.push({
      dimension: "api_contract",
      state: "not_run",
      summary: "No API contract check ingested for this change.",
    });
  } else {
    const latest = contractEvidences[contractEvidences.length - 1]!;
    if (latest.attributionStatus !== "verified_match") {
      results.push({
        dimension: "api_contract",
        state: "inconclusive",
        summary: `API contract evidence rejected (${latest.attributionStatus}): ${latest.attributionReason}`,
      });
    } else if (!latest.contractCheck) {
      results.push({
        dimension: "api_contract",
        state: "inconclusive",
        summary: "Ingested contract report contained no contractCheck payload.",
      });
    } else {
      const cc = latest.contractCheck;
      const versionTag = `${cc.contractFile}@${latest.provenance.reportedAt}`;
      const hasUnchecked =
        (cc.uncheckedAreas !== undefined && cc.uncheckedAreas.length > 0) ||
        cc.coverageStatus === "partial";
      // Never allow partial/unchecked OpenAPI diff coverage to silently pass as "passed"
      const effectiveState =
        cc.status === "passed" && hasUnchecked ? "inconclusive" : cc.status;
      const detailParts: string[] = [];
      if (cc.breakingChanges && cc.breakingChanges.length > 0) {
        detailParts.push(`breaking: ${cc.breakingChanges.join("; ")}`);
      }
      if (cc.uncheckedAreas && cc.uncheckedAreas.length > 0) {
        detailParts.push(`unchecked: ${cc.uncheckedAreas.join("; ")}`);
      }
      results.push({
        dimension: "api_contract",
        state: effectiveState,
        evidenceVersion: versionTag,
        summary:
          detailParts.length > 0
            ? `${cc.summary} [${detailParts.join(" | ")}]`
            : cc.summary,
      });
    }
  }

  // 3. invariants dimension (correlates registered VerifiableInvariantRef[] strictly against the LATEST test evidence)
  if (invariants.length === 0) {
    results.push({
      dimension: "invariants",
      state: "not_run",
      summary:
        "No registered invariants for this change; manual review still required where applicable.",
    });
  } else if (testEvidences.length === 0) {
    results.push({
      dimension: "invariants",
      state: "not_run",
      summary: `Invariant(s) lack verified automated evidence (manual check required): ${invariants.map((i) => i.id).join(", ")}.`,
    });
  } else {
    const latestTestEvidence = testEvidences[testEvidences.length - 1]!;
    if (latestTestEvidence.attributionStatus !== "verified_match") {
      results.push({
        dimension: "invariants",
        state: "inconclusive",
        summary: `Latest test evidence failed version attribution (${latestTestEvidence.attributionStatus}); invariant(s) unverified: ${invariants.map((i) => i.id).join(", ")}.`,
      });
    } else {
      const verifiedTests = latestTestEvidence.tests;
      const reportMetadata = latestTestEvidence.reportMetadata;
      const reportIntegrityReasons: string[] = [];
      if (reportMetadata) {
        if (reportMetadata.suiteErrors.length > 0) {
          reportIntegrityReasons.push(
            `${reportMetadata.suiteErrors.length} suite/runner error(s)`
          );
        }
        if ((reportMetadata.numFailedTestSuites ?? 0) > 0) {
          reportIntegrityReasons.push(
            `${reportMetadata.numFailedTestSuites} failed suite(s)`
          );
        }
        if ((reportMetadata.numFailedTests ?? 0) > 0) {
          reportIntegrityReasons.push(
            `${reportMetadata.numFailedTests} failed test(s) reported by counter`
          );
        }
        if (reportMetadata.success === false) {
          reportIntegrityReasons.push("runner declared success=false");
        }
        if (!reportMetadata.countsConsistent) {
          reportIntegrityReasons.push("report counters contradict parsed assertions");
        }
      }
      const failedInvariants: string[] = [];
      const passedInvariants: string[] = [];
      const inconclusiveInvariants: string[] = [];
      const unverifiedInvariants: string[] = [];

      for (const inv of invariants) {
        const matchingTests = verifiedTests.filter((t) =>
          matchTestToInvariant(t, inv)
        );

        if (matchingTests.some((t) => t.status === "failed")) {
          failedInvariants.push(inv.id);
        } else if (matchingTests.some((t) => t.status === "skipped")) {
          inconclusiveInvariants.push(inv.id);
        } else if (matchingTests.some((t) => t.status === "passed")) {
          if (reportIntegrityReasons.length > 0) {
            inconclusiveInvariants.push(inv.id);
          } else {
            passedInvariants.push(inv.id);
          }
        } else {
          unverifiedInvariants.push(inv.id);
        }
      }

      if (failedInvariants.length > 0) {
        results.push({
          dimension: "invariants",
          state: "failed",
          summary: `Invariant check failed for: ${failedInvariants.join(", ")}.`,
        });
      } else if (inconclusiveInvariants.length > 0) {
        results.push({
          dimension: "invariants",
          state: "inconclusive",
          summary: `Invariant(s) not conclusively verified (target test skipped${
            reportIntegrityReasons.length > 0
              ? ` or report integrity issue: ${reportIntegrityReasons.join("; ")}`
              : ""
          }): ${inconclusiveInvariants.join(", ")}.`,
        });
      } else if (unverifiedInvariants.length > 0) {
        results.push({
          dimension: "invariants",
          state: "not_run",
          summary: `Invariant(s) lack verified automated evidence (manual check required): ${unverifiedInvariants.join(", ")}.`,
        });
      } else {
        results.push({
          dimension: "invariants",
          state: "passed",
          summary: `All ${passedInvariants.length} registered invariant(s) verified by attributed test evidence (${passedInvariants.join(", ")}).`,
        });
      }
    }
  }

  return results;
}
