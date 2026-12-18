import type {
  VerifiableInvariantRef,
  VerificationDimensionKind,
  VerificationOrigin,
  VerificationPlan,
} from "@pev/protocol";

export const ALL_VERIFICATION_DIMENSIONS: readonly VerificationDimensionKind[] = [
  "static_compile",
  "frontend_runtime",
  "external_tests",
  "api_contract",
  "invariants",
  "write_audit",
];

/**
 * Dimensions carrying substantive verification evidence.
 * `write_audit` is an auxiliary post-hoc scope/security check and MUST NEVER
 * endorse `overallVerdict = "passed"` on its own.
 */
export const SUBSTANTIVE_VERIFICATION_DIMENSIONS = new Set<VerificationDimensionKind>([
  "static_compile",
  "frontend_runtime",
  "external_tests",
  "api_contract",
  "invariants",
]);

export const EXTERNAL_EVIDENCE_DIMENSIONS = new Set<VerificationDimensionKind>([
  "external_tests",
  "api_contract",
  "invariants",
]);

export interface CreateVerificationPlanInput {
  changeId: string;
  watchedFiles: readonly string[];
  origin: VerificationOrigin;
  /** Associated invariants resolved up front (e.g., from feature-map.json). */
  invariants?: readonly VerifiableInvariantRef[];
  /** Explicit invariant IDs to require in addition to `invariants`. */
  requiredInvariantIds?: readonly string[];
  /** Whether a live browser tab is connected for this session. */
  hasConnectedBrowser?: boolean;
  /** Explicit override forcing browser dimensions required (`true`) or optional (`false`). */
  requireBrowser?: boolean;
  /** Explicit contract files detected in this session. */
  contractFiles?: readonly string[];
  /** Optional explicit requiredDimensions override. */
  requiredDimensions?: readonly VerificationDimensionKind[];
  /** Optional explicit optionalDimensions override. */
  optionalDimensions?: readonly VerificationDimensionKind[];
  baselineVersion: string;
  createdAt?: string;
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

function isOpenApiContractPath(normalizedPath: string): boolean {
  return (
    /(?:^|\/)(?:[^/]*openapi[^/]*|swagger[^/]*)\.json$/i.test(normalizedPath) ||
    /(?:^|\/)contracts\/[^/]+\.json$/i.test(normalizedPath)
  );
}

function isTestFilePath(normalizedPath: string): boolean {
  return (
    /(?:^|\/)(?:test|tests|__tests__)\//i.test(normalizedPath) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalizedPath)
  );
}

function isFrontendUiPath(normalizedPath: string): boolean {
  if (isTestFilePath(normalizedPath) || isOpenApiContractPath(normalizedPath)) {
    return false;
  }
  if (/(?:^|\/)(?:server|backend|api|contracts|scripts)\//i.test(normalizedPath)) {
    return false;
  }
  return /\.(?:tsx|jsx|vue|css|scss|sass|less|html)$/i.test(normalizedPath);
}

function isBackendPath(normalizedPath: string): boolean {
  if (isTestFilePath(normalizedPath) || isOpenApiContractPath(normalizedPath)) {
    return false;
  }
  return (
    /(?:^|\/)(?:server|backend|api|services|models|db|workers)\//i.test(
      normalizedPath
    ) ||
    (/\.(?:[cm]?[jt]s|py|go|rs|java|sql)$/i.test(normalizedPath) &&
      !isFrontendUiPath(normalizedPath))
  );
}

export function dedupPreserveOrder<T>(items: readonly T[]): T[] {
  const seen = new Set<T>();
  const out: T[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Deterministically builds a `VerificationPlan` from `watchedFiles`, resolved
 * invariants, origin, and browser availability:
 * - PEV fast-path edits always require `static_compile` and `frontend_runtime`.
 * - Pure backend edits (or headless sessions with required backend checks) place
 *   `static_compile` / `frontend_runtime` into `optionalDimensions` so missing a
 *   browser never blocks backend verification, while keeping `external_tests`,
 *   `invariants`, and `api_contract` required as appropriate.
 * - `write_audit` defaults to `optionalDimensions` and can never alone endorse `passed`.
 */
export function createVerificationPlan(
  input: CreateVerificationPlanInput
): VerificationPlan {
  const watchedFiles = dedupPreserveOrder(
    input.watchedFiles
      .map(normalizePosixRelative)
      .filter((file) => file.length > 0)
  );

  const requiredInvariants = dedupPreserveOrder([
    ...(input.invariants ?? [])
      .filter(
        (inv) =>
          inv.severity === "critical" ||
          (inv.verification !== undefined && inv.verification.type !== "manual")
      )
      .map((inv) => inv.id),
    ...(input.requiredInvariantIds ?? []).filter(
      (id) => typeof id === "string" && id.trim().length > 0
    ),
  ]);

  let requiredDimensions: VerificationDimensionKind[];
  let optionalDimensions: VerificationDimensionKind[];

  if (input.requiredDimensions !== undefined) {
    requiredDimensions = dedupPreserveOrder(input.requiredDimensions);
    if (
      requiredInvariants.length > 0 &&
      !requiredDimensions.includes("invariants")
    ) {
      requiredDimensions.push("invariants");
    }
    const reqSet = new Set(requiredDimensions);
    optionalDimensions =
      input.optionalDimensions !== undefined
        ? dedupPreserveOrder(
            input.optionalDimensions.filter((d) => !reqSet.has(d))
          )
        : ALL_VERIFICATION_DIMENSIONS.filter((d) => !reqSet.has(d));
  } else {
    const hasContractFiles =
      (input.contractFiles?.length ?? 0) > 0 ||
      watchedFiles.some(isOpenApiContractPath);
    const hasFrontendFiles = watchedFiles.some(isFrontendUiPath);
    const hasBackendFiles = watchedFiles.some(isBackendPath);
    const hasInvariants = requiredInvariants.length > 0;
    const hasBackendRequiredDim =
      hasInvariants || hasContractFiles || hasBackendFiles;

    const requireFrontend =
      input.requireBrowser !== undefined
        ? input.requireBrowser
        : input.origin === "pev_fast_path"
          ? true
          : hasFrontendFiles &&
            (Boolean(input.hasConnectedBrowser) || !hasBackendRequiredDim);

    const reqList: VerificationDimensionKind[] = [];
    if (requireFrontend) {
      reqList.push("static_compile", "frontend_runtime");
    }
    if (hasInvariants) {
      reqList.push("external_tests", "invariants");
    } else if (
      input.origin === "external_agent" &&
      (hasBackendFiles || !requireFrontend)
    ) {
      reqList.push("external_tests");
    }
    if (hasContractFiles) {
      reqList.push("api_contract");
    }

    requiredDimensions = dedupPreserveOrder(reqList);
    const reqSet = new Set(requiredDimensions);
    optionalDimensions =
      input.optionalDimensions !== undefined
        ? dedupPreserveOrder(
            input.optionalDimensions.filter((d) => !reqSet.has(d))
          )
        : ALL_VERIFICATION_DIMENSIONS.filter((d) => !reqSet.has(d));
  }

  return {
    changeId: input.changeId,
    watchedFiles,
    requiredDimensions,
    requiredInvariants,
    optionalDimensions,
    baselineVersion: input.baselineVersion,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}
