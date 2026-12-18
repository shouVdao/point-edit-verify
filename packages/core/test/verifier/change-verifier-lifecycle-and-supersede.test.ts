import { describe, expect, it } from "vitest";
import type {
  IngestedExternalEvidence,
  VerifiableInvariantRef,
  WriteAuditReport,
} from "@pev/protocol";
import {
  ChangeVerifier,
  buildMultiDimensionalSummary,
  createVerificationPlan,
} from "../../src/index.js";

const CRITICAL_INVARIANT: VerifiableInvariantRef = {
  id: "inventory-deduct-once",
  description: "Repeated pay clicks must deduct inventory at most once",
  severity: "critical",
  verification: {
    type: "vitest",
    testFile: "test/payment-idempotency.test.ts",
    testId: "payment.idempotency.deduct-once",
  },
};

function makeCombinedEvidence(
  changeId: string,
  hashes: Record<string, string>,
  options: { includeContract?: boolean; reportedAt?: string } = {}
): IngestedExternalEvidence {
  return {
    changeId,
    ingestedAt: options.reportedAt ?? "2026-12-18T12:00:05.000Z",
    attributionStatus: "verified_match",
    attributionReason: "All file hashes matched.",
    provenance: {
      source: "vitest_json",
      worktreeRoot: "/repo",
      fileHashes: hashes,
      reportedAt: options.reportedAt ?? "2026-12-18T12:00:05.000Z",
    },
    matchedFiles: Object.keys(hashes),
    mismatchedFiles: [],
    tests: [
      {
        testId: "test/payment-idempotency.test.ts::payment.idempotency.deduct-once",
        name: "payment.idempotency.deduct-once",
        status: "passed",
        file: "test/payment-idempotency.test.ts",
        invariantIds: ["inventory-deduct-once"],
      },
    ],
    ...(options.includeContract
      ? {
          contractCheck: {
            contractFile: "contracts/checkout.openapi.json",
            status: "passed" as const,
            coverageStatus: "full" as const,
            summary: "OpenAPI contract compatible.",
          },
        }
      : {}),
  };
}

describe("v0.3 M1.2-3 & M1.2-4: ChangeVerifier lifecycle disposal, superseded evidence & uncovered write_audit honesty", () => {
  it("disposeChange and clear atomically purge all 5 internal maps without cross-change interference", () => {
    const verifier = new ChangeVerifier();
    const planA = createVerificationPlan({
      changeId: "chg-a",
      watchedFiles: ["server/a.ts"],
      origin: "external_agent",
      invariants: [CRITICAL_INVARIANT],
      hasConnectedBrowser: false,
      baselineVersion: "rev-a1",
    });
    const planB = createVerificationPlan({
      changeId: "chg-b",
      watchedFiles: ["server/b.ts"],
      origin: "external_agent",
      hasConnectedBrowser: false,
      baselineVersion: "rev-b1",
    });

    verifier.setVerificationPlan(planA);
    verifier.registerInvariants("chg-a", [CRITICAL_INVARIANT]);
    verifier.captureBaseline({
      changeId: "chg-a",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-18T12:00:00.000Z",
      expectedFiles: ["server/a.ts"],
      viewport: { width: 1280, height: 720 },
      existingFingerprints: [],
    });
    verifier.recordExternalEvidence(
      makeCombinedEvidence("chg-a", { "server/a.ts": "a".repeat(64) })
    );
    verifier.recordWriteAudit("chg-a", {
      auditedAt: "2026-12-18T12:00:06.000Z",
      permissionLayer: "write_audit",
      disclaimer: "post-hoc",
      passed: true,
      findings: [],
    });

    verifier.setVerificationPlan(planB);
    expect(verifier.hasChange("chg-a")).toBe(true);
    expect(verifier.hasChange("chg-b")).toBe(true);

    // Dispose chg-a -> all 5 maps cleared for chg-a, chg-b untouched
    expect(verifier.disposeChange("chg-a")).toBe(true);
    expect(verifier.disposeChange("chg-a")).toBe(false);
    expect(verifier.hasChange("chg-a")).toBe(false);
    expect(verifier.getBaseline("chg-a")).toBeUndefined();
    expect(verifier.getVerificationPlan("chg-a")).toBeUndefined();
    expect(verifier.getExternalEvidence("chg-a")).toEqual([]);
    expect(verifier.getRegisteredInvariants("chg-a")).toEqual([]);
    expect(verifier.getWriteAudit("chg-a")).toBeUndefined();

    expect(verifier.hasChange("chg-b")).toBe(true);
    verifier.clear();
    expect(verifier.hasChange("chg-b")).toBe(false);
  });

  it("supersedeExternalEvidence separates historical vs active evidence and blocks reuse even without activeBaselineVersion", () => {
    const verifier = new ChangeVerifier();
    const changeId = "chg-sup-1";
    verifier.setVerificationPlan(
      createVerificationPlan({
        changeId,
        watchedFiles: ["server/checkout.ts"],
        origin: "external_agent",
        invariants: [CRITICAL_INVARIANT],
        hasConnectedBrowser: false,
        baselineVersion: "rev-1",
      })
    );
    verifier.registerInvariants(changeId, [CRITICAL_INVARIANT]);

    verifier.recordExternalEvidence(
      makeCombinedEvidence(changeId, { "server/checkout.ts": "1".repeat(64) })
    );

    const passedBefore = verifier.evaluate({
      changeId,
      connectedTabIds: [],
      origin: "external_agent",
    });
    expect(passedBefore.summaryDimensions?.overallVerdict).toBe("passed");
    expect(verifier.getActiveExternalEvidence(changeId)).toHaveLength(1);

    // Mark superseded due to file drift
    const count = verifier.supersedeExternalEvidence(changeId, {
      reason: "File server/checkout.ts modified after passing run",
      driftedFiles: ["server/checkout.ts"],
      at: "2026-12-18T12:01:00.000Z",
    });
    expect(count).toBe(1);
    expect(verifier.getExternalEvidence(changeId)).toHaveLength(1);
    expect(verifier.getExternalEvidence(changeId)[0]?.lifecycleStatus).toBe(
      "superseded"
    );
    expect(verifier.getActiveExternalEvidence(changeId)).toHaveLength(0);

    // Even when activeBaselineVersion is omitted, superseded latest evidence MUST NOT pass!
    const afterSupersede = verifier.evaluate({
      changeId,
      connectedTabIds: [],
      origin: "external_agent",
    });
    expect(afterSupersede.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(afterSupersede.summaryDimensions?.evidenceLifecycle).toBe(
      "superseded"
    );
    expect(afterSupersede.summaryDimensions?.supersededEvidenceCount).toBe(1);
    expect(
      afterSupersede.summaryDimensions?.blockingReasons.some((r) =>
        r.includes("superseded")
      )
    ).toBe(true);

    // Ingest fresh passing evidence -> restores passed while keeping historical superseded record!
    verifier.recordExternalEvidence(
      makeCombinedEvidence(
        changeId,
        { "server/checkout.ts": "2".repeat(64) },
        { reportedAt: "2026-12-18T12:02:00.000Z" }
      )
    );
    expect(verifier.getExternalEvidence(changeId)).toHaveLength(2);
    expect(verifier.getActiveExternalEvidence(changeId)).toHaveLength(1);

    const afterFresh = verifier.evaluate({
      changeId,
      connectedTabIds: [],
      origin: "external_agent",
    });
    expect(afterFresh.summaryDimensions?.overallVerdict).toBe("passed");
    expect(afterFresh.summaryDimensions?.supersededEvidenceCount).toBe(1);
  });

  it("scopes supersededDimensions on combined test+contract records so untouched contract checks survive code-only re-verification", () => {
    const verifier = new ChangeVerifier();
    const changeId = "chg-partial-drift";
    verifier.setVerificationPlan(
      createVerificationPlan({
        changeId,
        watchedFiles: ["server/checkout.ts", "contracts/checkout.openapi.json"],
        origin: "external_agent",
        invariants: [CRITICAL_INVARIANT],
        hasConnectedBrowser: false,
        baselineVersion: "rev-p1",
      })
    );
    verifier.registerInvariants(changeId, [CRITICAL_INVARIANT]);

    verifier.recordExternalEvidence(
      makeCombinedEvidence(
        changeId,
        {
          "server/checkout.ts": "1".repeat(64),
          "contracts/checkout.openapi.json": "c".repeat(64),
        },
        { includeContract: true }
      )
    );
    expect(
      verifier.evaluate({
        changeId,
        connectedTabIds: [],
        origin: "external_agent",
      }).summaryDimensions?.overallVerdict
    ).toBe("passed");

    // Only code file drifted; OpenAPI contract file did NOT change
    verifier.supersedeExternalEvidence(changeId, {
      reason: "Code modified",
      driftedFiles: ["server/checkout.ts"],
    });
    const hist = verifier.getExternalEvidence(changeId)[0]!;
    expect(hist.lifecycleStatus).toBe("superseded");
    expect(hist.supersededDimensions).toEqual(["external_tests", "invariants"]);

    // Fresh test-only evidence (without re-running contract diff) restores passed
    verifier.recordExternalEvidence(
      makeCombinedEvidence(
        changeId,
        {
          "server/checkout.ts": "2".repeat(64),
          "contracts/checkout.openapi.json": "c".repeat(64),
        },
        { includeContract: false, reportedAt: "2026-12-18T12:02:00.000Z" }
      )
    );
    expect(
      verifier.evaluate({
        changeId,
        connectedTabIds: [],
        origin: "external_agent",
      }).summaryDimensions?.overallVerdict
    ).toBe("passed");

    // Now if the contract file itself drifts, api_contract MUST become superseded & block passed!
    verifier.supersedeExternalEvidence(changeId, {
      reason: "Contract modified",
      driftedFiles: ["contracts/checkout.openapi.json"],
    });
    const afterContractDrift = verifier.evaluate({
      changeId,
      connectedTabIds: [],
      origin: "external_agent",
    });
    expect(afterContractDrift.summaryDimensions?.overallVerdict).toBe(
      "inconclusive"
    );
    expect(
      afterContractDrift.summaryDimensions?.blockingReasons.some((r) =>
        r.includes("[api_contract]")
      )
    ).toBe(true);
  });

  it("degrades write_audit to inconclusive when uncoveredBaselineFiles is non-empty, and preserves expired tombstone verdicts after plan disposal", () => {
    const baseEvidence = {
      changeId: "chg-uncovered",
      status: "no_browser_connected" as const,
      crossedFullReload: false,
      newErrors: [],
      suspectedLayoutAnomalies: [],
      summary: "No browser connected.",
      observedAt: "2026-12-18T12:00:10.000Z",
    };

    const plan = createVerificationPlan({
      changeId: "chg-uncovered",
      watchedFiles: ["server/checkout.ts"],
      origin: "external_agent",
      invariants: [CRITICAL_INVARIANT],
      hasConnectedBrowser: false,
      baselineVersion: "rev-u1",
    });
    const testEv = makeCombinedEvidence("chg-uncovered", {
      "server/checkout.ts": "1".repeat(64),
    });

    const uncoveredAudit: WriteAuditReport = {
      auditedAt: "2026-12-18T12:00:11.000Z",
      permissionLayer: "write_audit",
      disclaimer: "post-hoc",
      passed: true,
      findings: [],
      uncoveredBaselineFiles: ["server/big-file.ts"],
    };

    const summary = buildMultiDimensionalSummary(baseEvidence, {
      origin: "external_agent",
      plan,
      invariants: [CRITICAL_INVARIANT],
      externalEvidence: [testEv],
      writeAudit: uncoveredAudit,
    });
    expect(
      summary.dimensions.find((d) => d.dimension === "write_audit")?.state
    ).toBe("inconclusive");
    expect(summary.overallVerdict).toBe("inconclusive");

    // Hard finding still wins Tier-1 priority ("failed") even when uncoveredBaselineFiles is present
    const failedWithUncovered = buildMultiDimensionalSummary(baseEvidence, {
      origin: "external_agent",
      plan,
      invariants: [CRITICAL_INVARIANT],
      externalEvidence: [testEv],
      writeAudit: {
        ...uncoveredAudit,
        passed: false,
        findings: [
          {
            kind: "out_of_scope_write",
            file: "server/other.ts",
            severity: "high",
            message: "Out of scope",
          },
        ],
      },
    });
    expect(failedWithUncovered.overallVerdict).toBe("failed");

    // Expired tombstone after plan disposal (plan === undefined) MUST still return inconclusive + expired lifecycle!
    const expiredSummary = buildMultiDimensionalSummary(baseEvidence, {
      origin: "external_agent",
      activeBaselineVersion: "expired:rev-u1",
      sessionInvalidation: {
        status: "expired",
        reason: "External session expired and was pruned (expired:rev-u1).",
      },
    });
    expect(expiredSummary.overallVerdict).toBe("inconclusive");
    expect(expiredSummary.evidenceLifecycle).toBe("expired");
    expect(
      expiredSummary.blockingReasons.some((r) => r.includes("expired:"))
    ).toBe(true);
  });
});
