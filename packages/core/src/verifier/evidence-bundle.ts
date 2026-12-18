import type {
  ContractCheckResult,
  ExternalCheckReportInput,
  ExternalEvidenceSourceKind,
  ExternalTestCaseResult,
  ExternalTestReportMetadata,
  FileSystemPort,
  IngestedExternalEvidence,
  PevEvidenceBundle,
} from "@pev/protocol";
import { sha256 } from "../utils/hash.js";
import {
  normalizePosixRelative,
  normalizeWorktreeRoot,
} from "./invariant-matcher.js";
import {
  parseVitestJsonReport,
  REPORT_METADATA_COUNTER_KEYS,
} from "./vitest-parser.js";

export const PEV_EVIDENCE_BUNDLE_FORMAT = "pev.evidence.bundle" as const;
/**
 * Small tolerance (5ms) accounting for sub-millisecond filesystem mtime precision
 * (e.g. NTFS fractional mtimeMs vs integer Date.now() within the same millisecond tick).
 */
export const DEFAULT_MTIME_TOLERANCE_MS = 5;

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;

export function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableJsonStringify(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJsonStringify(v)}`).join(",")}}`;
}

/**
 * Computes a deterministic SHA-256 hex digest over all canonical fields of an
 * unsigned `PevEvidenceBundle`, catching casual tampering or field splicing.
 */
export function computeEvidenceBundleDigest(
  payload: Omit<PevEvidenceBundle, "bundleDigest">
): string {
  return sha256(stableJsonStringify(payload));
}

function isProtectedMetadataPath(normalizedPath: string): boolean {
  return normalizedPath.split("/").some((segment) => {
    const lower = segment.toLowerCase();
    return lower === ".pev" || lower === ".git";
  });
}

/**
 * Validates untrusted `ExternalTestReportMetadata` supplied alongside a structured
 * report so suite-level failures / runner errors / counter contradictions survive
 * ingestion and reach `evaluateExternalEvidenceDimensions`.
 */
function normalizeExternalTestReportMetadata(
  raw: unknown
): { ok: true; metadata: ExternalTestReportMetadata } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      error: "External check report 'reportMetadata' must be an object.",
    };
  }
  const rec = raw as Record<string, unknown>;
  const metadata: ExternalTestReportMetadata = {
    skippedCount: 0,
    suiteErrors: [],
    countContradictions: [],
    countsConsistent: true,
  };

  if (rec.success !== undefined) {
    if (typeof rec.success !== "boolean") {
      return {
        ok: false,
        error: "External check report 'reportMetadata.success' must be a boolean.",
      };
    }
    metadata.success = rec.success;
  }

  for (const key of REPORT_METADATA_COUNTER_KEYS) {
    const value = rec[key];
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
        error: `External check report 'reportMetadata.${key}' must be a non-negative integer.`,
      };
    }
    metadata[key] = value;
  }

  if (rec.skippedCount !== undefined) {
    if (
      typeof rec.skippedCount !== "number" ||
      !Number.isFinite(rec.skippedCount) ||
      rec.skippedCount < 0 ||
      !Number.isInteger(rec.skippedCount)
    ) {
      return {
        ok: false,
        error:
          "External check report 'reportMetadata.skippedCount' must be a non-negative integer.",
      };
    }
    metadata.skippedCount = rec.skippedCount;
  }

  if (rec.suiteErrors !== undefined) {
    if (!Array.isArray(rec.suiteErrors)) {
      return {
        ok: false,
        error: "External check report 'reportMetadata.suiteErrors' must be an array.",
      };
    }
    for (const item of rec.suiteErrors) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return {
          ok: false,
          error:
            "External check report 'reportMetadata.suiteErrors' contains a malformed entry.",
        };
      }
      const itemRec = item as Record<string, unknown>;
      if (
        typeof itemRec.suiteFile !== "string" ||
        typeof itemRec.message !== "string"
      ) {
        return {
          ok: false,
          error:
            "External check report 'reportMetadata.suiteErrors' entries require 'suiteFile' and 'message' strings.",
        };
      }
      metadata.suiteErrors.push({
        suiteFile: itemRec.suiteFile,
        ...(typeof itemRec.status === "string" ? { status: itemRec.status } : {}),
        message: itemRec.message,
      });
    }
  }

  if (rec.countContradictions !== undefined) {
    if (
      !Array.isArray(rec.countContradictions) ||
      rec.countContradictions.some((item) => typeof item !== "string")
    ) {
      return {
        ok: false,
        error:
          "External check report 'reportMetadata.countContradictions' must be an array of strings.",
      };
    }
    metadata.countContradictions = rec.countContradictions.filter(
      (item): item is string => item.trim().length > 0
    );
  }

  if (rec.countsConsistent !== undefined) {
    if (typeof rec.countsConsistent !== "boolean") {
      return {
        ok: false,
        error:
          "External check report 'reportMetadata.countsConsistent' must be a boolean.",
      };
    }
    metadata.countsConsistent = rec.countsConsistent;
  }

  // Listing an explicit contradiction can never coexist with a "consistent" claim.
  if (metadata.countContradictions.length > 0) {
    metadata.countsConsistent = false;
  }

  return { ok: true, metadata };
}

export interface IngestExternalCheckReportDeps {
  projectRoot: string;
  fs: FileSystemPort;
  /** Optional list of watched/expected files that MUST be covered in provenance.fileHashes. */
  expectedWatchedFiles?: readonly string[];
  /**
   * Optional epoch ms start time extracted directly from the raw test runner report
   * (e.g. Vitest JSON `startTime`), cross-checked against provenance timestamps and
   * live disk `mtimeMs` to catch post-edit hash splicing onto stale test reports.
   */
  reportStartTimeMs?: number;
  /**
   * Filesystem mtime rounding tolerance in milliseconds (default: 5ms).
   */
  mtimeToleranceMs?: number;
  now?: () => string;
}

/**
 * Pure, strictly read-only evidence ingestor.
 * Verifies worktree identity, path containment, non-empty version binding, and live
 * disk SHA-256 hashes BEFORE any external test or API contract report can contribute
 * to passing verification dimensions.
 *
 * Performs ZERO disk writes and ZERO shell execution.
 */
export async function ingestExternalCheckReport(
  input: ExternalCheckReportInput,
  deps: IngestExternalCheckReportDeps
): Promise<IngestedExternalEvidence> {
  const ingestedAt = (deps.now ?? (() => new Date().toISOString()))();

  const makeMalformed = (reason: string): IngestedExternalEvidence => ({
    changeId: typeof input?.changeId === "string" ? input.changeId : "",
    ingestedAt,
    attributionStatus: "malformed",
    attributionReason: reason,
    provenance: {
      source: input?.provenance?.source ?? "structured_report",
      worktreeRoot:
        typeof input?.provenance?.worktreeRoot === "string"
          ? input.provenance.worktreeRoot
          : "",
      fileHashes: {},
      reportedAt:
        typeof input?.provenance?.reportedAt === "string"
          ? input.provenance.reportedAt
          : "",
    },
    matchedFiles: [],
    mismatchedFiles: [],
    tests: [],
  });

  if (
    !input ||
    typeof input !== "object" ||
    typeof input.changeId !== "string" ||
    input.changeId.trim().length === 0
  ) {
    return makeMalformed("External check report is missing a valid changeId.");
  }

  const prov = input.provenance;
  if (
    !prov ||
    typeof prov !== "object" ||
    (prov.source !== "vitest_json" &&
      prov.source !== "openapi_diff" &&
      prov.source !== "structured_report") ||
    typeof prov.worktreeRoot !== "string" ||
    prov.worktreeRoot.trim().length === 0 ||
    typeof prov.reportedAt !== "string" ||
    prov.reportedAt.trim().length === 0 ||
    !prov.fileHashes ||
    typeof prov.fileHashes !== "object" ||
    Array.isArray(prov.fileHashes)
  ) {
    return makeMalformed(
      "External check report provenance is malformed (requires source, worktreeRoot, reportedAt, and fileHashes)."
    );
  }

  if (Number.isNaN(Date.parse(prov.reportedAt))) {
    return makeMalformed(
      `External check report provenance.reportedAt "${prov.reportedAt}" is not a valid ISO timestamp.`
    );
  }
  const reportedAtMs = Date.parse(prov.reportedAt);
  const toleranceMs =
    deps.mtimeToleranceMs !== undefined &&
    Number.isFinite(deps.mtimeToleranceMs) &&
    deps.mtimeToleranceMs >= 0
      ? deps.mtimeToleranceMs
      : DEFAULT_MTIME_TOLERANCE_MS;

  let startedAtMs: number | undefined;
  if (prov.startedAt !== undefined) {
    if (typeof prov.startedAt !== "string" || prov.startedAt.trim().length === 0) {
      return makeMalformed(
        "External check report provenance.startedAt must be a non-empty ISO timestamp string."
      );
    }
    const parsedStarted = Date.parse(prov.startedAt);
    if (Number.isNaN(parsedStarted)) {
      return makeMalformed(
        `External check report provenance.startedAt "${prov.startedAt}" is not a valid ISO timestamp.`
      );
    }
    startedAtMs = parsedStarted;
  }

  let provenanceStartTimeMs: number | undefined;
  if (prov.reportStartTimeMs !== undefined) {
    if (
      typeof prov.reportStartTimeMs !== "number" ||
      !Number.isFinite(prov.reportStartTimeMs) ||
      prov.reportStartTimeMs <= 0
    ) {
      return makeMalformed(
        "External check report provenance.reportStartTimeMs must be a positive finite epoch millisecond number."
      );
    }
    provenanceStartTimeMs = prov.reportStartTimeMs;
  }

  let normalizedMtimes: Record<string, number> | undefined;
  if (prov.fileMtimesMs !== undefined) {
    if (
      !prov.fileMtimesMs ||
      typeof prov.fileMtimesMs !== "object" ||
      Array.isArray(prov.fileMtimesMs)
    ) {
      return makeMalformed(
        "External check report provenance.fileMtimesMs must be an object mapping file paths to epoch millisecond timestamps."
      );
    }
    normalizedMtimes = {};
    for (const [rawFile, rawMtime] of Object.entries(prov.fileMtimesMs)) {
      if (
        typeof rawMtime !== "number" ||
        !Number.isFinite(rawMtime) ||
        rawMtime < 0
      ) {
        return makeMalformed(
          `Invalid mtimeMs value for "${rawFile}" in provenance.fileMtimesMs.`
        );
      }
      let normalizedFile: string;
      try {
        normalizedFile = deps.fs.normalizeProjectPath(rawFile);
      } catch {
        return makeMalformed(
          `File "${rawFile}" in provenance.fileMtimesMs escapes project root.`
        );
      }
      if (isProtectedMetadataPath(normalizedFile)) {
        return makeMalformed(
          `File "${rawFile}" in provenance.fileMtimesMs targets protected internal metadata.`
        );
      }
      normalizedMtimes[normalizedFile] = rawMtime;
    }
  }

  // Validate tests array if present
  const validatedTests: ExternalTestCaseResult[] = [];
  if (input.tests !== undefined) {
    if (!Array.isArray(input.tests)) {
      return makeMalformed("External check report 'tests' must be an array.");
    }
    for (const item of input.tests) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof item.testId !== "string" ||
        item.testId.trim().length === 0 ||
        typeof item.name !== "string" ||
        item.name.trim().length === 0 ||
        (item.status !== "passed" &&
          item.status !== "failed" &&
          item.status !== "skipped")
      ) {
        return makeMalformed(
          "External check report contains a malformed test case entry."
        );
      }
      validatedTests.push({
        testId: item.testId.trim(),
        name: item.name.trim(),
        status: item.status,
        ...(typeof item.file === "string" && item.file.trim().length > 0
          ? { file: normalizePosixRelative(item.file) }
          : {}),
        ...(typeof item.errorMessage === "string" && item.errorMessage.length > 0
          ? { errorMessage: item.errorMessage }
          : {}),
        ...(Array.isArray(item.invariantIds)
          ? {
              invariantIds: item.invariantIds.filter(
                (id): id is string =>
                  typeof id === "string" && id.trim().length > 0
              ),
            }
          : {}),
      });
    }
  }

  // Validate optional report-level metadata (suite/runner errors, counters, contradictions)
  let validatedReportMetadata: ExternalTestReportMetadata | undefined;
  if (input.reportMetadata !== undefined) {
    const metadataResult = normalizeExternalTestReportMetadata(input.reportMetadata);
    if (!metadataResult.ok) {
      return makeMalformed(metadataResult.error);
    }
    validatedReportMetadata = metadataResult.metadata;
  }

  // Validate contractCheck if present
  let validatedContract: ContractCheckResult | undefined;
  if (input.contractCheck !== undefined) {
    const cc = input.contractCheck;
    if (
      !cc ||
      typeof cc !== "object" ||
      typeof cc.contractFile !== "string" ||
      cc.contractFile.trim().length === 0 ||
      (cc.status !== "passed" &&
        cc.status !== "failed" &&
        cc.status !== "unavailable" &&
        cc.status !== "inconclusive") ||
      typeof cc.summary !== "string" ||
      (cc.coverageStatus !== undefined &&
        cc.coverageStatus !== "full" &&
        cc.coverageStatus !== "partial") ||
      (cc.uncheckedAreas !== undefined && !Array.isArray(cc.uncheckedAreas))
    ) {
      return makeMalformed("External check report 'contractCheck' is malformed.");
    }
    try {
      const normalizedContract = deps.fs.normalizeProjectPath(cc.contractFile);
      if (isProtectedMetadataPath(normalizedContract)) {
        return makeMalformed(
          `contractFile "${cc.contractFile}" targets protected internal metadata.`
        );
      }
      const uncheckedAreas = Array.isArray(cc.uncheckedAreas)
        ? cc.uncheckedAreas.filter(
            (u): u is string => typeof u === "string" && u.trim().length > 0
          )
        : undefined;
      validatedContract = {
        contractFile: normalizedContract,
        status: cc.status,
        ...(Array.isArray(cc.breakingChanges)
          ? {
              breakingChanges: cc.breakingChanges.filter(
                (b): b is string => typeof b === "string" && b.trim().length > 0
              ),
            }
          : {}),
        ...(uncheckedAreas && uncheckedAreas.length > 0
          ? { uncheckedAreas }
          : {}),
        ...(cc.coverageStatus !== undefined
          ? { coverageStatus: cc.coverageStatus }
          : {}),
        summary: cc.summary,
      };
    } catch {
      return makeMalformed(
        `contractFile "${cc.contractFile}" escapes project root.`
      );
    }
  }

  // 1. Worktree root binding check
  const normalizedExpectedRoot = normalizeWorktreeRoot(deps.projectRoot);
  const normalizedClaimedRoot = normalizeWorktreeRoot(prov.worktreeRoot);
  if (normalizedClaimedRoot !== normalizedExpectedRoot) {
    return {
      changeId: input.changeId,
      ingestedAt,
      attributionStatus: "worktree_mismatch",
      attributionReason: `Evidence worktreeRoot "${prov.worktreeRoot}" does not match active workspace "${deps.projectRoot}".`,
      provenance: { ...prov },
      matchedFiles: [],
      mismatchedFiles: [],
      tests: validatedTests,
      ...(validatedReportMetadata !== undefined
        ? { reportMetadata: validatedReportMetadata }
        : {}),
      ...(validatedContract ? { contractCheck: validatedContract } : {}),
    };
  }

  // 2. Non-empty version binding + path containment + SHA-256 validation
  const rawEntries = Object.entries(prov.fileHashes);
  if (rawEntries.length === 0) {
    return {
      changeId: input.changeId,
      ingestedAt,
      attributionStatus: "missing_version_binding",
      attributionReason:
        "External check report omitted provenance.fileHashes; evidence cannot be attributed to current source code.",
      provenance: { ...prov },
      matchedFiles: [],
      mismatchedFiles: [],
      tests: validatedTests,
      ...(validatedReportMetadata !== undefined
        ? { reportMetadata: validatedReportMetadata }
        : {}),
      ...(validatedContract ? { contractCheck: validatedContract } : {}),
    };
  }

  const normalizedHashes: Record<string, string> = {};
  for (const [rawFile, claimedHash] of rawEntries) {
    if (typeof claimedHash !== "string" || !SHA256_HEX_PATTERN.test(claimedHash)) {
      return makeMalformed(
        `Invalid SHA-256 hash for "${rawFile}" in provenance.fileHashes.`
      );
    }
    let normalizedFile: string;
    try {
      normalizedFile = deps.fs.normalizeProjectPath(rawFile);
    } catch {
      return makeMalformed(
        `File "${rawFile}" in provenance.fileHashes escapes project root.`
      );
    }
    if (isProtectedMetadataPath(normalizedFile)) {
      return makeMalformed(
        `File "${rawFile}" in provenance.fileHashes targets protected internal metadata.`
      );
    }
    normalizedHashes[normalizedFile] = claimedHash.toLowerCase();
  }

  // Check coverage of expected watched files (if session watched specific files)
  if (deps.expectedWatchedFiles && deps.expectedWatchedFiles.length > 0) {
    const missingWatched: string[] = [];
    for (const rawWatched of deps.expectedWatchedFiles) {
      const normalizedWatched = normalizePosixRelative(rawWatched);
      if (!(normalizedWatched in normalizedHashes)) {
        missingWatched.push(normalizedWatched);
      }
    }
    if (missingWatched.length > 0) {
      return {
        changeId: input.changeId,
        ingestedAt,
        attributionStatus: "missing_version_binding",
        attributionReason: `Evidence provenance.fileHashes does not bind watched file(s): ${missingWatched.join(", ")}.`,
        provenance: {
          ...prov,
          fileHashes: normalizedHashes,
        },
        matchedFiles: [],
        mismatchedFiles: missingWatched,
        tests: validatedTests,
        ...(validatedReportMetadata !== undefined
          ? { reportMetadata: validatedReportMetadata }
          : {}),
        ...(validatedContract ? { contractCheck: validatedContract } : {}),
      };
    }
  }

  // 3. Verify EVERY claimed file hash against live disk content
  const matchedFiles: string[] = [];
  const mismatchedFiles: string[] = [];

  for (const [normalizedFile, claimedHash] of Object.entries(normalizedHashes).sort(
    ([a], [b]) => a.localeCompare(b)
  )) {
    try {
      const liveContent = await deps.fs.readFile(normalizedFile);
      const liveHash = sha256(liveContent);
      if (liveHash === claimedHash) {
        matchedFiles.push(normalizedFile);
      } else {
        mismatchedFiles.push(normalizedFile);
      }
    } catch {
      mismatchedFiles.push(normalizedFile);
    }
  }

  if (mismatchedFiles.length > 0) {
    return {
      changeId: input.changeId,
      ingestedAt,
      attributionStatus: "stale_file_hash",
      attributionReason: `Evidence is stale: live disk SHA-256 no longer matches provenance.fileHashes for ${mismatchedFiles.join(", ")}.`,
      provenance: {
        ...prov,
        fileHashes: normalizedHashes,
        ...(normalizedMtimes !== undefined ? { fileMtimesMs: normalizedMtimes } : {}),
      },
      matchedFiles,
      mismatchedFiles,
      tests: validatedTests,
      ...(validatedReportMetadata !== undefined
        ? { reportMetadata: validatedReportMetadata }
        : {}),
      ...(validatedContract ? { contractCheck: validatedContract } : {}),
    };
  }

  // 4. Secondary anti-forgery verification: report start time consistency & live disk mtimeMs
  const reportStartTimeFromRunner =
    deps.reportStartTimeMs !== undefined &&
    Number.isFinite(deps.reportStartTimeMs) &&
    deps.reportStartTimeMs > 0
      ? deps.reportStartTimeMs
      : undefined;

  const makeStaleTimestamp = (
    reason: string,
    flaggedFiles: string[] = []
  ): IngestedExternalEvidence => {
    const flaggedSet = new Set(flaggedFiles);
    return {
      changeId: input.changeId,
      ingestedAt,
      attributionStatus: "stale_report_timestamp",
      attributionReason: reason,
      provenance: {
        ...prov,
        fileHashes: normalizedHashes,
        ...(normalizedMtimes !== undefined ? { fileMtimesMs: normalizedMtimes } : {}),
        ...(reportStartTimeFromRunner !== undefined &&
        provenanceStartTimeMs === undefined
          ? { reportStartTimeMs: reportStartTimeFromRunner }
          : {}),
      },
      matchedFiles: matchedFiles.filter((f) => !flaggedSet.has(f)),
      mismatchedFiles: flaggedFiles,
      tests: validatedTests,
      ...(validatedReportMetadata !== undefined
        ? { reportMetadata: validatedReportMetadata }
        : {}),
      ...(validatedContract ? { contractCheck: validatedContract } : {}),
    };
  };

  if (startedAtMs !== undefined && startedAtMs > reportedAtMs + toleranceMs) {
    return makeStaleTimestamp(
      `Evidence timestamps are inconsistent: provenance.startedAt (${prov.startedAt}) is later than provenance.reportedAt (${prov.reportedAt}).`,
      matchedFiles
    );
  }

  if (
    provenanceStartTimeMs !== undefined &&
    provenanceStartTimeMs > reportedAtMs + toleranceMs
  ) {
    return makeStaleTimestamp(
      `Evidence timestamps are inconsistent: provenance.reportStartTimeMs (${new Date(provenanceStartTimeMs).toISOString()}) is later than provenance.reportedAt (${prov.reportedAt}).`,
      matchedFiles
    );
  }

  if (reportStartTimeFromRunner !== undefined) {
    if (reportStartTimeFromRunner > reportedAtMs + toleranceMs) {
      return makeStaleTimestamp(
        `Evidence timestamps are inconsistent: report startTime (${new Date(reportStartTimeFromRunner).toISOString()}) is later than provenance.reportedAt (${prov.reportedAt}).`,
        matchedFiles
      );
    }
    if (
      provenanceStartTimeMs !== undefined &&
      Math.abs(provenanceStartTimeMs - reportStartTimeFromRunner) > toleranceMs
    ) {
      return makeStaleTimestamp(
        `Tampered timestamp metadata: provenance.reportStartTimeMs (${provenanceStartTimeMs}) contradicts test report startTime (${reportStartTimeFromRunner}).`,
        matchedFiles
      );
    }
    if (
      startedAtMs !== undefined &&
      startedAtMs > reportStartTimeFromRunner + toleranceMs
    ) {
      return makeStaleTimestamp(
        `Tampered timestamp metadata: provenance.startedAt (${prov.startedAt}) is later than test report startTime (${new Date(reportStartTimeFromRunner).toISOString()}).`,
        matchedFiles
      );
    }
  }

  if (
    provenanceStartTimeMs !== undefined &&
    startedAtMs !== undefined &&
    startedAtMs > provenanceStartTimeMs + toleranceMs
  ) {
    return makeStaleTimestamp(
      `Tampered timestamp metadata: provenance.startedAt (${prov.startedAt}) is later than provenance.reportStartTimeMs (${new Date(provenanceStartTimeMs).toISOString()}).`,
      matchedFiles
    );
  }

  const startCandidates = [
    reportStartTimeFromRunner,
    provenanceStartTimeMs,
    startedAtMs,
  ].filter((v): v is number => v !== undefined);
  const effectiveReportStartTimeMs =
    startCandidates.length > 0 ? Math.min(...startCandidates) : undefined;

  if (
    deps.fs.getFileMtimeMs &&
    (effectiveReportStartTimeMs !== undefined || normalizedMtimes !== undefined)
  ) {
    const staleMtimeFiles: string[] = [];
    const staleReasons: string[] = [];

    for (const normalizedFile of matchedFiles) {
      let liveMtimeMs: number | null;
      try {
        liveMtimeMs = await deps.fs.getFileMtimeMs(normalizedFile);
      } catch {
        liveMtimeMs = null;
      }
      if (liveMtimeMs === null) {
        staleMtimeFiles.push(normalizedFile);
        staleReasons.push(`${normalizedFile}: live disk mtime unavailable`);
        continue;
      }

      if (
        effectiveReportStartTimeMs !== undefined &&
        liveMtimeMs > effectiveReportStartTimeMs + toleranceMs
      ) {
        staleMtimeFiles.push(normalizedFile);
        staleReasons.push(
          `${normalizedFile}: disk mtime (${new Date(liveMtimeMs).toISOString()}) is newer than report startTime (${new Date(effectiveReportStartTimeMs).toISOString()})`
        );
        continue;
      }

      if (
        effectiveReportStartTimeMs !== undefined &&
        liveMtimeMs > reportedAtMs + toleranceMs
      ) {
        staleMtimeFiles.push(normalizedFile);
        staleReasons.push(
          `${normalizedFile}: disk mtime (${new Date(liveMtimeMs).toISOString()}) is newer than reportedAt (${prov.reportedAt})`
        );
        continue;
      }

      if (normalizedMtimes !== undefined) {
        const snapshotMtimeMs = normalizedMtimes[normalizedFile];
        if (snapshotMtimeMs === undefined) {
          staleMtimeFiles.push(normalizedFile);
          staleReasons.push(
            `${normalizedFile}: missing mtime snapshot in provenance.fileMtimesMs`
          );
          continue;
        }
        if (Math.abs(liveMtimeMs - snapshotMtimeMs) > toleranceMs) {
          staleMtimeFiles.push(normalizedFile);
          staleReasons.push(
            `${normalizedFile}: live disk mtime (${liveMtimeMs}) diverged from packed mtime (${snapshotMtimeMs})`
          );
        }
      }
    }

    if (staleMtimeFiles.length > 0) {
      return makeStaleTimestamp(
        `Evidence failed mtime anti-forgery check (${staleReasons.join("; ")}). Re-run tests after your latest edit and re-pack evidence.`,
        staleMtimeFiles
      );
    }
  }

  return {
    changeId: input.changeId,
    ingestedAt,
    attributionStatus: "verified_match",
    attributionReason:
      effectiveReportStartTimeMs !== undefined
        ? `Verified live disk SHA-256 and mtime <= reportStartTime across ${matchedFiles.length} file(s) in worktree.`
        : `Verified live disk SHA-256 match across ${matchedFiles.length} file(s) in worktree.`,
    provenance: {
      ...prov,
      fileHashes: normalizedHashes,
      ...(normalizedMtimes !== undefined ? { fileMtimesMs: normalizedMtimes } : {}),
      ...(reportStartTimeFromRunner !== undefined &&
      provenanceStartTimeMs === undefined
        ? { reportStartTimeMs: reportStartTimeFromRunner }
        : {}),
    },
    matchedFiles,
    mismatchedFiles: [],
    tests: validatedTests,
    ...(validatedReportMetadata !== undefined
      ? { reportMetadata: validatedReportMetadata }
      : {}),
    ...(validatedContract ? { contractCheck: validatedContract } : {}),
  };
}

export type JsonObject = Record<string, unknown>;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface PackEvidenceBundleOptions {
  projectRoot: string;
  fs: FileSystemPort;
  /** Project-relative POSIX file paths whose live SHA-256 hashes & mtimes will be bound into the bundle. */
  files: readonly string[];
  source?: ExternalEvidenceSourceKind;
  vitestJson?: string | unknown;
  tests?: ExternalTestCaseResult[];
  contractFile?: string;
  contractCheck?: ContractCheckResult;
  /**
   * Optional pre-run file hashes captured BEFORE test execution completed (e.g. via
   * `vitest --reporter=json | pev report pack --stdin`). Any mismatch fails atomically.
   */
  preRunFileHashes?: Record<string, string>;
  /** Optional ISO 8601 timestamp when test/check execution started. */
  startedAt?: string;
  /** Optional ISO 8601 timestamp when the report was packed (defaults to now()). */
  reportedAt?: string;
  /** Reject packing if any bound file's mtimeMs is newer than reportStartTimeMs + tolerance (default: true). */
  enforceFreshMtime?: boolean;
  mtimeToleranceMs?: number;
  now?: () => string;
}

export type PackEvidenceBundleResult =
  | { ok: true; bundle: PevEvidenceBundle }
  | {
      ok: false;
      code:
        | "INVALID_INPUT"
        | "MID_RUN_FILE_MODIFIED"
        | "STALE_REPORT_TIMESTAMP"
        | "MALFORMED_VITEST_JSON";
      error: string;
      flaggedFiles?: string[];
    };

/**
 * Deterministic, strictly read-only evidence bundler (`@pev/core`).
 * Atomically binds `worktreeRoot`, live `fileHashes`, `fileMtimesMs`, `startedAt`,
 * `reportedAt`, `reportStartTimeMs`, and `vitestJson` (or structured/contract payload)
 * into a digest-protected `PevEvidenceBundle`.
 *
 * Performs ZERO disk writes and ZERO shell execution.
 */
export async function packEvidenceBundle(
  options: PackEvidenceBundleOptions
): Promise<PackEvidenceBundleResult> {
  const reportedAt = options.reportedAt ?? (options.now ?? (() => new Date().toISOString()))();
  if (Number.isNaN(Date.parse(reportedAt))) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      error: `Invalid reportedAt ISO timestamp: "${reportedAt}".`,
    };
  }
  const reportedAtMs = Date.parse(reportedAt);
  const toleranceMs =
    options.mtimeToleranceMs !== undefined &&
    Number.isFinite(options.mtimeToleranceMs) &&
    options.mtimeToleranceMs >= 0
      ? options.mtimeToleranceMs
      : DEFAULT_MTIME_TOLERANCE_MS;

  // Normalize & deduplicate bound file list (automatically including contractFile if provided)
  const rawFileList = [...options.files];
  let normalizedContractFile: string | undefined;
  if (options.contractFile !== undefined) {
    try {
      normalizedContractFile = options.fs.normalizeProjectPath(options.contractFile);
    } catch {
      return {
        ok: false,
        code: "INVALID_INPUT",
        error: `contractFile "${options.contractFile}" escapes project root.`,
      };
    }
    if (isProtectedMetadataPath(normalizedContractFile)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        error: `contractFile "${options.contractFile}" targets protected internal metadata.`,
      };
    }
    rawFileList.push(normalizedContractFile);
  }

  const normalizedFilesSet = new Set<string>();
  for (const rawFile of rawFileList) {
    let normalized: string;
    try {
      normalized = options.fs.normalizeProjectPath(rawFile);
    } catch {
      return {
        ok: false,
        code: "INVALID_INPUT",
        error: `File "${rawFile}" escapes project root.`,
      };
    }
    if (isProtectedMetadataPath(normalized)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        error: `File "${rawFile}" targets protected internal metadata.`,
      };
    }
    normalizedFilesSet.add(normalized);
  }

  const sortedFiles = Array.from(normalizedFilesSet).sort((a, b) =>
    a.localeCompare(b)
  );
  if (sortedFiles.length === 0) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      error: "At least one project file must be provided to bind into an evidence bundle.",
    };
  }

  // Parse & validate vitestJson if supplied
  let parsedVitestObject: unknown;
  let vitestStartTimeMs: number | undefined;
  if (options.vitestJson !== undefined) {
    if (typeof options.vitestJson === "string") {
      try {
        parsedVitestObject = JSON.parse(options.vitestJson);
      } catch {
        return {
          ok: false,
          code: "MALFORMED_VITEST_JSON",
          error: "Vitest report is not valid JSON.",
        };
      }
    } else {
      parsedVitestObject = options.vitestJson;
    }

    const parsedVitest = parseVitestJsonReport(parsedVitestObject, {
      projectRoot: options.projectRoot,
    });
    if (!parsedVitest.ok) {
      return {
        ok: false,
        code: "MALFORMED_VITEST_JSON",
        error: parsedVitest.error,
      };
    }
    vitestStartTimeMs = parsedVitest.reportStartTimeMs;
  }

  // Resolve source kind
  const source: ExternalEvidenceSourceKind =
    options.source ??
    (options.vitestJson !== undefined
      ? "vitest_json"
      : normalizedContractFile !== undefined || options.contractCheck !== undefined
        ? "openapi_diff"
        : "structured_report");

  // Compute live fileHashes & fileMtimesMs
  const fileHashes: Record<string, string> = {};
  const fileMtimesMs: Record<string, number> = {};
  for (const relFile of sortedFiles) {
    let content: string;
    try {
      content = await options.fs.readFile(relFile);
    } catch (err) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        error: `Unable to read file "${relFile}" for evidence bundle: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    fileHashes[relFile] = sha256(content);

    const mtimeMs = options.fs.getFileMtimeMs
      ? await options.fs.getFileMtimeMs(relFile)
      : null;
    fileMtimesMs[relFile] = mtimeMs ?? reportedAtMs;
  }

  // Detect mid-run source file modification when pre-run hashes were captured
  if (options.preRunFileHashes !== undefined) {
    const modifiedFiles: string[] = [];
    for (const relFile of sortedFiles) {
      const preHash = options.preRunFileHashes[relFile];
      if (preHash !== undefined && preHash.toLowerCase() !== fileHashes[relFile]) {
        modifiedFiles.push(relFile);
      }
    }
    if (modifiedFiles.length > 0) {
      return {
        ok: false,
        code: "MID_RUN_FILE_MODIFIED",
        flaggedFiles: modifiedFiles,
        error: `Source file(s) changed during external test execution: ${modifiedFiles.join(", ")}. Re-run tests cleanly and re-pack.`,
      };
    }
  }

  // Determine canonical startedAt and reportStartTimeMs
  let startedAt: string;
  let reportStartTimeMs: number | undefined;
  if (options.startedAt !== undefined) {
    const parsedStarted = Date.parse(options.startedAt);
    if (Number.isNaN(parsedStarted)) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        error: `Invalid startedAt ISO timestamp: "${options.startedAt}".`,
      };
    }
    if (
      vitestStartTimeMs !== undefined &&
      parsedStarted > vitestStartTimeMs + toleranceMs
    ) {
      return {
        ok: false,
        code: "STALE_REPORT_TIMESTAMP",
        error: `Provided startedAt (${options.startedAt}) is later than Vitest report startTime (${new Date(vitestStartTimeMs).toISOString()}).`,
      };
    }
    startedAt = options.startedAt;
    reportStartTimeMs = vitestStartTimeMs ?? parsedStarted;
  } else if (vitestStartTimeMs !== undefined) {
    startedAt = new Date(vitestStartTimeMs).toISOString();
    reportStartTimeMs = vitestStartTimeMs;
  } else {
    startedAt = reportedAt;
    reportStartTimeMs = reportedAtMs;
  }

  const startedAtMs = Date.parse(startedAt);
  if (
    startedAtMs > reportedAtMs + toleranceMs ||
    (reportStartTimeMs !== undefined &&
      reportStartTimeMs > reportedAtMs + toleranceMs)
  ) {
    return {
      ok: false,
      code: "STALE_REPORT_TIMESTAMP",
      error: `Report start time (${startedAt}) is later than reportedAt (${reportedAt}).`,
    };
  }

  // Pack-time mtime freshness check (prevents packing stale vitestJson after editing source)
  if (options.enforceFreshMtime !== false) {
    const effectiveStartMs =
      reportStartTimeMs !== undefined
        ? Math.min(reportStartTimeMs, startedAtMs)
        : startedAtMs;
    const staleFiles: string[] = [];
    for (const relFile of sortedFiles) {
      const mtimeMs = fileMtimesMs[relFile]!;
      if (mtimeMs > effectiveStartMs + toleranceMs) {
        staleFiles.push(relFile);
      }
    }
    if (staleFiles.length > 0) {
      return {
        ok: false,
        code: "STALE_REPORT_TIMESTAMP",
        flaggedFiles: staleFiles,
        error: `Refusing to pack stale evidence: file(s) modified AFTER report startTime (${new Date(effectiveStartMs).toISOString()}): ${staleFiles.join(", ")}. Re-run tests first.`,
      };
    }
  }

  const unsignedBundle: Omit<PevEvidenceBundle, "bundleDigest"> = {
    format: PEV_EVIDENCE_BUNDLE_FORMAT,
    version: 1,
    source,
    worktreeRoot: options.projectRoot,
    startedAt,
    reportedAt,
    ...(reportStartTimeMs !== undefined ? { reportStartTimeMs } : {}),
    fileHashes,
    fileMtimesMs,
    ...(parsedVitestObject !== undefined ? { vitestJson: parsedVitestObject } : {}),
    ...(options.tests !== undefined ? { tests: options.tests } : {}),
    ...(normalizedContractFile !== undefined
      ? { contractFile: normalizedContractFile }
      : {}),
    ...(options.contractCheck !== undefined
      ? { contractCheck: options.contractCheck }
      : {}),
  };

  const bundleDigest = computeEvidenceBundleDigest(unsignedBundle);
  return {
    ok: true,
    bundle: {
      ...unsignedBundle,
      bundleDigest,
    },
  };
}

export type ParseEvidenceBundleResult =
  | { ok: true; bundle: PevEvidenceBundle }
  | { ok: false; error: string };

/**
 * Strictly validates and integrity-checks a serialized `PevEvidenceBundle`
 * (format, version, provenance timestamps, fileHashes/fileMtimesMs parity, and canonical bundleDigest).
 */
export function parseEvidenceBundle(raw: string | unknown): ParseEvidenceBundleResult {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: "Evidence bundle is not valid JSON." };
    }
  }

  if (!isJsonObject(parsed)) {
    return { ok: false, error: "Evidence bundle must be a JSON object." };
  }

  if (parsed.format !== PEV_EVIDENCE_BUNDLE_FORMAT || parsed.version !== 1) {
    return {
      ok: false,
      error: `Unsupported evidence bundle format/version (expected format="${PEV_EVIDENCE_BUNDLE_FORMAT}", version=1).`,
    };
  }

  if (
    parsed.source !== "vitest_json" &&
    parsed.source !== "openapi_diff" &&
    parsed.source !== "structured_report"
  ) {
    return {
      ok: false,
      error: `Invalid evidence bundle source "${String(parsed.source)}".`,
    };
  }

  if (
    typeof parsed.worktreeRoot !== "string" ||
    parsed.worktreeRoot.trim().length === 0
  ) {
    return {
      ok: false,
      error: "Evidence bundle is missing a non-empty worktreeRoot.",
    };
  }

  if (
    typeof parsed.startedAt !== "string" ||
    Number.isNaN(Date.parse(parsed.startedAt)) ||
    typeof parsed.reportedAt !== "string" ||
    Number.isNaN(Date.parse(parsed.reportedAt))
  ) {
    return {
      ok: false,
      error: "Evidence bundle must contain valid ISO timestamps for startedAt and reportedAt.",
    };
  }

  if (
    parsed.reportStartTimeMs !== undefined &&
    (typeof parsed.reportStartTimeMs !== "number" ||
      !Number.isFinite(parsed.reportStartTimeMs) ||
      parsed.reportStartTimeMs <= 0)
  ) {
    return {
      ok: false,
      error: "Evidence bundle reportStartTimeMs must be a positive finite number.",
    };
  }

  if (!isJsonObject(parsed.fileHashes)) {
    return {
      ok: false,
      error: "Evidence bundle must contain a fileHashes object.",
    };
  }
  const hashEntries = Object.entries(parsed.fileHashes);
  if (hashEntries.length === 0) {
    return {
      ok: false,
      error: "Evidence bundle fileHashes must not be empty.",
    };
  }
  const fileHashes: Record<string, string> = {};
  for (const [k, v] of hashEntries) {
    if (typeof v !== "string" || !SHA256_HEX_PATTERN.test(v)) {
      return {
        ok: false,
        error: `Evidence bundle has invalid SHA-256 hash for "${k}".`,
      };
    }
    fileHashes[k] = v.toLowerCase();
  }

  if (!isJsonObject(parsed.fileMtimesMs)) {
    return {
      ok: false,
      error: "Evidence bundle must contain a fileMtimesMs object.",
    };
  }
  const fileMtimesMs: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed.fileMtimesMs)) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      return {
        ok: false,
        error: `Evidence bundle has invalid mtimeMs for "${k}".`,
      };
    }
    fileMtimesMs[k] = v;
  }
  for (const hashedFile of Object.keys(fileHashes)) {
    if (!(hashedFile in fileMtimesMs)) {
      return {
        ok: false,
        error: `Evidence bundle is missing fileMtimesMs entry for "${hashedFile}".`,
      };
    }
  }

  if (
    parsed.contractFile !== undefined &&
    (typeof parsed.contractFile !== "string" ||
      parsed.contractFile.trim().length === 0)
  ) {
    return {
      ok: false,
      error: "Evidence bundle contractFile must be a non-empty string when present.",
    };
  }

  if (parsed.tests !== undefined && !Array.isArray(parsed.tests)) {
    return {
      ok: false,
      error: "Evidence bundle tests must be an array when present.",
    };
  }

  if (parsed.contractCheck !== undefined && !isJsonObject(parsed.contractCheck)) {
    return {
      ok: false,
      error: "Evidence bundle contractCheck must be an object when present.",
    };
  }

  if (
    typeof parsed.bundleDigest !== "string" ||
    !SHA256_HEX_PATTERN.test(parsed.bundleDigest)
  ) {
    return {
      ok: false,
      error: "Evidence bundle is missing a valid SHA-256 bundleDigest.",
    };
  }

  const unsignedBundle: Omit<PevEvidenceBundle, "bundleDigest"> = {
    format: PEV_EVIDENCE_BUNDLE_FORMAT,
    version: 1,
    source: parsed.source,
    worktreeRoot: parsed.worktreeRoot,
    startedAt: parsed.startedAt,
    reportedAt: parsed.reportedAt,
    ...(parsed.reportStartTimeMs !== undefined
      ? { reportStartTimeMs: parsed.reportStartTimeMs }
      : {}),
    fileHashes,
    fileMtimesMs,
    ...(parsed.vitestJson !== undefined ? { vitestJson: parsed.vitestJson } : {}),
    ...(parsed.tests !== undefined
      ? { tests: parsed.tests as ExternalTestCaseResult[] }
      : {}),
    ...(parsed.contractFile !== undefined
      ? { contractFile: parsed.contractFile }
      : {}),
    ...(parsed.contractCheck !== undefined
      ? { contractCheck: parsed.contractCheck as unknown as ContractCheckResult }
      : {}),
  };

  const expectedDigest = computeEvidenceBundleDigest(unsignedBundle);
  if (parsed.bundleDigest.toLowerCase() !== expectedDigest) {
    return {
      ok: false,
      error:
        "Evidence bundle integrity check failed: bundleDigest does not match canonical bundle contents (file may have been tampered with or corrupted).",
    };
  }

  return {
    ok: true,
    bundle: {
      ...unsignedBundle,
      bundleDigest: expectedDigest,
    },
  };
}
