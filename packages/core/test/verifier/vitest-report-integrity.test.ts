import { describe, expect, it } from "vitest";
import {
  InMemoryFileSystemPort,
  evaluateExternalEvidenceDimensions,
  ingestExternalCheckReport,
  parseVitestJsonReport,
  sha256,
} from "../../src/index.js";

describe("[RED-LIGHT M1.1-3] Vitest Suite Initialization Failures, Runner Errors & Counter Contradictions (P0-2)", () => {
  const projectRoot = "/repo/checkout-app";
  const svc = "export const pay = () => true;\n";

  const ingestWithMetadata = async (
    changeId: string,
    rawVitest: unknown
  ) => {
    const fs = new InMemoryFileSystemPort(projectRoot, {
      "server/checkout-service.ts": svc,
    });
    const parsed = parseVitestJsonReport(rawVitest, { projectRoot });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    const ingested = await ingestExternalCheckReport(
      {
        changeId,
        provenance: {
          source: "vitest_json",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": sha256(svc) },
          reportedAt: "2026-12-18T12:00:00.000Z",
        },
        tests: parsed.tests,
        ...(parsed.reportMetadata !== undefined
          ? { reportMetadata: parsed.reportMetadata }
          : {}),
      },
      { projectRoot, fs }
    );
    return { parsed, ingested };
  };

  it("M1.1-3.1 (P0-2 Fixture 1): success=false + empty-assertion suite crash MUST evaluate external_tests as 'failed'", async () => {
    const crashFixture = {
      success: false,
      numTotalTestSuites: 1,
      numPassedTestSuites: 0,
      numFailedTestSuites: 1,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: 0,
      testResults: [
        {
          name: `${projectRoot}/test/payment-idempotency.test.ts`,
          status: "failed",
          message: "Error: Failed to resolve import './missing-module.js'",
          assertionResults: [],
        },
      ],
    };

    const { parsed, ingested } = await ingestWithMetadata(
      "chg-p0-2-empty-crash",
      crashFixture
    );
    expect(parsed.reportMetadata?.success).toBe(false);
    expect(parsed.reportMetadata?.numFailedTestSuites).toBe(1);
    expect(parsed.reportMetadata?.suiteErrors.length).toBeGreaterThanOrEqual(1);
    expect(parsed.reportMetadata?.suiteErrors[0]?.suiteFile).toBe(
      "test/payment-idempotency.test.ts"
    );
    expect(parsed.reportMetadata?.suiteErrors[0]?.message).toContain(
      "Failed to resolve import"
    );
    expect(ingested.reportMetadata?.numFailedTestSuites).toBe(1);

    const dims = evaluateExternalEvidenceDimensions([ingested]);
    expect(dims.find((d) => d.dimension === "external_tests")?.state).toBe(
      "failed"
    );
  });

  it("M1.1-3.2 (P0-2 Fixture 2): numFailedTestSuites=1 alongside another passing suite MUST evaluate external_tests as 'failed' (NEVER passed)", async () => {
    const mixedSuiteFixture = {
      success: false,
      numTotalTestSuites: 2,
      numPassedTestSuites: 1,
      numFailedTestSuites: 1,
      numTotalTests: 1,
      numPassedTests: 1,
      numFailedTests: 0,
      numPendingTests: 0,
      testResults: [
        {
          name: `${projectRoot}/test/healthy.test.ts`,
          status: "passed",
          assertionResults: [
            {
              fullName: "healthy suite passes",
              title: "healthy suite passes",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
        {
          name: `${projectRoot}/test/broken-setup.test.ts`,
          status: "failed",
          message: "beforeAll hook timed out after 5000ms",
          assertionResults: [],
        },
      ],
    };

    const { parsed, ingested } = await ingestWithMetadata(
      "chg-p0-2-mixed-suites",
      mixedSuiteFixture
    );
    expect(parsed.reportMetadata?.numFailedTestSuites).toBe(1);
    expect(
      parsed.reportMetadata?.suiteErrors.some(
        (e) => e.suiteFile === "test/broken-setup.test.ts"
      )
    ).toBe(true);

    const dims = evaluateExternalEvidenceDimensions([ingested]);
    expect(dims.find((d) => d.dimension === "external_tests")?.state).toBe(
      "failed"
    );
  });

  it("M1.1-3.3 (P0-2 Fixture 3): counter contradictions vs assertionResults and success=false with passing assertions MUST NEVER pass", async () => {
    // 3a. Reported numTotalTests=3 / numPassedTests=3, yet only 1 assertion present -> countsConsistent=false, inconclusive
    const missingAssertionsFixture = {
      success: true,
      numTotalTestSuites: 1,
      numPassedTestSuites: 1,
      numFailedTestSuites: 0,
      numTotalTests: 3,
      numPassedTests: 3,
      numFailedTests: 0,
      numPendingTests: 0,
      testResults: [
        {
          name: `${projectRoot}/test/payment-idempotency.test.ts`,
          status: "passed",
          assertionResults: [
            {
              fullName: "only one assertion present",
              title: "only one assertion present",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    };
    const res3a = await ingestWithMetadata(
      "chg-p0-2-contradict-total",
      missingAssertionsFixture
    );
    expect(res3a.parsed.reportMetadata?.countsConsistent).toBe(false);
    expect(
      res3a.parsed.reportMetadata?.countContradictions.length
    ).toBeGreaterThanOrEqual(1);
    const dims3a = evaluateExternalEvidenceDimensions([res3a.ingested]);
    expect(dims3a.find((d) => d.dimension === "external_tests")?.state).toBe(
      "inconclusive"
    );

    // 3b. Reported numFailedTests=1 contradicted by 0 failed assertions -> countsConsistent=false, failed
    const hiddenFailureCounterFixture = {
      success: false,
      numTotalTestSuites: 1,
      numPassedTestSuites: 1,
      numFailedTestSuites: 0,
      numTotalTests: 2,
      numPassedTests: 1,
      numFailedTests: 1,
      numPendingTests: 0,
      testResults: [
        {
          name: `${projectRoot}/test/payment-idempotency.test.ts`,
          status: "passed",
          assertionResults: [
            {
              fullName: "only passed assertion shown",
              title: "only passed assertion shown",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    };
    const res3b = await ingestWithMetadata(
      "chg-p0-2-contradict-failed",
      hiddenFailureCounterFixture
    );
    expect(res3b.parsed.reportMetadata?.countsConsistent).toBe(false);
    const dims3b = evaluateExternalEvidenceDimensions([res3b.ingested]);
    expect(dims3b.find((d) => d.dimension === "external_tests")?.state).toBe(
      "failed"
    );

    // 3c. Top-level success=false with 0 failed counters and 1 passing assertion -> NEVER passed!
    const unexplainedSuccessFalseFixture = {
      success: false,
      numTotalTestSuites: 1,
      numPassedTestSuites: 1,
      numFailedTestSuites: 0,
      numTotalTests: 1,
      numPassedTests: 1,
      numFailedTests: 0,
      numPendingTests: 0,
      testResults: [
        {
          name: `${projectRoot}/test/payment-idempotency.test.ts`,
          status: "passed",
          assertionResults: [
            {
              fullName: "single passing assertion",
              title: "single passing assertion",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    };
    const res3c = await ingestWithMetadata(
      "chg-p0-2-success-false",
      unexplainedSuccessFalseFixture
    );
    expect(res3c.parsed.reportMetadata?.success).toBe(false);
    const dims3c = evaluateExternalEvidenceDimensions([res3c.ingested]);
    const state3c = dims3c.find((d) => d.dimension === "external_tests")?.state;
    expect(["inconclusive", "failed"]).toContain(state3c);
  });

  it("M1.1-3.4 (P0-2 Fixture 4): top-level runner error string alongside passing assertions MUST evaluate external_tests as 'failed'", async () => {
    const runnerErrorFixture = {
      success: false,
      error: "Unhandled Rejection: Worker pool exited unexpectedly",
      numTotalTestSuites: 1,
      numPassedTestSuites: 1,
      numFailedTestSuites: 0,
      numTotalTests: 1,
      numPassedTests: 1,
      numFailedTests: 0,
      numPendingTests: 0,
      testResults: [
        {
          name: `${projectRoot}/test/payment-idempotency.test.ts`,
          status: "passed",
          assertionResults: [
            {
              fullName: "test passed before worker crash",
              title: "test passed before worker crash",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    };

    const { parsed, ingested } = await ingestWithMetadata(
      "chg-p0-2-runner-error",
      runnerErrorFixture
    );
    expect(parsed.reportMetadata?.suiteErrors.length).toBeGreaterThanOrEqual(1);
    expect(
      parsed.reportMetadata?.suiteErrors.some((e) =>
        e.message.includes("Worker pool exited unexpectedly")
      )
    ).toBe(true);

    const dims = evaluateExternalEvidenceDimensions([ingested]);
    expect(dims.find((d) => d.dimension === "external_tests")?.state).toBe(
      "failed"
    );
  });
});
