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

describe("[RED-LIGHT M1.1-2] Unified matchTestToInvariant & Skipped/Missing Invariant Tests (P0-1)", () => {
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

  const fileOnlyInvariant: VerifiableInvariantRef = {
    id: "checkout-suite-file-only",
    description: "All assertions in checkout suite file must execute and pass",
    severity: "critical",
    verification: {
      type: "test_id",
      testFile: "test/payment-idempotency.test.ts",
      executableByPev: false,
    },
  };

  it("M1.1-2.1: matchTestToInvariant enforces joint testId && testFile (AND) and refuses fallback to whole-file matching", () => {
    // Valid: matching file + structured colon tag (real Vitest describe+it format)
    const validTagged: ExternalTestCaseResult = {
      testId:
        "test/payment-idempotency.test.ts::Checkout HTTP API & Inventory Idempotency payment.idempotency.deduct-once: deducts inventory exactly once",
      name: "Checkout HTTP API & Inventory Idempotency payment.idempotency.deduct-once: deducts inventory exactly once",
      status: "passed",
      file: "test/payment-idempotency.test.ts",
    };
    expect(matchTestToInvariant(validTagged, strictInvariant)).toBe(true);

    // Valid: matching file + exact leading describe segment
    const validLeading: ExternalTestCaseResult = {
      testId:
        "test/payment-idempotency.test.ts::payment.idempotency.deduct-once rejects duplicate deduction",
      name: "payment.idempotency.deduct-once rejects duplicate deduction",
      status: "passed",
      file: "test/payment-idempotency.test.ts",
    };
    expect(matchTestToInvariant(validLeading, strictInvariant)).toBe(true);

    // Reject: right testId in WRONG testFile (violates AND constraint!)
    const wrongFile: ExternalTestCaseResult = {
      testId: "test/other-unrelated.test.ts::payment.idempotency.deduct-once",
      name: "payment.idempotency.deduct-once",
      status: "passed",
      file: "test/other-unrelated.test.ts",
    };
    expect(matchTestToInvariant(wrongFile, strictInvariant)).toBe(false);

    // Reject: right testFile but WRONG testId (MUST NEVER fall back to whole-file match!)
    const unrelatedInSameFile: ExternalTestCaseResult = {
      testId: "test/payment-idempotency.test.ts::Checkout formats currency",
      name: "Checkout formats currency",
      status: "passed",
      file: "test/payment-idempotency.test.ts",
    };
    expect(matchTestToInvariant(unrelatedInSameFile, strictInvariant)).toBe(
      false
    );
  });

  it("M1.1-2.2: matchTestToInvariant forbids arbitrary .includes() fuzzy substring matches", () => {
    const suffixedId: ExternalTestCaseResult = {
      testId:
        "test/payment-idempotency.test.ts::payment.idempotency.deduct-once-v2 passes",
      name: "payment.idempotency.deduct-once-v2 passes",
      status: "passed",
      file: "test/payment-idempotency.test.ts",
    };
    expect(matchTestToInvariant(suffixedId, strictInvariant)).toBe(false);

    const prefixedId: ExternalTestCaseResult = {
      testId:
        "test/payment-idempotency.test.ts::non-payment.idempotency.deduct-once passes",
      name: "non-payment.idempotency.deduct-once passes",
      status: "passed",
      file: "test/payment-idempotency.test.ts",
    };
    expect(matchTestToInvariant(prefixedId, strictInvariant)).toBe(false);

    const shortSubstringInvariant: VerifiableInvariantRef = {
      id: "short-sub",
      description: "Must not match mid-word substrings",
      severity: "critical",
      verification: {
        type: "test_id",
        testId: "deduct",
        testFile: "test/payment-idempotency.test.ts",
        executableByPev: false,
      },
    };
    const midWordTest: ExternalTestCaseResult = {
      testId: "test/payment-idempotency.test.ts::deducts inventory once",
      name: "deducts inventory once",
      status: "passed",
      file: "test/payment-idempotency.test.ts",
    };
    expect(matchTestToInvariant(midWordTest, shortSubstringInvariant)).toBe(
      false
    );

    const qualifiedInvariant: VerifiableInvariantRef = {
      id: "qualified-exact",
      description: "Fully qualified <file>::<fullName> requires exact match",
      severity: "critical",
      verification: {
        type: "test_id",
        testId: "test/payment-idempotency.test.ts::deduct-once",
        executableByPev: false,
      },
    };
    const qualifiedNearMiss: ExternalTestCaseResult = {
      testId: "test/payment-idempotency.test.ts::deduct-once-extra",
      name: "deduct-once-extra",
      status: "passed",
      file: "test/payment-idempotency.test.ts",
    };
    expect(matchTestToInvariant(qualifiedNearMiss, qualifiedInvariant)).toBe(
      false
    );
  });

  it("M1.1-2.3 (P0-1 exact reproduction): target test skipped + unrelated test in same file passed MUST NOT pass invariant", async () => {
    const projectRoot = "/repo/checkout-app";
    const svc = "export const pay = () => true;\n";
    const fs = new InMemoryFileSystemPort(projectRoot, {
      "server/checkout-service.ts": svc,
    });

    const vitestRaw = {
      success: true,
      numTotalTestSuites: 1,
      numPassedTestSuites: 1,
      numFailedTestSuites: 0,
      numTotalTests: 2,
      numPassedTests: 1,
      numFailedTests: 0,
      numPendingTests: 1,
      testResults: [
        {
          name: `${projectRoot}/test/payment-idempotency.test.ts`,
          status: "passed",
          assertionResults: [
            {
              fullName:
                "Checkout payment.idempotency.deduct-once: deducts inventory once",
              title: "payment.idempotency.deduct-once: deducts inventory once",
              status: "pending", // SKIPPED target test!
              failureMessages: [],
            },
            {
              fullName: "Checkout unrelated formatting helper",
              title: "unrelated formatting helper",
              status: "passed", // Passing unrelated test in SAME file!
              failureMessages: [],
            },
          ],
        },
      ],
    };

    const parsed = parseVitestJsonReport(vitestRaw, {
      projectRoot,
      invariants: [strictInvariant],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // Only the target test may carry invariantIds; unrelated test in same file MUST NOT!
    const targetTest = parsed.tests.find((t) =>
      t.name.includes("payment.idempotency.deduct-once")
    );
    const unrelatedTest = parsed.tests.find((t) =>
      t.name.includes("unrelated formatting helper")
    );
    expect(targetTest?.invariantIds).toEqual(["inventory-deduct-once"]);
    expect(unrelatedTest?.invariantIds).toBeUndefined();

    const ingested = await ingestExternalCheckReport(
      {
        changeId: "chg-p0-1",
        provenance: {
          source: "vitest_json",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": sha256(svc) },
          reportedAt: "2026-12-18T12:00:00.000Z",
        },
        tests: parsed.tests,
      },
      { projectRoot, fs }
    );
    const dims = evaluateExternalEvidenceDimensions(
      [ingested],
      [strictInvariant]
    );
    expect(dims.find((d) => d.dimension === "invariants")?.state).toBe(
      "inconclusive"
    );
  });

  it("M1.1-2.4: target test skipped with no other tests returns invariants='inconclusive' (never passed)", async () => {
    const projectRoot = "/repo/checkout-app";
    const svc = "export const pay = () => true;\n";
    const fs = new InMemoryFileSystemPort(projectRoot, {
      "server/checkout-service.ts": svc,
    });

    const ingested = await ingestExternalCheckReport(
      {
        changeId: "chg-p0-1-skip",
        provenance: {
          source: "structured_report",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": sha256(svc) },
          reportedAt: "2026-12-18T12:00:00.000Z",
        },
        tests: [
          {
            testId:
              "test/payment-idempotency.test.ts::payment.idempotency.deduct-once",
            name: "payment.idempotency.deduct-once",
            status: "skipped",
            file: "test/payment-idempotency.test.ts",
          },
        ],
      },
      { projectRoot, fs }
    );

    const dims = evaluateExternalEvidenceDimensions(
      [ingested],
      [strictInvariant]
    );
    expect(dims.find((d) => d.dimension === "invariants")?.state).toBe(
      "inconclusive"
    );
  });

  it("M1.1-2.5: target test missing from report while unrelated test in same testFile passes returns invariants='not_run'", async () => {
    const projectRoot = "/repo/checkout-app";
    const svc = "export const pay = () => true;\n";
    const fs = new InMemoryFileSystemPort(projectRoot, {
      "server/checkout-service.ts": svc,
    });

    const vitestRaw = {
      success: true,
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
              fullName: "Checkout unrelated sanity check",
              title: "unrelated sanity check",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    };

    const parsed = parseVitestJsonReport(vitestRaw, {
      projectRoot,
      invariants: [strictInvariant],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.tests[0]?.invariantIds).toBeUndefined();

    const ingested = await ingestExternalCheckReport(
      {
        changeId: "chg-p0-1-missing",
        provenance: {
          source: "vitest_json",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": sha256(svc) },
          reportedAt: "2026-12-18T12:00:00.000Z",
        },
        tests: parsed.tests,
      },
      { projectRoot, fs }
    );
    const dims = evaluateExternalEvidenceDimensions(
      [ingested],
      [strictInvariant]
    );
    expect(dims.find((d) => d.dimension === "invariants")?.state).toBe(
      "not_run"
    );
  });

  it("M1.1-2.6: file-only invariant degrades to inconclusive when any test in that file is skipped", async () => {
    const projectRoot = "/repo/checkout-app";
    const svc = "export const pay = () => true;\n";
    const fs = new InMemoryFileSystemPort(projectRoot, {
      "server/checkout-service.ts": svc,
    });

    const ingested = await ingestExternalCheckReport(
      {
        changeId: "chg-p0-1-file-partial-skip",
        provenance: {
          source: "structured_report",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": sha256(svc) },
          reportedAt: "2026-12-18T12:00:00.000Z",
        },
        tests: [
          {
            testId: "test/payment-idempotency.test.ts::case A",
            name: "case A",
            status: "passed",
            file: "test/payment-idempotency.test.ts",
          },
          {
            testId: "test/payment-idempotency.test.ts::case B",
            name: "case B",
            status: "skipped",
            file: "test/payment-idempotency.test.ts",
          },
        ],
      },
      { projectRoot, fs }
    );

    const dims = evaluateExternalEvidenceDimensions(
      [ingested],
      [fileOnlyInvariant]
    );
    expect(dims.find((d) => d.dimension === "invariants")?.state).toBe(
      "inconclusive"
    );
  });
});
