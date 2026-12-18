import type {
  ExternalTestCaseResult,
  ExternalTestReportMetadata,
  ExternalTestSuiteError,
  VerifiableInvariantRef,
} from "@pev/protocol";
import {
  matchTestToInvariant,
  normalizePosixRelative,
  normalizeWorktreeRoot,
} from "./invariant-matcher.js";

export const REPORT_METADATA_COUNTER_KEYS = [
  "numTotalTestSuites",
  "numPassedTestSuites",
  "numFailedTestSuites",
  "numTotalTests",
  "numPassedTests",
  "numFailedTests",
  "numPendingTests",
] as const;

export interface ParseVitestJsonOptions {
  projectRoot: string;
  invariants?: readonly VerifiableInvariantRef[];
}

export type ParseVitestJsonResult =
  | {
      ok: true;
      tests: ExternalTestCaseResult[];
      reportStartTimeMs?: number;
      reportEndTimeMs?: number;
      /** Report-level suite/runner/counter integrity metadata (v0.3 M1.1-3). */
      reportMetadata?: ExternalTestReportMetadata;
    }
  | { ok: false; error: string };

function extractNonEmptyErrorMessage(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (value && typeof value === "object") {
    const message = (value as Record<string, unknown>).message;
    if (typeof message === "string" && message.trim().length > 0) {
      return message.trim();
    }
  }
  return undefined;
}

/**
 * Pure parser converting Vitest `--reporter=json` output into normalized
 * `ExternalTestCaseResult[]` with read-only invariant correlation (by `testId` / `testFile`)
 * and extraction of `startTime` / `endTime` for mtime anti-forgery verification.
 * NEVER executes commands.
 */
export function parseVitestJsonReport(
  rawJson: string | unknown,
  options: ParseVitestJsonOptions
): ParseVitestJsonResult {
  let parsed: unknown = rawJson;
  if (typeof rawJson === "string") {
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return { ok: false, error: "Vitest report is not valid JSON." };
    }
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Array.isArray((parsed as Record<string, unknown>).testResults)
  ) {
    return {
      ok: false,
      error: "Vitest JSON report must be an object containing a 'testResults' array.",
    };
  }

  const rootRec = parsed as Record<string, unknown>;
  let topStartTimeMs: number | undefined;
  if (rootRec.startTime !== undefined) {
    if (
      typeof rootRec.startTime !== "number" ||
      !Number.isFinite(rootRec.startTime) ||
      rootRec.startTime <= 0
    ) {
      return {
        ok: false,
        error: "Vitest JSON report contains an invalid 'startTime' value.",
      };
    }
    topStartTimeMs = rootRec.startTime;
  }

  if (rootRec.success !== undefined && typeof rootRec.success !== "boolean") {
    return {
      ok: false,
      error: "Vitest JSON report contains an invalid 'success' value.",
    };
  }
  const reportedSuccess =
    typeof rootRec.success === "boolean" ? rootRec.success : undefined;

  const counters: Partial<
    Record<(typeof REPORT_METADATA_COUNTER_KEYS)[number], number>
  > = {};
  for (const key of REPORT_METADATA_COUNTER_KEYS) {
    const value = rootRec[key];
    if (value === undefined) {
      continue;
    }
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0 ||
      !Number.isInteger(value)
    ) {
      return {
        ok: false,
        error: `Vitest JSON report contains an invalid '${key}' counter.`,
      };
    }
    counters[key] = value;
  }
  const reportedTodoTests =
    typeof rootRec.numTodoTests === "number" &&
    Number.isFinite(rootRec.numTodoTests) &&
    Number.isInteger(rootRec.numTodoTests) &&
    rootRec.numTodoTests >= 0
      ? rootRec.numTodoTests
      : undefined;

  const normalizedRoot = normalizeWorktreeRoot(options.projectRoot);
  const tests: ExternalTestCaseResult[] = [];
  const invariants = options.invariants ?? [];
  const suiteErrors: ExternalTestSuiteError[] = [];
  let minSuiteStartMs: number | undefined;
  let maxSuiteEndMs: number | undefined;
  const rawSuites = (parsed as { testResults: unknown[] }).testResults;

  for (const suite of rawSuites) {
    if (!suite || typeof suite !== "object") {
      return { ok: false, error: "Malformed testResults suite entry." };
    }
    const suiteRec = suite as Record<string, unknown>;
    if (suiteRec.startTime !== undefined) {
      if (
        typeof suiteRec.startTime !== "number" ||
        !Number.isFinite(suiteRec.startTime) ||
        suiteRec.startTime <= 0
      ) {
        return {
          ok: false,
          error: "Vitest JSON testResults suite contains an invalid 'startTime'.",
        };
      }
      minSuiteStartMs =
        minSuiteStartMs === undefined
          ? suiteRec.startTime
          : Math.min(minSuiteStartMs, suiteRec.startTime);
    }
    if (suiteRec.endTime !== undefined) {
      if (
        typeof suiteRec.endTime !== "number" ||
        !Number.isFinite(suiteRec.endTime) ||
        suiteRec.endTime <= 0
      ) {
        return {
          ok: false,
          error: "Vitest JSON testResults suite contains an invalid 'endTime'.",
        };
      }
      maxSuiteEndMs =
        maxSuiteEndMs === undefined
          ? suiteRec.endTime
          : Math.max(maxSuiteEndMs, suiteRec.endTime);
    }
    const rawFile = typeof suiteRec.name === "string" ? suiteRec.name : "";
    const normalizedFileAbs = normalizeWorktreeRoot(rawFile);
    const relFile = normalizedFileAbs.startsWith(`${normalizedRoot}/`)
      ? normalizedFileAbs.slice(normalizedRoot.length + 1)
      : normalizePosixRelative(rawFile);
    const suiteLabel = relFile.length > 0 ? relFile : "<unknown_suite>";
    const suiteStatus =
      typeof suiteRec.status === "string" ? suiteRec.status : undefined;

    const assertions = suiteRec.assertionResults;
    const suiteMessage =
      extractNonEmptyErrorMessage(suiteRec.message) ??
      extractNonEmptyErrorMessage(suiteRec.failureMessage);
    const assertionList = Array.isArray(assertions) ? assertions : [];
    const hasFailedAssertion = assertionList.some(
      (a) =>
        !!a &&
        typeof a === "object" &&
        (a as Record<string, unknown>).status === "failed"
    );
    if (suiteMessage) {
      suiteErrors.push({
        suiteFile: suiteLabel,
        ...(suiteStatus !== undefined ? { status: suiteStatus } : {}),
        message: suiteMessage,
      });
    } else if (suiteStatus === "failed" && !hasFailedAssertion) {
      suiteErrors.push({
        suiteFile: suiteLabel,
        status: suiteStatus,
        message:
          assertionList.length === 0
            ? 'Vitest suite reported status "failed" with 0 assertionResults (suite initialization/import/hook failure).'
            : 'Vitest suite reported status "failed" without any failed assertionResults.',
      });
    }
    if (!Array.isArray(assertions)) {
      suiteErrors.push({
        suiteFile: suiteLabel,
        ...(suiteStatus !== undefined ? { status: suiteStatus } : {}),
        message: "Vitest suite is missing an assertionResults array.",
      });
      continue;
    }

    let malformedAssertionCount = 0;
    for (const assertion of assertions) {
      if (!assertion || typeof assertion !== "object") {
        malformedAssertionCount += 1;
        continue;
      }
      const aRec = assertion as Record<string, unknown>;
      const fullName =
        typeof aRec.fullName === "string" && aRec.fullName.trim().length > 0
          ? aRec.fullName.trim()
          : typeof aRec.title === "string" && aRec.title.trim().length > 0
            ? aRec.title.trim()
            : "";
      if (!fullName) {
        malformedAssertionCount += 1;
        continue;
      }

      const rawStatus = aRec.status;
      const status: ExternalTestCaseResult["status"] =
        rawStatus === "passed"
          ? "passed"
          : rawStatus === "failed"
            ? "failed"
            : "skipped";

      const failures = Array.isArray(aRec.failureMessages)
        ? aRec.failureMessages.filter((m): m is string => typeof m === "string")
        : [];
      const testId = relFile ? `${relFile}::${fullName}` : fullName;

      const candidate: ExternalTestCaseResult = {
        testId,
        name: fullName,
        status,
        ...(relFile ? { file: relFile } : {}),
      };
      const matchedInvariantIds: string[] = [];
      for (const inv of invariants) {
        if (matchTestToInvariant(candidate, inv)) {
          matchedInvariantIds.push(inv.id);
        }
      }

      tests.push({
        ...candidate,
        ...(failures.length > 0 ? { errorMessage: failures[0] } : {}),
        ...(matchedInvariantIds.length > 0
          ? { invariantIds: matchedInvariantIds }
          : {}),
      });
    }
    if (malformedAssertionCount > 0) {
      suiteErrors.push({
        suiteFile: suiteLabel,
        ...(suiteStatus !== undefined ? { status: suiteStatus } : {}),
        message: `Vitest suite contains ${malformedAssertionCount} malformed assertionResults entr${malformedAssertionCount === 1 ? "y" : "ies"} missing a test name.`,
      });
    }
  }

  // Top-level runner errors (e.g. unhandled rejections / worker pool crashes).
  const runnerErrorMessages: string[] = [];
  const addRunnerError = (value: unknown): void => {
    const message = extractNonEmptyErrorMessage(value);
    if (message && !runnerErrorMessages.includes(message)) {
      runnerErrorMessages.push(message);
    }
  };
  addRunnerError(rootRec.error);
  addRunnerError(rootRec.errorMessage);
  if (Array.isArray(rootRec.errors)) {
    for (const item of rootRec.errors) {
      addRunnerError(item);
    }
  }
  for (const message of runnerErrorMessages) {
    suiteErrors.push({ suiteFile: "<runner>", status: "error", message });
  }

  // Cross-check declared counters against parsed assertions so contradictory
  // reports can never silently evaluate as "passed".
  const actualPassedTests = tests.filter((t) => t.status === "passed").length;
  const actualFailedTests = tests.filter((t) => t.status === "failed").length;
  const actualSkippedTests = tests.filter((t) => t.status === "skipped").length;
  const countContradictions: string[] = [];
  const compareCounter = (
    key: (typeof REPORT_METADATA_COUNTER_KEYS)[number],
    actual: number,
    label: string
  ): void => {
    const declared = counters[key];
    if (declared !== undefined && declared !== actual) {
      countContradictions.push(
        `${key}=${declared} contradicts ${actual} parsed ${label} count.`
      );
    }
  };
  compareCounter("numTotalTests", tests.length, "assertion");
  compareCounter("numPassedTests", actualPassedTests, "passed test");
  compareCounter("numFailedTests", actualFailedTests, "failed test");
  if (counters.numPendingTests !== undefined) {
    const declaredPending = counters.numPendingTests;
    const acceptablePendingCounts =
      reportedTodoTests !== undefined
        ? [declaredPending, declaredPending + reportedTodoTests]
        : [declaredPending];
    if (!acceptablePendingCounts.includes(actualSkippedTests)) {
      countContradictions.push(
        `numPendingTests=${declaredPending} contradicts ${actualSkippedTests} parsed skipped test count.`
      );
    }
  }
  // NOTE: Vitest's `num*TestSuites` counters also include describe-level suites, so they
  // cannot be derived from `testResults.length` (one entry per test file). They are kept
  // as report metadata and only explicit failure counters (numFailedTestSuites > 0) are
  // treated as hard failure signals by `evaluateExternalEvidenceDimensions`.

  const reportMetadata: ExternalTestReportMetadata = {
    ...(reportedSuccess !== undefined ? { success: reportedSuccess } : {}),
    ...counters,
    skippedCount: actualSkippedTests,
    suiteErrors,
    countContradictions,
    countsConsistent: countContradictions.length === 0,
  };

  const reportStartTimeMs =
    topStartTimeMs !== undefined && minSuiteStartMs !== undefined
      ? Math.min(topStartTimeMs, minSuiteStartMs)
      : (topStartTimeMs ?? minSuiteStartMs);

  return {
    ok: true,
    tests,
    ...(reportStartTimeMs !== undefined ? { reportStartTimeMs } : {}),
    ...(maxSuiteEndMs !== undefined ? { reportEndTimeMs: maxSuiteEndMs } : {}),
    reportMetadata,
  };
}
