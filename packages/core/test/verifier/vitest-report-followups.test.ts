import { describe, expect, it } from "vitest";
import type {
  ExternalTestCaseResult,
  VerifiableInvariantRef,
} from "@pev/protocol";
import {
  InMemoryFileSystemPort,
  evaluateExternalEvidenceDimensions,
  ingestExternalCheckReport,
  matchTestToInvariant,
  parseVitestJsonReport,
  sha256,
} from "../../src/index.js";

describe("M1.1-2/M1.1-3 follow-up regressions: real Vitest counter shape, qualified IDs & report metadata", () => {
  const projectRoot = "/repo/checkout-app";
  const svc = "export const pay = () => true;\n";
  const strictInvariant: VerifiableInvariantRef = {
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

  it("does not treat real Vitest describe-level num*TestSuites counters as contradictions (1 test file, 2 suites)", async () => {
    const realShaped = {
      numTotalTestSuites: 2,
      numPassedTestSuites: 2,
      numFailedTestSuites: 0,
      numPendingTestSuites: 0,
      numTotalTests: 2,
      numPassedTests: 2,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      startTime: 1797597787729,
      success: true,
      testResults: [
        {
          name: `${projectRoot}/test/payment-idempotency.test.ts`,
          startTime: 1797597788594,
          endTime: 1797597788598.85,
          status: "passed",
          message: "",
          assertionResults: [
            {
              fullName: "Checkout payment.idempotency.deduct-once: first case",
              title: "first case",
              status: "passed",
              failureMessages: [],
            },
            {
              fullName: "Checkout payment.idempotency.deduct-once: second case",
              title: "second case",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    };
    const parsed = parseVitestJsonReport(realShaped, {
      projectRoot,
      invariants: [strictInvariant],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.reportMetadata?.countsConsistent).toBe(true);
    expect(parsed.reportMetadata?.countContradictions).toEqual([]);
    expect(parsed.reportMetadata?.suiteErrors).toEqual([]);
    expect(parsed.tests.every((t) => t.invariantIds?.[0] === "inventory-deduct-once")).toBe(
      true
    );

    const fs = new InMemoryFileSystemPort(projectRoot, {
      "server/checkout-service.ts": svc,
    });
    const ingested = await ingestExternalCheckReport(
      {
        changeId: "chg-real-shape",
        provenance: {
          source: "vitest_json",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": sha256(svc) },
          reportedAt: "2026-12-18T12:00:00.000Z",
        },
        tests: parsed.tests,
        reportMetadata: parsed.reportMetadata,
      },
      { projectRoot, fs }
    );
    const dims = evaluateExternalEvidenceDimensions([ingested], [strictInvariant]);
    expect(dims.find((d) => d.dimension === "external_tests")?.state).toBe("passed");
    expect(dims.find((d) => d.dimension === "invariants")?.state).toBe("passed");
  });

  it("matches qualified <relFile>::<fullName> only exactly after path normalization, and never auto-satisfies manual invariants", () => {
    const qualified: VerifiableInvariantRef = {
      id: "qualified-deduct-once",
      description: "Fully qualified invariant",
      severity: "critical",
      verification: {
        type: "test_id",
        testId: "./test/payment-idempotency.test.ts::payment.idempotency.deduct-once",
        executableByPev: false,
      },
    };
    const exact: ExternalTestCaseResult = {
      testId: "test/payment-idempotency.test.ts::payment.idempotency.deduct-once",
      name: "payment.idempotency.deduct-once",
      status: "passed",
      file: "test/payment-idempotency.test.ts",
    };
    expect(matchTestToInvariant(exact, qualified)).toBe(true);
    expect(
      matchTestToInvariant(
        { ...exact, testId: `${exact.testId} extra`, name: `${exact.name} extra` },
        qualified
      )
    ).toBe(false);

    const manual: VerifiableInvariantRef = {
      id: "manual-visual-check",
      description: "Human must inspect layout",
      severity: "warning",
      verification: { type: "manual" },
    };
    expect(matchTestToInvariant(exact, manual)).toBe(false);
    expect(
      matchTestToInvariant(
        { ...exact, testId: "payment.idempotency.deduct-once", name: "payment.idempotency.deduct-once" },
        manual
      )
    ).toBe(false);
  });

  it("rejects malformed reportMetadata as malformed attribution and never turns a contradictory report into invariants='passed'", async () => {
    const fs = new InMemoryFileSystemPort(projectRoot, {
      "server/checkout-service.ts": svc,
    });
    const malformed = await ingestExternalCheckReport(
      {
        changeId: "chg-bad-metadata",
        provenance: {
          source: "vitest_json",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": sha256(svc) },
          reportedAt: "2026-12-18T12:00:00.000Z",
        },
        tests: [],
        reportMetadata: {
          skippedCount: 0,
          suiteErrors: "not-an-array",
          countContradictions: [],
          countsConsistent: true,
        } as never,
      },
      { projectRoot, fs }
    );
    expect(malformed.attributionStatus).toBe("malformed");

    const contradictory = await ingestExternalCheckReport(
      {
        changeId: "chg-contradict-invariant",
        provenance: {
          source: "vitest_json",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": sha256(svc) },
          reportedAt: "2026-12-18T12:00:00.000Z",
        },
        tests: [
          {
            testId: "test/payment-idempotency.test.ts::payment.idempotency.deduct-once",
            name: "payment.idempotency.deduct-once",
            status: "passed",
            file: "test/payment-idempotency.test.ts",
            invariantIds: ["inventory-deduct-once"],
          },
        ],
        reportMetadata: {
          success: true,
          numTotalTests: 3,
          numPassedTests: 3,
          numFailedTests: 0,
          skippedCount: 0,
          suiteErrors: [],
          countContradictions: [
            "numTotalTests=3 contradicts 1 parsed assertion count.",
          ],
          countsConsistent: true,
        },
      },
      { projectRoot, fs }
    );
    expect(contradictory.attributionStatus).toBe("verified_match");
    // Ingested metadata cannot claim consistency while listing contradictions.
    expect(contradictory.reportMetadata?.countsConsistent).toBe(false);
    const dims = evaluateExternalEvidenceDimensions(
      [contradictory],
      [strictInvariant]
    );
    expect(dims.find((d) => d.dimension === "external_tests")?.state).toBe(
      "inconclusive"
    );
    expect(dims.find((d) => d.dimension === "invariants")?.state).toBe(
      "inconclusive"
    );
  });
});
