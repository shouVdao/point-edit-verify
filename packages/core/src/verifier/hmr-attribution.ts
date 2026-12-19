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

  // POSIX absolute path (e.g. from Vite compile_error `err.id` / `err.loc.file`) inside projectRoot
  if (projectRoot && withoutQuery.startsWith("/")) {
    const normalizedRoot = normalizeWorktreeRoot(projectRoot);
    if (
      normalizedRoot.startsWith("/") &&
      withoutQuery.startsWith(`${normalizedRoot}/`)
    ) {
      return {
        kind: "relative",
        path: withoutQuery.slice(normalizedRoot.length + 1),
      };
    }
  }

  // Standard Vite web-root relative path (e.g. "/src/components/HeroCard.tsx" or "src/...")
  const rel = normalizePosixRelative(withoutQuery);
  return rel.length > 0
    ? { kind: "relative", path: rel }
    : { kind: "outside_project_root", raw: rawPath };
}

function extractSpecificPaths(files?: readonly string[]): string[] {
  if (!files || files.length === 0) {
    return [];
  }
  return files
    .map((file) => file.trim())
    .filter((file) => file.length > 0 && file !== "*");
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
  origin?: "pev_fast_path" | "external_agent";
  /** True when the session already confirmed its modified frontend files via earlier versioned evidence. */
  hasConfirmedVersionEvidence?: boolean;
}): HmrFileAttributionResult {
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

  if (input.crossedFullReload) {
    const specificReloadPaths = extractSpecificPaths(input.appliedFiles);
    if (specificReloadPaths.length > 0) {
      let sawUnprovableAbsolute = false;
      for (const rawApplied of specificReloadPaths) {
        const resolved = resolveHmrPathToProjectRelative(
          rawApplied,
          input.projectRoot
        );
        if (resolved.kind === "relative" && expectedSet.has(resolved.path)) {
          return {
            status: "full_reload",
            matched: true,
            reason: `Full page reload matched expected file "${resolved.path}" by exact project-relative path.`,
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
            "Full page reload reported an absolute /@fs/ path that cannot be proven against expectedFiles without projectRoot.",
        };
      }
      return {
        status: "mismatched",
        matched: false,
        reason: `Full page reload targeted unrelated file(s) (${specificReloadPaths.join(", ")}); still waiting for confirmation of expected file(s) (${Array.from(expectedSet).join(", ")}).`,
      };
    }

    if (
      input.origin === "external_agent" &&
      !input.hasConfirmedVersionEvidence
    ) {
      return {
        status: "full_reload_unattributed",
        matched: false,
        reason: `Wildcard full page reload succeeded, but cannot alone prove expected file(s) (${Array.from(expectedSet).join(", ")}) took effect without specific path or version confirmation.`,
      };
    }

    return {
      status: "full_reload",
      matched: true,
      reason: "Full page reload reloaded the document.",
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
