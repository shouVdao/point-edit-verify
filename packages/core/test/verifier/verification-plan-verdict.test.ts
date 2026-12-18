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

describe("M1.1-1: VerificationPlan & 4-Tier Top-Level Verdict Strategy", () => {
  const criticalInvariant: VerifiableInvariantRef = {
    id: "inventory-deduct-once",
    description: "Same order can only deduct inventory once",
    severity: "critical",
    verification: {
      type: "test_id",
      testId: "payment.idempotency.deduct-once",
      testFile: "test/payment-idempotency.test.ts",
      executableByPev: false,
    },
  };

  const secondaryInvariant: VerifiableInvariantRef = {
    id: "audit-log-written",
    description: "Every payment writes an audit log entry",
    severity: "critical",
    verification: {
      type: "test_id",
      testId: "payment.audit.log-written",
      testFile: "test/payment-audit.test.ts",
      executableByPev: false,
    },
  };

  const passingWriteAudit: WriteAuditReport = {
    auditedAt: "2026-12-18T12:00:00.000Z",
    allowedFiles: ["server/checkout-service.ts"],
    modifiedFiles: ["server/checkout-service.ts"],
    findings: [],
    passed: true,
    summary: "All modified files are within allowed scope.",
  };

  const failingWriteAudit: WriteAuditReport = {
    auditedAt: "2026-12-18T12:00:00.000Z",
    allowedFiles: ["server/checkout-service.ts"],
    modifiedFiles: ["server/checkout-service.ts", "server/unrelated.ts"],
    findings: [
      {
        kind: "out_of_scope_write",
        severity: "error",
        file: "server/unrelated.ts",
        message: "File modified outside allowedFiles.",
      },
    ],
    passed: false,
    summary: "Out-of-scope write detected.",
  };

  const makeVerifiedTestEvidence = (
    changeId: string,
    tests: IngestedExternalEvidence["tests"]
  ): IngestedExternalEvidence => ({
    changeId,
    ingestedAt: "2026-12-18T12:00:05.000Z",
    attributionStatus: "verified_match",
    attributionReason: "Verified live disk SHA-256.",
    provenance: {
      source: "vitest_json",
      worktreeRoot: "/repo/app",
      fileHashes: { "server/checkout-service.ts": "a".repeat(64) },
      reportedAt: "2026-12-18T12:00:05.000Z",
    },
    matchedFiles: ["server/checkout-service.ts"],
    mismatchedFiles: [],
    tests,
  });

  const makeVerifiedContractEvidence = (
    changeId: string,
    status: "passed" | "failed" | "inconclusive" = "passed"
  ): IngestedExternalEvidence => ({
    changeId,
    ingestedAt: "2026-12-18T12:00:05.000Z",
    attributionStatus: "verified_match",
    attributionReason: "Verified live disk SHA-256.",
    provenance: {
      source: "openapi_diff",
      worktreeRoot: "/repo/app",
      fileHashes: { "contracts/checkout.openapi.json": "b".repeat(64) },
      reportedAt: "2026-12-18T12:00:05.000Z",
    },
    matchedFiles: ["contracts/checkout.openapi.json"],
    mismatchedFiles: [],
    tests: [],
    contractCheck: {
      contractFile: "contracts/checkout.openapi.json",
      status,
      ...(status === "failed"
        ? { breakingChanges: ["Removed required response field"] }
        : {}),
      ...(status === "inconclusive"
        ? {
            uncheckedAreas: ["Changed unsupported schema keyword oneOf"],
            coverageStatus: "partial" as const,
          }
        : { coverageStatus: "full" as const }),
      summary: `Contract check ${status}.`,
    },
  });

  it("Scenario 1 (PEV frontend fast-path): passes on confirmed browser baseline without requiring external tests, but fails if any optional dimension fails", () => {
    const verifier = new ChangeVerifier();
    const plan = createVerificationPlan({
      changeId: "chg-fast-1",
      watchedFiles: ["src/components/PayButton.tsx"],
      origin: "pev_fast_path",
      hasConnectedBrowser: true,
      baselineVersion: "rev-fast-1",
      createdAt: "2026-12-18T12:00:00.000Z",
    });

    expect(plan.requiredDimensions).toEqual([
      "static_compile",
      "frontend_runtime",
    ]);
    expect(plan.optionalDimensions).toContain("write_audit");
    expect(plan.optionalDimensions).toContain("external_tests");

    verifier.setVerificationPlan(plan);
    verifier.captureBaseline({
      changeId: "chg-fast-1",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-18T12:00:00.000Z",
      expectedFiles: ["src/components/PayButton.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });

    const passed = verifier.evaluate({
      changeId: "chg-fast-1",
      connectedTabIds: ["tab-1"],
      origin: "pev_fast_path",
      activeBaselineVersion: "rev-fast-1",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-18T12:00:01.000Z",
        updateApplied: true,
        appliedFiles: ["/src/components/PayButton.tsx?t=1"],
        crossedFullReload: false,
        events: [],
      },
    });
    expect(passed.status).toBe("checks_passed");
    expect(passed.summaryDimensions?.overallVerdict).toBe("passed");
    expect(passed.summaryDimensions?.blockingReasons).toEqual([]);
    expect(passed.summaryDimensions?.plan?.baselineVersion).toBe("rev-fast-1");
    expect(passed.summaryDimensions?.manualReviewRequired).toBe(true);

    // Priority 1: even an optional dimension failing (write_audit) MUST override to "failed"
    verifier.recordWriteAudit("chg-fast-1", failingWriteAudit);
    const failedOptional = verifier.evaluate({
      changeId: "chg-fast-1",
      connectedTabIds: ["tab-1"],
      origin: "pev_fast_path",
      activeBaselineVersion: "rev-fast-1",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-18T12:00:02.000Z",
        updateApplied: true,
        appliedFiles: ["/src/components/PayButton.tsx?t=1"],
        crossedFullReload: false,
        events: [],
      },
    });
    expect(failedOptional.summaryDimensions?.overallVerdict).toBe("failed");
    expect(
      failedOptional.summaryDimensions?.blockingReasons.some((r) =>
        r.includes("[write_audit]")
      )
    ).toBe(true);
  });

  it("Scenario 2 (External agent pure backend): moves frontend_runtime to optionalDimensions so missing or timed-out browser does not block passing backend verification", () => {
    const verifier = new ChangeVerifier();
    const plan = createVerificationPlan({
      changeId: "chg-backend-1",
      watchedFiles: [
        "server/checkout-service.ts",
        "contracts/checkout.openapi.json",
      ],
      origin: "external_agent",
      invariants: [criticalInvariant],
      hasConnectedBrowser: false,
      baselineVersion: "rev-be-1",
      createdAt: "2026-12-18T12:00:00.000Z",
    });

    expect(plan.requiredDimensions).toEqual([
      "external_tests",
      "invariants",
      "api_contract",
    ]);
    expect(plan.requiredInvariants).toEqual(["inventory-deduct-once"]);
    expect(plan.optionalDimensions).toContain("frontend_runtime");
    expect(plan.optionalDimensions).toContain("static_compile");
    expect(plan.optionalDimensions).toContain("write_audit");

    verifier.setVerificationPlan(plan);
    verifier.registerInvariants("chg-backend-1", [criticalInvariant]);

    // Before tests/contract run, even with passing write_audit -> MUST be incomplete!
    verifier.recordWriteAudit("chg-backend-1", passingWriteAudit);
    const beforeEvidence = verifier.evaluate({
      changeId: "chg-backend-1",
      connectedTabIds: [],
      origin: "external_agent",
      activeBaselineVersion: "rev-be-1",
    });
    expect(beforeEvidence.summaryDimensions?.overallVerdict).toBe("incomplete");
    expect(beforeEvidence.summaryDimensions?.missingRequiredDimensions).toEqual([
      "external_tests",
      "invariants",
      "api_contract",
    ]);
    expect(beforeEvidence.summaryDimensions?.missingRequiredInvariants).toEqual([
      "inventory-deduct-once",
    ]);

    // After verified tests + invariant + contract pass (still NO browser!) -> passed!
    verifier.recordExternalEvidence(
      makeVerifiedTestEvidence("chg-backend-1", [
        {
          testId: "payment.idempotency.deduct-once",
          name: "payment.idempotency.deduct-once",
          status: "passed",
          file: "test/payment-idempotency.test.ts",
          invariantIds: ["inventory-deduct-once"],
        },
      ])
    );
    verifier.recordExternalEvidence(
      makeVerifiedContractEvidence("chg-backend-1", "passed")
    );

    const passedHeadless = verifier.evaluate({
      changeId: "chg-backend-1",
      connectedTabIds: [],
      origin: "external_agent",
      activeBaselineVersion: "rev-be-1",
    });
    expect(passedHeadless.status).toBe("no_browser_connected");
    expect(passedHeadless.summaryDimensions?.overallVerdict).toBe("passed");
    expect(passedHeadless.summaryDimensions?.blockingReasons).toEqual([]);

    // Even if an unrelated browser tab happens to be open and hits hmr_timeout (optional browser inconclusive),
    // a pure-backend VerificationPlan MUST NOT be poisoned into inconclusive.
    const passedWithOptionalBrowserTimeout = verifier.evaluate({
      changeId: "chg-backend-1",
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      origin: "external_agent",
      activeBaselineVersion: "rev-be-1",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-18T12:00:08.000Z",
        updateApplied: false,
        crossedFullReload: false,
        timedOut: true,
        events: [],
      },
    });
    expect(passedWithOptionalBrowserTimeout.status).toBe("hmr_timeout");
    expect(
      passedWithOptionalBrowserTimeout.summaryDimensions?.overallVerdict
    ).toBe("passed");
  });

  it("Scenario 3 (External agent fullstack): enforces browser + tests + invariants + contract and enforces failed > inconclusive > incomplete > passed", () => {
    const verifier = new ChangeVerifier();
    const plan = createVerificationPlan({
      changeId: "chg-fs-1",
      watchedFiles: [
        "src/features/checkout/PayButton.tsx",
        "server/checkout-service.ts",
        "contracts/checkout.openapi.json",
      ],
      origin: "external_agent",
      invariants: [criticalInvariant, secondaryInvariant],
      hasConnectedBrowser: true,
      baselineVersion: "rev-fs-1",
      createdAt: "2026-12-18T12:00:00.000Z",
    });

    expect(plan.requiredDimensions).toEqual([
      "static_compile",
      "frontend_runtime",
      "external_tests",
      "invariants",
      "api_contract",
    ]);
    expect(plan.requiredInvariants).toEqual([
      "inventory-deduct-once",
      "audit-log-written",
    ]);

    verifier.setVerificationPlan(plan);
    verifier.registerInvariants("chg-fs-1", [
      criticalInvariant,
      secondaryInvariant,
    ]);
    verifier.captureBaseline({
      changeId: "chg-fs-1",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-18T12:00:00.000Z",
      expectedFiles: ["src/features/checkout/PayButton.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });

    const greenObs = {
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-18T12:00:02.000Z",
      updateApplied: true,
      appliedFiles: ["/src/features/checkout/PayButton.tsx?t=1"],
      crossedFullReload: false,
      events: [],
    };

    // 1. Browser green, tests & contract not run -> incomplete (lists every gap)
    const browserOnly = verifier.evaluate({
      changeId: "chg-fs-1",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      activeBaselineVersion: "rev-fs-1",
      observation: greenObs,
    });
    expect(browserOnly.summaryDimensions?.overallVerdict).toBe("incomplete");
    expect(browserOnly.summaryDimensions?.missingRequiredDimensions).toEqual([
      "external_tests",
      "invariants",
      "api_contract",
    ]);
    expect(browserOnly.summaryDimensions?.missingRequiredInvariants).toEqual([
      "inventory-deduct-once",
      "audit-log-written",
    ]);

    // 2. Only 1 of 2 required invariants satisfied -> still incomplete, names exact missing invariant
    verifier.recordExternalEvidence(
      makeVerifiedTestEvidence("chg-fs-1", [
        {
          testId: "payment.idempotency.deduct-once",
          name: "payment.idempotency.deduct-once",
          status: "passed",
          file: "test/payment-idempotency.test.ts",
          invariantIds: ["inventory-deduct-once"],
        },
      ])
    );
    verifier.recordExternalEvidence(
      makeVerifiedContractEvidence("chg-fs-1", "passed")
    );
    const partialInvs = verifier.evaluate({
      changeId: "chg-fs-1",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      activeBaselineVersion: "rev-fs-1",
      observation: greenObs,
    });
    expect(partialInvs.summaryDimensions?.overallVerdict).toBe("incomplete");
    expect(partialInvs.summaryDimensions?.missingRequiredInvariants).toEqual([
      "audit-log-written",
    ]);
    expect(
      partialInvs.summaryDimensions?.blockingReasons.some((r) =>
        r.includes("audit-log-written")
      )
    ).toBe(true);

    // 3. Both required invariants satisfied -> passed!
    verifier.recordExternalEvidence(
      makeVerifiedTestEvidence("chg-fs-1", [
        {
          testId: "payment.idempotency.deduct-once",
          name: "payment.idempotency.deduct-once",
          status: "passed",
          file: "test/payment-idempotency.test.ts",
          invariantIds: ["inventory-deduct-once"],
        },
        {
          testId: "payment.audit.log-written",
          name: "payment.audit.log-written",
          status: "passed",
          file: "test/payment-audit.test.ts",
          invariantIds: ["audit-log-written"],
        },
      ])
    );
    const allGreen = verifier.evaluate({
      changeId: "chg-fs-1",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      activeBaselineVersion: "rev-fs-1",
      observation: greenObs,
    });
    expect(allGreen.summaryDimensions?.overallVerdict).toBe("passed");
    expect(allGreen.summaryDimensions?.blockingReasons).toEqual([]);
    expect(allGreen.summaryDimensions?.missingRequiredDimensions).toBeUndefined();
    expect(allGreen.summaryDimensions?.missingRequiredInvariants).toBeUndefined();

    // 4. Required browser dimension times out -> Priority 2 inconclusive (even though tests & contract passed)
    const browserTimedOut = verifier.evaluate({
      changeId: "chg-fs-1",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      activeBaselineVersion: "rev-fs-1",
      observation: {
        ...greenObs,
        updateApplied: false,
        timedOut: true,
      },
    });
    expect(browserTimedOut.summaryDimensions?.overallVerdict).toBe("inconclusive");

    // 5. Priority 1 (failed) beats Priority 2 (inconclusive)
    verifier.recordExternalEvidence(
      makeVerifiedContractEvidence("chg-fs-1", "failed")
    );
    const failedBeatsInconclusive = verifier.evaluate({
      changeId: "chg-fs-1",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      activeBaselineVersion: "rev-fs-1",
      observation: {
        ...greenObs,
        updateApplied: false,
        timedOut: true,
      },
    });
    expect(failedBeatsInconclusive.summaryDimensions?.overallVerdict).toBe(
      "failed"
    );
  });

  it("Scenario 4 (write_audit-only anti-false-green): NEVER returns passed when only write_audit passed — with or without a VerificationPlan", () => {
    const noBrowserEvidence = {
      changeId: "chg-audit-only",
      status: "no_browser_connected" as const,
      crossedFullReload: false,
      newErrors: [],
      suspectedLayoutAnomalies: [],
      summary: "No browser tab is connected.",
      observedAt: "2026-12-18T12:00:00.000Z",
    };

    // 4a. Without any VerificationPlan (legacy path) and NO invariants -> MUST be incomplete!
    const legacyAuditOnly = buildMultiDimensionalSummary(noBrowserEvidence, {
      origin: "external_agent",
      writeAudit: passingWriteAudit,
    });
    expect(legacyAuditOnly.overallVerdict).toBe("incomplete");
    expect(
      legacyAuditOnly.dimensions.find((d) => d.dimension === "write_audit")
        ?.state
    ).toBe("passed");
    expect(legacyAuditOnly.blockingReasons.length).toBeGreaterThanOrEqual(1);
    expect(legacyAuditOnly.blockingReasons.join(" ")).toContain("write_audit");

    // 4b. With a VerificationPlan that declares empty requiredDimensions on external_agent -> MUST be incomplete!
    const emptyPlanAuditOnly = buildMultiDimensionalSummary(noBrowserEvidence, {
      origin: "external_agent",
      writeAudit: passingWriteAudit,
      plan: {
        changeId: "chg-audit-only",
        watchedFiles: ["server/checkout-service.ts"],
        requiredDimensions: [],
        requiredInvariants: [],
        optionalDimensions: ["write_audit"],
        baselineVersion: "rev-1",
        createdAt: "2026-12-18T12:00:00.000Z",
      },
    });
    expect(emptyPlanAuditOnly.overallVerdict).toBe("incomplete");

    // 4c. Even if a caller mistakenly lists ONLY write_audit in requiredDimensions -> MUST still be incomplete!
    const writeAuditOnlyPlan = buildMultiDimensionalSummary(noBrowserEvidence, {
      origin: "external_agent",
      writeAudit: passingWriteAudit,
      plan: {
        changeId: "chg-audit-only",
        watchedFiles: ["server/checkout-service.ts"],
        requiredDimensions: ["write_audit"],
        requiredInvariants: [],
        optionalDimensions: [],
        baselineVersion: "rev-1",
        createdAt: "2026-12-18T12:00:00.000Z",
      },
    });
    expect(writeAuditOnlyPlan.overallVerdict).toBe("incomplete");
  });

  it("refuses to reuse prior passing evidence when baselineVersion is superseded or when submitted optional external evidence is inconclusive", () => {
    const noBrowserEvidence = {
      changeId: "chg-rev-drift",
      status: "no_browser_connected" as const,
      crossedFullReload: false,
      newErrors: [],
      suspectedLayoutAnomalies: [],
      summary: "No browser tab is connected.",
      observedAt: "2026-12-18T12:00:10.000Z",
    };

    const plan = createVerificationPlan({
      changeId: "chg-rev-drift",
      watchedFiles: ["server/checkout-service.ts"],
      origin: "external_agent",
      invariants: [criticalInvariant],
      hasConnectedBrowser: false,
      baselineVersion: "rev-v1",
      createdAt: "2026-12-18T12:00:00.000Z",
    });

    const passingTestEv = makeVerifiedTestEvidence("chg-rev-drift", [
      {
        testId: "payment.idempotency.deduct-once",
        name: "payment.idempotency.deduct-once",
        status: "passed",
        file: "test/payment-idempotency.test.ts",
        invariantIds: ["inventory-deduct-once"],
      },
    ]);

    // Matching baselineVersion -> passed
    const freshVerdict = buildMultiDimensionalSummary(noBrowserEvidence, {
      origin: "external_agent",
      plan,
      invariants: [criticalInvariant],
      externalEvidence: [passingTestEv],
      activeBaselineVersion: "rev-v1",
    });
    expect(freshVerdict.overallVerdict).toBe("passed");

    // Workspace mutated (rev-v2 != rev-v1) -> MUST degrade to inconclusive!
    const supersededVerdict = buildMultiDimensionalSummary(noBrowserEvidence, {
      origin: "external_agent",
      plan,
      invariants: [criticalInvariant],
      externalEvidence: [passingTestEv],
      activeBaselineVersion: "rev-v2",
    });
    expect(supersededVerdict.overallVerdict).toBe("inconclusive");
    expect(
      supersededVerdict.blockingReasons.some((r) => r.includes("superseded"))
    ).toBe(true);

    // Submitted optional api_contract with inconclusive status MUST still trigger inconclusive!
    const optionalContractInconclusive = buildMultiDimensionalSummary(
      noBrowserEvidence,
      {
        origin: "external_agent",
        plan, // note: api_contract is in plan.optionalDimensions here!
        invariants: [criticalInvariant],
        externalEvidence: [
          passingTestEv,
          makeVerifiedContractEvidence("chg-rev-drift", "inconclusive"),
        ],
        activeBaselineVersion: "rev-v1",
      }
    );
    expect(plan.optionalDimensions).toContain("api_contract");
    expect(optionalContractInconclusive.overallVerdict).toBe("inconclusive");
    expect(
      optionalContractInconclusive.blockingReasons.some((r) =>
        r.includes("[api_contract]")
      )
    ).toBe(true);
  });
});
