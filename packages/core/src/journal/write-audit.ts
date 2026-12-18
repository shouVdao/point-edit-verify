import path from "node:path";
import type { WriteAuditFinding, WriteAuditReport } from "@pev/protocol";

export interface AuditWorkspaceChangesInput {
  allowedFiles: string[];
  beforeFiles: Record<string, string | undefined>;
  afterFiles: Record<string, string | undefined>;
  now?: () => string;
}

const MANIFEST_OR_LOCKFILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
]);

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[^/]+$/i;
const TESTS_DIR_PATTERN = /(?:^|\/)__tests__\//i;

/**
 * Matches active `it(...)` / `test(...)` invocations (excluding member calls like `regex.test(...)`
 * and excluding disabled variants like `it.skip(...)` / `test.todo(...)` so skipping a test is caught).
 */
const ACTIVE_TEST_CASE_PATTERN =
  /(?:^|[^.\w$])(?:it|test)(?:\.(?:concurrent|sequential|each|fails))?\s*\(/g;

const UNSAFE_TYPE_ESCAPE_PATTERN = /(?:@ts-ignore|@ts-expect-error|\bas\s+any\b)/;

const POST_HOC_AUDIT_DISCLAIMER =
  "Post-hoc write audit only (permissionLayer: write_audit): findings reflect after-the-fact diff detection for human review and do NOT constitute pre-execution enforcement or sandboxing.";

function normalizeAuditPath(filePath: string): string {
  const posix = filePath.replaceAll("\\", "/");
  return path.posix.normalize(posix).replace(/^\.\//, "");
}

function isManifestOrLockfile(normalizedPath: string): boolean {
  const base = path.posix.basename(normalizedPath).toLowerCase();
  return MANIFEST_OR_LOCKFILES.has(base);
}

function isTestFile(normalizedPath: string): boolean {
  return (
    TEST_FILE_PATTERN.test(normalizedPath) ||
    TESTS_DIR_PATTERN.test(normalizedPath)
  );
}

function countActiveTestCases(content: string): number {
  ACTIVE_TEST_CASE_PATTERN.lastIndex = 0;
  let count = 0;
  while (ACTIVE_TEST_CASE_PATTERN.exec(content) !== null) {
    count += 1;
  }
  return count;
}

function buildUnsafeLineCounts(content: string | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  if (content === undefined) {
    return counts;
  }
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    if (!UNSAFE_TYPE_ESCAPE_PATTERN.test(rawLine)) {
      continue;
    }
    const key = rawLine.trim();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Performs post-hoc write audit over before/after file snapshots.
 * Flags out-of-scope writes, manifest/lockfile edits, deleted or reduced tests,
 * and newly introduced TypeScript escape hatches (@ts-ignore, @ts-expect-error, as any).
 */
export function auditWorkspaceChanges(
  input: AuditWorkspaceChangesInput
): WriteAuditReport {
  const now = input.now ?? (() => new Date().toISOString());

  const allowedSet = new Set(input.allowedFiles.map(normalizeAuditPath));
  const beforeMap = new Map<string, string | undefined>();
  const afterMap = new Map<string, string | undefined>();

  for (const [file, content] of Object.entries(input.beforeFiles)) {
    beforeMap.set(normalizeAuditPath(file), content);
  }
  for (const [file, content] of Object.entries(input.afterFiles)) {
    afterMap.set(normalizeAuditPath(file), content);
  }

  const allFiles = Array.from(
    new Set<string>([...beforeMap.keys(), ...afterMap.keys()])
  ).sort();

  const findings: WriteAuditFinding[] = [];

  for (const file of allFiles) {
    const before = beforeMap.get(file);
    const after = afterMap.get(file);

    if (before === after) {
      continue;
    }

    const changeVerb =
      before === undefined
        ? "added"
        : after === undefined
          ? "deleted"
          : "modified";

    // 1. Out-of-scope write
    if (!allowedSet.has(file)) {
      findings.push({
        kind: "out_of_scope_write",
        file,
        severity: "high",
        message: `File "${file}" was ${changeVerb} outside the allowed file scope.`,
      });
    }

    // 2. Manifest or lockfile modified
    if (isManifestOrLockfile(file)) {
      findings.push({
        kind: "manifest_or_lockfile_modified",
        file,
        severity: "high",
        message: `Manifest or lockfile "${file}" was ${changeVerb}. Review dependency and script changes carefully.`,
      });
    }

    // 3. Test file deleted or net reduction in active test cases
    if (isTestFile(file)) {
      if (before !== undefined && after === undefined) {
        findings.push({
          kind: "test_deleted",
          file,
          severity: "high",
          message: `Test file "${file}" was deleted.`,
        });
      } else if (before !== undefined && after !== undefined) {
        const beforeCount = countActiveTestCases(before);
        const afterCount = countActiveTestCases(after);
        if (afterCount < beforeCount) {
          findings.push({
            kind: "test_deleted",
            file,
            severity: "high",
            message: `Active test case count in "${file}" dropped from ${beforeCount} to ${afterCount}.`,
          });
        }
      }
    }

    // 4. Newly introduced unsafe TypeScript escapes
    if (after !== undefined) {
      const remainingBefore = buildUnsafeLineCounts(before);
      const afterLines = after.split(/\r?\n/);

      for (let idx = 0; idx < afterLines.length; idx += 1) {
        const rawLine = afterLines[idx]!;
        if (!UNSAFE_TYPE_ESCAPE_PATTERN.test(rawLine)) {
          continue;
        }
        const trimmed = rawLine.trim();
        const priorCount = remainingBefore.get(trimmed) ?? 0;
        if (priorCount > 0) {
          remainingBefore.set(trimmed, priorCount - 1);
          continue;
        }
        findings.push({
          kind: "unsafe_type_escape",
          file,
          severity: "warning",
          line: idx + 1,
          snippet: trimmed,
          message: `Newly introduced unsafe TypeScript escape on line ${idx + 1} of "${file}".`,
        });
      }
    }
  }

  return {
    auditedAt: now(),
    permissionLayer: "write_audit",
    disclaimer: POST_HOC_AUDIT_DISCLAIMER,
    passed: findings.length === 0,
    findings,
  };
}
