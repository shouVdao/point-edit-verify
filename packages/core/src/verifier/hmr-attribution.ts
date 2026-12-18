import type { FileAttributionStatus } from "@pev/protocol";
import { normalizeWorktreeRoot } from "./invariant-matcher.js";

export interface HmrFileAttributionResult {
  status: FileAttributionStatus;
  matched: boolean;
  reason: string;
}

function normalizePosixRelative(rawPath: string): string {
  return rawPath
    .replaceAll("\\", "/")
    .trim()
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function normalizeDriveCase(posixPath: string): string {
  return posixPath.replace(
    /^([A-Za-z]):\//,
    (_m, drive: string) => `${drive.toLowerCase()}:/`
  );
}

type ResolvedHmrPath =
  | { kind: "relative"; path: string }
  | { kind: "outside_project_root"; raw: string }
  | { kind: "unprovable_absolute"; raw: string };

/**
 * Resolves a single Vite HMR path strictly to a project-relative POSIX path.
 * - Web-root paths (`/src/App.tsx?t=123`) normalize to `"src/App.tsx"` (exact match only).
 * - `/@fs/<abs>` or OS absolute paths (`C:/...`, `/Users/...`) are ONLY accepted when
 *   `projectRoot` is known and the normalized path lies strictly inside `projectRoot`.
 * - NEVER falls back to unsafe suffix matching across arbitrary directories.
 */
function resolveHmrPathToProjectRelative(
  rawPath: string,
  projectRoot?: string
): ResolvedHmrPath {
  const withoutQuery = (rawPath.split(/[?#]/, 1)[0] ?? rawPath)
    .replaceAll("\\", "/")
    .trim();

  if (withoutQuery.length === 0) {
    return { kind: "outside_project_root", raw: rawPath };
  }

  let absCandidate: string | null = null;
  if (withoutQuery.startsWith("/@fs/")) {
    let rest = withoutQuery.slice("/@fs/".length);
    if (/^\/[A-Za-z]:\//.test(rest)) {
      rest = rest.slice(1);
    } else if (!/^[A-Za-z]:\//.test(rest) && !rest.startsWith("/")) {
      rest = `/${rest}`;
    }
    absCandidate = normalizeDriveCase(rest);
  } else if (/^[A-Za-z]:\//.test(withoutQuery)) {
    absCandidate = normalizeDriveCase(withoutQuery);
  }

  if (absCandidate !== null) {
    if (!projectRoot) {
      return { kind: "unprovable_absolute", raw: rawPath };
    }
    const normalizedRoot = normalizeWorktreeRoot(projectRoot);
    if (absCandidate.startsWith(`${normalizedRoot}/`)) {
      return {
        kind: "relative",
        path: absCandidate.slice(normalizedRoot.length + 1),
      };
    }
    return { kind: "outside_project_root", raw: rawPath };
  }

  // Standard Vite web-root relative path (e.g. "/src/components/HeroCard.tsx" or "src/...")
  const rel = normalizePosixRelative(withoutQuery);
  return rel.length > 0
    ? { kind: "relative", path: rel }
    : { kind: "outside_project_root", raw: rawPath };
}

/**
 * Evaluates strict project-root-relative HMR file attribution between `appliedFiles`
 * and `expectedFiles`. Never uses suffix matching across different directories and
 * never treats empty `expectedFiles` as proven attribution.
 */
export function evaluateHmrFileAttribution(input: {
  appliedFiles?: readonly string[];
  expectedFiles: readonly string[];
  crossedFullReload: boolean;
  projectRoot?: string;
}): HmrFileAttributionResult {
  if (input.crossedFullReload) {
    return {
      status: "full_reload",
      matched: true,
      reason: "Full page reload reloaded the document.",
    };
  }

  const expectedSet = new Set(
    input.expectedFiles
      .map(normalizePosixRelative)
      .filter((file) => file.length > 0)
  );
  if (expectedSet.size === 0) {
    return {
      status: "no_expected_files",
      matched: false,
      reason:
        "Baseline recorded no expectedFiles; HMR file attribution cannot be proven.",
    };
  }

  if (input.appliedFiles === undefined) {
    return {
      status: "unverified_missing_files",
      matched: false,
      reason:
        "Observation omitted appliedFiles; HMR file attribution is unverified.",
    };
  }

  let sawUnprovableAbsolute = false;
  for (const rawApplied of input.appliedFiles) {
    const resolved = resolveHmrPathToProjectRelative(
      rawApplied,
      input.projectRoot
    );
    if (resolved.kind === "relative" && expectedSet.has(resolved.path)) {
      return {
        status: "matched",
        matched: true,
        reason: `Matched expected file "${resolved.path}" by exact project-relative path.`,
      };
    }
    if (resolved.kind === "unprovable_absolute") {
      sawUnprovableAbsolute = true;
    }
  }

  if (sawUnprovableAbsolute) {
    return {
      status: "unprovable_absolute_path",
      matched: false,
      reason:
        "Observed absolute /@fs/ HMR path cannot be proven against expectedFiles without projectRoot.",
    };
  }

  const observedList =
    input.appliedFiles.length > 0 ? input.appliedFiles.join(", ") : "none";
  return {
    status: "mismatched",
    matched: false,
    reason: `Observed runtime update only for unrelated file(s) (${observedList}); still waiting for confirmation of expected file(s) (${Array.from(expectedSet).join(", ")}).`,
  };
}
