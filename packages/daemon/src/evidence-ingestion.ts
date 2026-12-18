import {
  NodeFileSystemPort,
  PathEscapeError,
  StaticImportGraph,
  evaluateOpenApiContractDiff,
  ingestExternalCheckReport,
  parseEvidenceBundle,
  parseVitestJsonReport,
} from "@pev/core";
import type {
  ContractCheckResult,
  ExternalEvidenceSourceKind,
  ExternalTestCaseResult,
  ExternalTestReportMetadata,
  IngestedExternalEvidence,
  VerifiableInvariantRef,
  VerificationEvidence,
  VerificationPlan,
} from "@pev/protocol";
import { resolveFeatureInvariants } from "./context-router.js";
import { isProtectedInternalPath } from "./edit-coordinator.js";
import {
  ModeDisabledError,
  type McpIngestCheckReportRequest,
  type McpIngestCheckReportResult,
} from "./mcp-handler.js";
import { readContainedEvidenceFile } from "./report-packer.js";
import type { WorkspaceBaselineSnapshotRef } from "./workspace-baseline-store.js";

/**
 * Matches the normative `createVerificationPlan` required-invariant selector:
 * critical invariants and non-manual automated invariants are required; manual
 * warning-only invariants remain covered by `manualReviewRequired: true`.
 */
export function isRequiredInvariantRef(inv: VerifiableInvariantRef): boolean {
  return (
    inv.severity === "critical" ||
    (inv.verification !== undefined && inv.verification.type !== "manual")
  );
}

export interface EvidenceIngestionDeps {
  projectRoot: string;
  skillDir: string;
  contractAndTestEvidenceEnabled: boolean;
  fs: NodeFileSystemPort;
  importGraph: StaticImportGraph;
  getVerificationPlan: (changeId: string) => VerificationPlan | undefined;
  registerInvariants: (
    changeId: string,
    invariants: readonly VerifiableInvariantRef[]
  ) => void;
  recordExternalEvidence: (evidence: IngestedExternalEvidence) => void;
  watchedFiles: readonly string[];
  activeBaselineRef?: WorkspaceBaselineSnapshotRef | null;
  activeFileBaseline?: ReadonlyMap<string, string>;
  now: () => string;
  getVerificationEvidence: (changeId: string) => VerificationEvidence;
}

/**
 * Read-only external test & OpenAPI contract evidence ingestor (`pev_ingest_check_report`).
 * Strictly gated behind `modes.contractAndTestEvidence: true`.
 * Supports atomic `evidenceBundleFile` (recommended), raw `reportFile`, and legacy inline payloads.
 * Performs ZERO disk writes and ZERO shell execution.
 */
export async function ingestCheckReportForDaemon(
  input: McpIngestCheckReportRequest,
  deps: EvidenceIngestionDeps
): Promise<McpIngestCheckReportResult> {
  if (!deps.contractAndTestEvidenceEnabled) {
    throw new ModeDisabledError(
      "contractAndTestEvidence",
      'Read-only test/contract evidence ingestion is disabled by default. Enable modes.contractAndTestEvidence=true (or pass "--enable-mode contract_and_test_evidence"). See docs/optional-modes-guide.md.'
    );
  }

  const { watchedFiles, activeBaselineRef, activeFileBaseline } = deps;

  const recordMalformed = async (
    reason: string,
    sourceHint: ExternalEvidenceSourceKind = "structured_report",
    worktreeHint = "",
    reportPath?: string
  ): Promise<McpIngestCheckReportResult> => {
    const malformed = await ingestExternalCheckReport(
      {
        changeId: input.changeId,
        provenance: {
          source: sourceHint,
          worktreeRoot: worktreeHint,
          fileHashes: {},
          reportedAt: "invalid",
          ...(reportPath !== undefined ? { reportPath } : {}),
        },
      },
      { projectRoot: deps.projectRoot, fs: deps.fs, now: deps.now }
    );
    const malformedWithReason = {
      ...malformed,
      attributionReason: reason,
      provenance: {
        ...malformed.provenance,
        ...(reportPath !== undefined ? { reportPath } : {}),
      },
    };
    deps.recordExternalEvidence(malformedWithReason);
    return {
      ingested: malformedWithReason,
      verification: deps.getVerificationEvidence(input.changeId),
    };
  };

  let effectiveSource: ExternalEvidenceSourceKind;
  let effectiveWorktreeRoot: string;
  let effectiveFileHashes: Record<string, string>;
  let effectiveReportedAt: string;
  let effectiveStartedAt: string | undefined;
  let effectiveReportStartTimeMs: number | undefined;
  let effectiveFileMtimesMs: Record<string, number> | undefined;
  let effectiveReportPath: string | undefined;
  let effectiveVitestJson: string | unknown | undefined;
  let resolvedTests: ExternalTestCaseResult[] | undefined;
  let resolvedReportMetadata: ExternalTestReportMetadata | undefined;
  let resolvedContract: ContractCheckResult | undefined;
  let effectiveContractFile: string | undefined;

  if (input.evidenceBundleFile !== undefined) {
    const bundleFile = await readContainedEvidenceFile(
      deps.projectRoot,
      input.evidenceBundleFile,
      "evidenceBundleFile"
    );
    const parsedBundle = parseEvidenceBundle(bundleFile.content);
    if (!parsedBundle.ok) {
      return recordMalformed(
        parsedBundle.error,
        "structured_report",
        "",
        bundleFile.normalizedPath
      );
    }
    const bundle = parsedBundle.bundle;
    effectiveSource = bundle.source;
    effectiveWorktreeRoot = bundle.worktreeRoot;
    effectiveFileHashes = bundle.fileHashes;
    effectiveReportedAt = bundle.reportedAt;
    effectiveStartedAt = bundle.startedAt;
    effectiveReportStartTimeMs = bundle.reportStartTimeMs;
    effectiveFileMtimesMs = bundle.fileMtimesMs;
    effectiveReportPath = bundleFile.normalizedPath;
    effectiveVitestJson = bundle.vitestJson;
    resolvedTests = bundle.tests;
    resolvedContract = bundle.contractCheck;
    effectiveContractFile = input.contractFile ?? bundle.contractFile;
  } else {
    if (
      !input.source ||
      !input.worktreeRoot ||
      !input.fileHashes ||
      !input.reportedAt
    ) {
      return recordMalformed(
        "Missing required provenance fields (source, worktreeRoot, fileHashes, reportedAt) and no evidenceBundleFile provided."
      );
    }
    effectiveSource = input.source;
    effectiveWorktreeRoot = input.worktreeRoot;
    effectiveFileHashes = input.fileHashes;
    effectiveReportedAt = input.reportedAt;
    effectiveStartedAt = input.startedAt;
    effectiveReportStartTimeMs = input.reportStartTimeMs;
    resolvedTests = input.tests;
    resolvedContract = input.contractCheck;
    effectiveContractFile = input.contractFile;

    if (input.reportFile !== undefined) {
      const reportFileRes = await readContainedEvidenceFile(
        deps.projectRoot,
        input.reportFile,
        "reportFile"
      );
      effectiveVitestJson = reportFileRes.content;
      effectiveReportPath = reportFileRes.normalizedPath;
    } else {
      effectiveVitestJson = input.vitestJson;
    }
  }

  // Resolve any linked VerifiableInvariantRef[] from .agent/skill/feature-map.json for watched/hashed files
  const filesForInvariants = Array.from(
    new Set<string>([
      ...watchedFiles,
      ...Object.keys(effectiveFileHashes),
    ])
  );
  const linkedInvariants = resolveFeatureInvariants({
    projectRoot: deps.projectRoot,
    skillDir: deps.skillDir,
    files: filesForInvariants,
    importGraph: deps.importGraph,
    includeImportGraph: true,
    ignoreInvalidFiles: true,
  });
  const invariantsToRegister = deps.getVerificationPlan(input.changeId)
    ? linkedInvariants.filter(isRequiredInvariantRef)
    : linkedInvariants;
  if (invariantsToRegister.length > 0) {
    deps.registerInvariants(input.changeId, invariantsToRegister);
  }

  let runnerStartTimeMs: number | undefined;
  if (effectiveVitestJson !== undefined) {
    const parsedVitest = parseVitestJsonReport(effectiveVitestJson, {
      projectRoot: deps.projectRoot,
      invariants: linkedInvariants,
    });
    if (!parsedVitest.ok) {
      return recordMalformed(
        parsedVitest.error,
        effectiveSource,
        effectiveWorktreeRoot,
        effectiveReportPath
      );
    }
    resolvedTests = [...(resolvedTests ?? []), ...parsedVitest.tests];
    resolvedReportMetadata = parsedVitest.reportMetadata;
    runnerStartTimeMs = parsedVitest.reportStartTimeMs;
  }

  if (effectiveContractFile !== undefined && resolvedContract === undefined) {
    const normalizedContract = deps.fs.normalizeProjectPath(
      effectiveContractFile
    );
    if (isProtectedInternalPath(normalizedContract)) {
      throw new PathEscapeError(
        `Path "${normalizedContract}" targets protected internal metadata (.pev / .git) and is forbidden.`
      );
    }
    const beforeSpec = activeBaselineRef
      ? activeBaselineRef.getFile(normalizedContract)
      : activeFileBaseline?.get(normalizedContract);
    const uncoveredReason =
      beforeSpec === undefined
        ? activeBaselineRef?.getUncoveredReason(normalizedContract)
        : undefined;
    if (uncoveredReason !== undefined) {
      resolvedContract = {
        contractFile: normalizedContract,
        status: "inconclusive",
        uncheckedAreas: [
          `Baseline snapshot did not capture "${normalizedContract}" (${uncoveredReason}).`,
        ],
        coverageStatus: "partial",
        summary: `OpenAPI contract "${normalizedContract}" baseline was unavailable (${uncoveredReason}); uncaptured baselines are never treated as unmodified.`,
      };
    } else {
      const afterSpec = (await deps.fs.exists(normalizedContract))
        ? await deps.fs.readFile(normalizedContract)
        : undefined;
      resolvedContract = evaluateOpenApiContractDiff(
        beforeSpec,
        afterSpec,
        normalizedContract
      );
    }
  }

  const ingested = await ingestExternalCheckReport(
    {
      changeId: input.changeId,
      provenance: {
        source: effectiveSource,
        worktreeRoot: effectiveWorktreeRoot,
        fileHashes: effectiveFileHashes,
        reportedAt: effectiveReportedAt,
        ...(effectiveStartedAt !== undefined
          ? { startedAt: effectiveStartedAt }
          : {}),
        ...(effectiveReportStartTimeMs !== undefined
          ? { reportStartTimeMs: effectiveReportStartTimeMs }
          : {}),
        ...(effectiveFileMtimesMs !== undefined
          ? { fileMtimesMs: effectiveFileMtimesMs }
          : {}),
        ...(effectiveReportPath !== undefined
          ? { reportPath: effectiveReportPath }
          : {}),
      },
      ...(resolvedTests !== undefined ? { tests: resolvedTests } : {}),
      ...(resolvedReportMetadata !== undefined
        ? { reportMetadata: resolvedReportMetadata }
        : {}),
      ...(resolvedContract !== undefined
        ? { contractCheck: resolvedContract }
        : {}),
    },
    {
      projectRoot: deps.projectRoot,
      fs: deps.fs,
      ...(watchedFiles.length > 0 ? { expectedWatchedFiles: watchedFiles } : {}),
      ...(runnerStartTimeMs !== undefined
        ? { reportStartTimeMs: runnerStartTimeMs }
        : {}),
      now: deps.now,
    }
  );

  deps.recordExternalEvidence(ingested);
  return {
    ingested,
    verification: deps.getVerificationEvidence(input.changeId),
  };
}
