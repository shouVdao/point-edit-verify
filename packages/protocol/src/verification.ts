/**
 * Explicit runtime evidence states (8-state v0.1 union) associated with a single changeId.
 * "checks_passed" means no new errors were observed by the configured checks,
 * NOT that the user's product requirement or visual intent is universally complete.
 */
export type VerificationStatus =
  | "no_browser_connected"
  | "multiple_tabs"
  | "waiting_for_runtime"
  | "hmr_timeout"
  | "applied_unverified"
  | "regression_detected"
  | "checks_passed"
  | "inconclusive";

export type RuntimeDiagnosticKind =
  | "compile_error"
  | "uncaught_exception"
  | "console_error"
  | "suspected_layout_anomaly";

export interface RuntimeEvent {
  kind: RuntimeDiagnosticKind;
  /** Stable normalized fingerprint used for baseline diffing. */
  fingerprint: string;
  message: string;
  stack?: string;
  sourceId?: string;
  /** Optional source file path reported by Vite/bundler (e.g. compile_error `id`/`loc.file`). */
  sourceFile?: string;
  elementSelector?: string;
  timestamp: string;
}

/**
 * Monotonic per-session causal ordering tuple for runtime observations (v0.3 S1).
 * Compared lexicographically: (documentGeneration, updateRound, eventSeq).
 */
export interface ObservationSequence {
  /** Monotonic document generation (pageGeneration) on the bound tab. */
  documentGeneration: number;
  /** Monotonic update round within the document generation (after_update / compile_error / full_reload). */
  updateRound: number;
  /** Monotonic event sequence within an update round (0 for primary update, >=1 for async follow-ups). */
  eventSeq: number;
}

export interface ViewportSnapshot {
  width: number;
  height: number;
}

/**
 * Per-change baseline captured on a stable page before the edit takes effect.
 */
export interface RuntimeBaseline {
  changeId: string;
  tabId: string;
  documentId: string;
  pageGeneration: number;
  capturedAt: string;
  expectedFiles: string[];
  viewport: ViewportSnapshot;
  existingFingerprints: string[];
}

export interface RuntimeObservation {
  tabId: string;
  documentId: string;
  pageGeneration: number;
  observedAt: string;
  /** Whether the runtime update has been confirmed applied to this page. */
  updateApplied: boolean;
  /**
   * Optional file paths reported by the runtime/HMR update (e.g. from Vite `after_update`),
   * matched against `RuntimeBaseline.expectedFiles` so unrelated HMR updates cannot
   * falsely mark this change as applied or passing.
   */
  appliedFiles?: string[];
  /**
   * Optional cryptographic SHA-256 file hashes (64-char hex) proving the exact content
   * version observed by the browser/Vite for each file in `appliedFiles` (v0.3 S2).
   * Prevents delayed observations from an earlier edit round (v1) from being bound to
   * a newer live disk file (v2).
   */
  appliedFileHashes?: Record<string, string>;
  /** True when the page underwent a full reload instead of hot module update. */
  crossedFullReload: boolean;
  /** True when navigation or unrelated concurrent churn made evidence unreliable. */
  pageUnstable?: boolean;
  /** True when the wait window expired without confirmation. */
  timedOut?: boolean;
  /** Optional monotonic causal sequence tuple proving observation ordering (v0.3 S1). */
  sequence?: ObservationSequence;
  events: RuntimeEvent[];
}

export type DimensionCheckState =
  | "passed"
  | "failed"
  | "pending"
  | "not_run"
  | "unavailable"
  | "inconclusive";

export type VerificationOrigin = "pev_fast_path" | "external_agent";

export type VerificationDimensionKind =
  | "static_compile"
  | "frontend_runtime"
  | "external_tests"
  | "api_contract"
  | "invariants"
  | "write_audit";

/**
 * Explicit HMR / runtime file attribution classification separating verified
 * root-relative matches from unprovable or mismatched candidate events.
 */
export type FileAttributionStatus =
  | "matched"
  | "full_reload"
  | "full_reload_unattributed"
  | "unverified_missing_files"
  | "missing_version_binding"
  | "mismatched"
  | "no_expected_files"
  | "unprovable_absolute_path";

/**
 * Explicit classification of watched frontend file state anomalies that prevent
 * silently treating a missing, unreadable, uncovered, or version-unproven file as passing (v0.3 S2).
 */
export type FrontendFileStateIssueKind =
  | "deleted"
  | "unreadable"
  | "uncovered_baseline"
  | "missing_version_binding";

export interface FrontendFileStateIssue {
  file: string;
  kind: FrontendFileStateIssueKind;
  reason: string;
}

/**
 * Explicit reason why the browser Overlay permanently failed to deliver a runtime
 * observation to Daemon after exhausting retries, TTL, or queue capacity (v0.3 S5).
 */
export type ObservationDeliveryFailureKind =
  | "retries_exhausted"
  | "ttl_expired"
  | "queue_capacity_evicted";

export interface ObservationDeliveryFailure {
  verificationId?: string;
  kind: ObservationDeliveryFailureKind;
  sequence: ObservationSequence;
  attempts: number;
  reason: string;
  failedAt: string;
}

/**
 * Structured metadata for a business-level non-accepted observation response
 * (HTTP 200 `accepted: false`, e.g. `stale_sequence`, `duplicate_sequence`,
 * `version_mismatch`, or `legacy_cannot_override_sequenced`) (v0.3 P1-B).
 */
export interface ObservationRejectionRecord {
  reason: string;
  rejectedAt: string;
  sequence?: ObservationSequence;
}

/**
 * Explicit ownership classification for Vite compile errors (v0.3 S4):
 * - `attributed_regression`: compile error source matched this change's expectedFiles
 * - `unrelated_file`: compile error explicitly originated in an unrelated file
 * - `page_blocked_unattributable`: page build is blocked, but compile error file could not be proven
 */
export type CompileErrorAttributionStatus =
  | "attributed_regression"
  | "unrelated_file"
  | "page_blocked_unattributable";

/**
 * Overall multi-dimensional verdict across all evaluated checks.
 * A passing browser runtime NEVER masks a failed test, contract, invariant, or audit check.
 */
export type OverallVerificationVerdict =
  | "passed"
  | "failed"
  | "incomplete"
  | "inconclusive";

export type ExternalEvidenceSourceKind =
  | "vitest_json"
  | "openapi_diff"
  | "structured_report";

export type EvidenceAttributionStatus =
  | "verified_match"
  | "stale_file_hash"
  | "stale_report_timestamp"
  | "worktree_mismatch"
  | "missing_version_binding"
  | "malformed";

/**
 * Lifecycle state distinguishing evidence valid for the current workspace version
 * from historical evidence superseded by subsequent file drift or replacement.
 */
export type EvidenceLifecycleStatus = "active" | "superseded";

/**
 * Explicit reason why a workspace path was not captured in a session baseline snapshot.
 * Uncovered files are never silently treated as unmodified.
 */
export type BaselineSkipReason =
  | "budget_exceeded"
  | "file_too_large"
  | "binary_file"
  | "symlink_skipped"
  | "protected_path"
  | "ignored_directory"
  | "read_error"
  | "evicted";

export interface BaselineUncoveredEntry {
  path: string;
  reason: BaselineSkipReason;
  /** Optional file byte size when known (e.g. file_too_large or budget_exceeded). */
  sizeBytes?: number;
}

/**
 * Transparent coverage summary for a shared/incremental session workspace baseline snapshot (v0.3 M1.2-4).
 */
export interface WorkspaceBaselineCoverage {
  snapshotId: string;
  capturedFileCount: number;
  /** Logical (per-reference) captured content bytes; deduplicated physical bytes are `globalRetainedBytes`. */
  capturedBytes: number;
  /** Files reused from the shared content-addressed cache without re-reading disk content. */
  reusedFromCacheCount: number;
  /** Files freshly read asynchronously from disk during this capture. */
  readFromDiskCount: number;
  /** Actual readFile attempts from disk (includes files later rejected as budget_exceeded/binary/too_large/read_error). */
  diskReadAttempts?: number;
  /** Configured deduplicated CONTENT budget (bytes) for WorkspaceBaselineStore; metadata has its own budget. */
  globalMemoryBudgetBytes: number;
  /** Configured metadata budget (bytes); content and metadata budgets are enforced separately. */
  globalMetadataBudgetBytes?: number;
  /** Capture-time store-wide deduplicated content bytes (shared across snapshots, not per-session memory). */
  globalRetainedBytes: number;
  /** Estimated store-owned path/snapshot metadata bytes (content payload excluded). */
  metadataEstimatedBytes?: number;
  /** Capture-time `globalRetainedBytes + metadataEstimatedBytes` (accounting view; not a RSS measurement). */
  accountedMemoryBytes?: number;
  /** True iff no non-ignored workspace file was skipped due to budget, size, symlink, binary, or error. */
  complete: boolean;
  /** Deterministically sorted, bounded list of uncovered entries with explicit skip reasons. */
  uncoveredFiles: BaselineUncoveredEntry[];
  /** Exact total count of uncovered entries (may exceed uncoveredFiles.length when truncated). */
  totalUncoveredCount: number;
  /** Ignored directory names skipped by scan policy (e.g., node_modules, .git, dist, .pev). */
  ignoredDirectories: string[];
}

/**
 * Mandatory provenance binding external test/contract evidence to a specific
 * worktree, changeId/session, timestamp, and exact file SHA-256 hashes.
 */
export interface ExternalEvidenceProvenance {
  source: ExternalEvidenceSourceKind;
  /** Absolute or canonical worktree root where the check was produced. */
  worktreeRoot: string;
  /** Project-relative POSIX file path -> SHA-256 hex digest verified against live disk. */
  fileHashes: Record<string, string>;
  reportedAt: string;
  /** Optional ISO 8601 timestamp when the external check/test execution started. */
  startedAt?: string;
  /** Optional epoch ms start time extracted from the test report (e.g. Vitest JSON startTime). */
  reportStartTimeMs?: number;
  /** Optional project-relative POSIX file path -> mtimeMs snapshot captured when packing evidence. */
  fileMtimesMs?: Record<string, number>;
  sessionId?: string;
  reportPath?: string;
}

/**
 * Versioned atomic evidence bundle emitted by the deterministic read-only packer
 * (`pev report pack` / `packEvidenceBundle`) and consumed read-only by
 * `pev_ingest_check_report(evidenceBundleFile)`.
 */
export interface PevEvidenceBundle {
  format: "pev.evidence.bundle";
  version: 1;
  source: ExternalEvidenceSourceKind;
  worktreeRoot: string;
  startedAt: string;
  reportedAt: string;
  reportStartTimeMs?: number;
  fileHashes: Record<string, string>;
  fileMtimesMs: Record<string, number>;
  vitestJson?: unknown;
  tests?: ExternalTestCaseResult[];
  contractFile?: string;
  contractCheck?: ContractCheckResult;
  /** Deterministic SHA-256 digest over canonical bundle fields to detect tampering/corruption. */
  bundleDigest: string;
}

export interface ExternalTestCaseResult {
  testId: string;
  name: string;
  status: "passed" | "failed" | "skipped";
  file?: string;
  errorMessage?: string;
  /** Optional VerifiableInvariantRef IDs directly covered by this test case. */
  invariantIds?: string[];
}

/**
 * Suite-level or runner-level execution failure captured from an external test report
 * (e.g., module import crash, setup hook failure, or suite status="failed" with 0 assertions).
 */
export interface ExternalTestSuiteError {
  /** Project-relative suite file path when available, or "<runner>" for top-level runner errors. */
  suiteFile: string;
  status?: string;
  message: string;
}

/**
 * Structured report-level integrity & summary metadata extracted from an external test
 * runner report (e.g. Vitest `--reporter=json`) so suite-level failures, runner errors,
 * skipped tests, and counter/assertion contradictions can never masquerade as "passed".
 */
export interface ExternalTestReportMetadata {
  success?: boolean;
  numTotalTestSuites?: number;
  numPassedTestSuites?: number;
  numFailedTestSuites?: number;
  numTotalTests?: number;
  numPassedTests?: number;
  numFailedTests?: number;
  numPendingTests?: number;
  skippedCount: number;
  /** Suite-level failures (e.g. status="failed" with empty assertionResults) and runner errors. */
  suiteErrors: ExternalTestSuiteError[];
  /** Explicit contradictions detected between top-level counters and parsed assertionResults. */
  countContradictions: string[];
  /** True iff no contradictions were detected between reported counters and parsed assertions. */
  countsConsistent: boolean;
}

export interface ContractCheckResult {
  contractFile: string;
  status: "passed" | "failed" | "unavailable" | "inconclusive";
  breakingChanges?: string[];
  /**
   * Explicit schema areas or constructs touched by the diff that are outside the static
   * evaluator's guaranteed coverage (e.g., oneOf/anyOf/allOf, deep nesting, unsupported constraints).
   */
  uncheckedAreas?: string[];
  /** Indicates whether all changed schema constructs were fully evaluated or only partially covered. */
  coverageStatus?: "full" | "partial";
  summary: string;
}

export interface ExternalCheckReportInput {
  changeId: string;
  provenance: ExternalEvidenceProvenance;
  tests?: ExternalTestCaseResult[];
  /** Optional report-level metadata extracted from the test runner (v0.3 M1.1-3). */
  reportMetadata?: ExternalTestReportMetadata;
  contractCheck?: ContractCheckResult;
}

export interface IngestedExternalEvidence {
  changeId: string;
  ingestedAt: string;
  attributionStatus: EvidenceAttributionStatus;
  attributionReason: string;
  provenance: ExternalEvidenceProvenance;
  matchedFiles: string[];
  mismatchedFiles: string[];
  tests: ExternalTestCaseResult[];
  /** Optional report-level metadata preserved from parsed test runner output (v0.3 M1.1-3). */
  reportMetadata?: ExternalTestReportMetadata;
  contractCheck?: ContractCheckResult;
  /** Lifecycle status distinguishing active evidence from historical superseded records (v0.3 M1.2-3). */
  lifecycleStatus?: EvidenceLifecycleStatus;
  /** ISO timestamp when this evidence record was marked superseded. */
  supersededAt?: string;
  /** Human-readable reason explaining why this evidence was marked superseded. */
  supersededReason?: string;
  /**
   * Optional subset of dimensions superseded by partial file drift on a combined
   * test+contract record (when omitted and lifecycleStatus="superseded", all dimensions apply).
   */
  supersededDimensions?: VerificationDimensionKind[];
}

/**
 * Explicit verification plan establishing required dimensions and invariants up front,
 * decoupling what MUST be verified from whichever reports happen to be uploaded later.
 */
export interface VerificationPlan {
  changeId: string;
  watchedFiles: string[];
  /** Dimensions that MUST be `passed` for overallVerdict to become `passed`. */
  requiredDimensions: VerificationDimensionKind[];
  /** VerifiableInvariantRef IDs that MUST be satisfied by attributed passing evidence. */
  requiredInvariants: string[];
  /** Informative/auxiliary dimensions (e.g., write_audit or browser on backend-only changes). */
  optionalDimensions: VerificationDimensionKind[];
  /** Revision/snapshot identifier binding this plan to the active workspace state. */
  baselineVersion: string;
  createdAt: string;
}

/**
 * Per-dimension verification verdict so environment, lifecycle, compile, runtime,
 * test, invariant, and audit results are never conflated into a single flat status.
 */
export interface VerificationDimensionResult {
  dimension: VerificationDimensionKind;
  state: DimensionCheckState;
  /** File hashes, tabId, or revision proving this result belongs to the active change. */
  evidenceVersion?: string;
  summary: string;
}

/**
 * Multi-dimensional v0.2 verification summary preserving full backward compatibility
 * with the v0.1 8-state `VerificationStatus`.
 */
export interface MultiDimensionalVerificationSummary {
  changeId: string;
  origin: VerificationOrigin;
  legacyStatus: VerificationStatus;
  overallVerdict: OverallVerificationVerdict;
  blockingReasons: string[];
  dimensions: VerificationDimensionResult[];
  /** Optional VerificationPlan governing required dimensions, invariants, and baselineVersion (v0.3 M1.1). */
  plan?: VerificationPlan;
  /** Required dimensions that have not reached "passed" when verdict is not passed. */
  missingRequiredDimensions?: VerificationDimensionKind[];
  /** Required invariant IDs that have not been satisfied by attributed passing evidence. */
  missingRequiredInvariants?: string[];
  /** Project-relative files modified after prior evidence was captured (v0.3 M1.2-3). */
  driftedFiles?: string[];
  /** Explicit lifecycle state of the active verification verdict (v0.3 M1.2-3). */
  evidenceLifecycle?: "active" | "superseded" | "expired";
  /** Count of historical external evidence records marked superseded in this session (v0.3 M1.2-3). */
  supersededEvidenceCount?: number;
  /** Permanent browser observation delivery failure reported by Overlay (v0.3 S5). */
  deliveryFailure?: ObservationDeliveryFailure;
  /** Always true when visual checks or unautomated invariants still require human sign-off. */
  manualReviewRequired: boolean;
  evaluatedAt: string;
}

/**
 * Explicit handshake state for a real browser Overlay capturing `RuntimeBaseline`
 * (`viewport` + `existingFingerprints`) for an external verification session (v0.3 M1.2-6).
 */
export type ExternalBrowserBaselineStatus =
  | "pending_browser"
  | "ready"
  | "not_applicable";

/**
 * Compact, non-sensitive descriptor of an active external verification session
 * delivered to its bound browser Overlay over the existing same-origin Cookie+CSRF
 * heartbeat channel (never exposes MCP tokens or raw Skill contents).
 */
export interface PendingExternalVerificationSession {
  verificationId: string;
  watchedFiles: string[];
  tabId?: string;
  baselineStatus: ExternalBrowserBaselineStatus;
  createdAt: string;
  expiresAt: string;
}

/**
 * Read-only browser baseline handshake metadata surfaced on `VerificationEvidence`
 * so callers can confirm real browser viewport & pre-edit fingerprints were captured.
 */
export interface BrowserBaselineHandshakeInfo {
  status: ExternalBrowserBaselineStatus;
  ready: boolean;
  capturedAt?: string;
  viewport?: ViewportSnapshot;
  existingFingerprintCount?: number;
}

/**
 * Lightweight in-memory observation session opened before an external Coding Agent edits files.
 * Performs ZERO disk writes and ZERO shell execution.
 */
export interface ExternalVerificationSession {
  verificationId: string;
  origin: "external_agent";
  watchedFiles: string[];
  tabId?: string;
  baselineCapturedAt: string;
  expiresAt: string;
  status: VerificationStatus;
  /** Count of workspace text files captured in the session-scoped file baseline snapshot. */
  sessionBaselineFileCount?: number;
  /** Transparent baseline coverage and uncovered-file metadata (v0.3 M1.2-4). */
  baselineCoverage?: WorkspaceBaselineCoverage;
  /** Optional VerificationPlan registered when this external verification session began (v0.3 M1.1). */
  plan?: VerificationPlan;
  /** Browser RuntimeBaseline handshake state (v0.3 M1.2-6). */
  browserBaselineStatus?: ExternalBrowserBaselineStatus;
  /** True once the bound browser Overlay reported real viewport & existingFingerprints (v0.3 M1.2-6). */
  browserBaselineReady?: boolean;
}

export interface VerificationEvidence {
  changeId: string;
  status: VerificationStatus;
  tabId?: string;
  documentId?: string;
  crossedFullReload: boolean;
  /** Objective new runtime/compile errors relative to baseline. */
  newErrors: RuntimeEvent[];
  /** Suspected new layout anomalies (e.g. overflow) separated from hard errors. */
  suspectedLayoutAnomalies: RuntimeEvent[];
  availableTabs?: string[];
  summary: string;
  observedAt: string;
  /** Explicit proof status of HMR appliedFiles <-> baseline expectedFiles attribution. */
  fileAttribution?: FileAttributionStatus;
  /** Explicit compile error ownership status separating attributed regressions from unrelated/blocking errors (v0.3 S4). */
  compileErrorAttribution?: CompileErrorAttributionStatus;
  /** Optional v0.2 multi-dimensional summary (non-breaking addition). */
  summaryDimensions?: MultiDimensionalVerificationSummary;
  /** Optional v0.3 M1.2-6 browser baseline handshake state & real viewport metadata. */
  browserBaseline?: BrowserBaselineHandshakeInfo;
  /** Explicit watched frontend file state anomalies preventing false passing verdicts (v0.3 S2). */
  frontendFileStateIssues?: FrontendFileStateIssue[];
  /** Permanent browser observation delivery failure reported by Overlay when unrecovered (v0.3 S5). */
  deliveryFailure?: ObservationDeliveryFailure;
  /** Latest business-rejected observation record (HTTP 200 `accepted: false`), cleared upon a newer accepted observation (v0.3 P1-B). */
  lastObservationRejection?: ObservationRejectionRecord;
}
