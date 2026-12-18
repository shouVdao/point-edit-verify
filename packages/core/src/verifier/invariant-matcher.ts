import type {
  ExternalTestCaseResult,
  VerifiableInvariantRef,
} from "@pev/protocol";

function normalizeDriveCase(posixPath: string): string {
  return posixPath.replace(/^([A-Za-z]):\//, (_m, drive: string) => `${drive.toLowerCase()}:/`);
}

/**
 * Normalizes a filesystem root path for deterministic cross-platform comparison
 * (POSIX slashes, no trailing slash, normalized Windows drive-letter case).
 */
export function normalizeWorktreeRoot(rawRoot: string): string {
  const posix = rawRoot.replaceAll("\\", "/").trim().replace(/\/+$/, "");
  return normalizeDriveCase(posix);
}

export function normalizePosixRelative(rawPath: string): string {
  return rawPath.replaceAll("\\", "/").trim().replace(/^\.\//, "");
}

/**
 * Single source of truth correlating a normalized `ExternalTestCaseResult` with a
 * `VerifiableInvariantRef`. Shared by BOTH `parseVitestJsonReport` and
 * `evaluateExternalEvidenceDimensions` to eliminate dual-path matching drift (v0.3 M1.1-2).
 *
 * Normative contract:
 * 1. Explicit `test.invariantIds?.includes(invariant.id)` matches (`parseVitestJsonReport`
 *    must call `matchTestToInvariant` BEFORE populating `invariantIds`).
 * 2. Manual/unverifiable invariants (`!ver || ver.type === "manual"`) return `false`.
 * 3. Joint AND constraint: when BOTH `ver.testId` and `ver.testFile` are declared, BOTH
 *    must match (`fileMatches && testIdMatches`). Declaring `ver.testId` MUST NEVER fall
 *    back to whole-file (`testFile`) matching.
 * 4. No arbitrary `.includes()` fuzzy substring matching:
 *    - When `ver.testId` contains `"::"` (`<relFile>::<fullName>`), require exact match
 *      after normalizing the relative file prefix.
 *    - Otherwise allow exact `test.testId`, exact `test.name`, exact segment after `"::"`,
 *      structured colon tag (`^<id>:` or ` <id>:`), or exact leading segment (`^<id> `),
 *      NEVER mid-word, mid-identifier, or arbitrary prose substring hits.
 * 5. File-only invariants (only `ver.testFile`, no `ver.testId`) match strictly by
 *    normalized project-relative POSIX path equality.
 */
function splitQualifiedTestId(
  raw: string
): { file: string; fullName: string } | undefined {
  const separatorIndex = raw.indexOf("::");
  if (separatorIndex < 0) {
    return undefined;
  }
  return {
    file: normalizePosixRelative(raw.slice(0, separatorIndex)),
    fullName: raw.slice(separatorIndex + 2),
  };
}

/**
 * Files explicitly declared by a test case: `test.file` and/or the `<relFile>::` prefix
 * of a fully qualified `test.testId`. All declared indicators must agree with the
 * invariant's `testFile` (no silent fallback when one of them points elsewhere).
 */
function testMatchesDeclaredFile(
  test: ExternalTestCaseResult,
  declaredFile: string
): boolean {
  const expected = normalizePosixRelative(declaredFile);
  const declaredFiles: string[] = [];
  if (typeof test.file === "string" && test.file.trim().length > 0) {
    declaredFiles.push(normalizePosixRelative(test.file));
  }
  if (typeof test.testId === "string") {
    const qualified = splitQualifiedTestId(test.testId.trim());
    if (
      qualified &&
      qualified.file.length > 0 &&
      !declaredFiles.includes(qualified.file)
    ) {
      declaredFiles.push(qualified.file);
    }
  }
  if (declaredFiles.length === 0) {
    return false;
  }
  return declaredFiles.every((file) => file === expected);
}

/** Candidate full test names: `test.name` plus the segment after `<relFile>::`. */
function collectTestFullNames(test: ExternalTestCaseResult): string[] {
  const names: string[] = [];
  const add = (raw: unknown): void => {
    if (typeof raw !== "string") {
      return;
    }
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !names.includes(trimmed)) {
      names.push(trimmed);
    }
  };
  add(test.name);
  if (typeof test.testId === "string") {
    const qualified = splitQualifiedTestId(test.testId.trim());
    add(qualified ? qualified.fullName : test.testId);
  }
  return names;
}

export function matchTestToInvariant(
  test: ExternalTestCaseResult,
  invariant: VerifiableInvariantRef
): boolean {
  if (!test || !invariant) {
    return false;
  }
  // 1. Explicit direct coverage tag on the test case.
  if (
    Array.isArray(test.invariantIds) &&
    test.invariantIds.includes(invariant.id)
  ) {
    return true;
  }

  const ver = invariant.verification;
  // 2. Manual / unverifiable invariants are never auto-satisfied by test reports.
  if (!ver || ver.type === "manual") {
    return false;
  }

  const declaredTestId =
    typeof ver.testId === "string" ? ver.testId.trim() : "";
  const declaredTestFile =
    typeof ver.testFile === "string" ? ver.testFile.trim() : "";
  const hasDeclaredTestId = declaredTestId.length > 0;
  const hasDeclaredTestFile = declaredTestFile.length > 0;
  if (!hasDeclaredTestId && !hasDeclaredTestFile) {
    return false;
  }

  // 3. Joint AND constraint: when testFile is declared it must always match.
  if (hasDeclaredTestFile && !testMatchesDeclaredFile(test, declaredTestFile)) {
    return false;
  }
  // 4. File-only invariant: strict normalized project-relative path equality.
  if (!hasDeclaredTestId) {
    return true;
  }

  // 5. Fully qualified `<relFile>::<fullName>` requires exact normalized equality.
  if (declaredTestId.includes("::")) {
    if (typeof test.testId !== "string") {
      return false;
    }
    const declaredQualified = splitQualifiedTestId(declaredTestId);
    const candidateQualified = splitQualifiedTestId(test.testId.trim());
    if (!declaredQualified || !candidateQualified) {
      return false;
    }
    return (
      candidateQualified.file === declaredQualified.file &&
      candidateQualified.fullName === declaredQualified.fullName
    );
  }

  // 6. Short testId: exact identifier / structured tag only — never fuzzy substrings.
  if (typeof test.testId === "string" && test.testId.trim() === declaredTestId) {
    return true;
  }
  for (const fullName of collectTestFullNames(test)) {
    if (fullName === declaredTestId) {
      return true;
    }
    if (fullName.startsWith(`${declaredTestId}:`)) {
      return true;
    }
    if (fullName.startsWith(`${declaredTestId} `)) {
      return true;
    }
    if (fullName.includes(` ${declaredTestId}:`)) {
      return true;
    }
  }
  return false;
}
