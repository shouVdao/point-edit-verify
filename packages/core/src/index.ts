export {
  sha256,
  utf8ByteOffsetToUtf16Index,
  escapeJsxText,
} from "./utils/hash.js";
export {
  PathEscapeError,
  normalizeAndContainPath,
} from "./utils/path-guard.js";
export {
  verifyOrRelocateAnchor,
  type AnchorVerificationResult,
} from "./locator/anchor-guard.js";
export {
  evaluateEditCapability,
  type EvaluateCapabilityInput,
} from "./planner/capability.js";
export {
  createEditPlan,
  type EditPlannerDeps,
} from "./planner/edit-planner.js";
export {
  InMemoryJournalStore,
  FileJournalStore,
  type JournalStore,
} from "./journal/undo-journal.js";
export {
  L2WorkspaceSnapshotManager,
  type L2SnapshotDiff,
  type L2RestoreResult,
} from "./journal/workspace-snapshot.js";
export {
  auditWorkspaceChanges,
  type AuditWorkspaceChangesInput,
} from "./journal/write-audit.js";
export {
  GitWorktreeIsolator,
  type CreateWorktreeOptions,
  type CreatedWorktree,
} from "./journal/worktree-isolation.js";
export {
  EditTransactionEngine,
  type TransactionEngineDeps,
} from "./patcher/transaction-engine.js";
export { OxcSyntaxValidator } from "./patcher/oxc-syntax-validator.js";
export { StaticImportGraph } from "./planner/import-graph.js";
export {
  ChangeVerifier,
  buildMultiDimensionalSummary,
  createVerificationPlan,
  evaluateHmrFileAttribution,
  type BuildMultiDimensionalSummaryOptions,
  type CreateVerificationPlanInput,
  type EvaluateVerificationInput,
  type HmrFileAttributionResult,
  type SessionInvalidationState,
  type SupersedeExternalEvidenceOptions,
} from "./verifier/baseline-verifier.js";
export {
  DEFAULT_MTIME_TOLERANCE_MS,
  PEV_EVIDENCE_BUNDLE_FORMAT,
  computeEvidenceBundleDigest,
  evaluateExternalEvidenceDimensions,
  evaluateOpenApiContractDiff,
  ingestExternalCheckReport,
  matchTestToInvariant,
  normalizeWorktreeRoot,
  packEvidenceBundle,
  parseEvidenceBundle,
  parseVitestJsonReport,
  type IngestExternalCheckReportDeps,
  type PackEvidenceBundleOptions,
  type PackEvidenceBundleResult,
  type ParseEvidenceBundleResult,
  type ParseVitestJsonOptions,
  type ParseVitestJsonResult,
} from "./verifier/external-evidence.js";
export { InMemoryFileSystemPort } from "./fs/memory-fs-port.js";
export { NodeFileSystemPort } from "./fs/node-fs-port.js";
export {
  PEV_LOC_ATTR,
  PEV_LOC_PREFIX,
  encodePevLoc,
  decodePevLoc,
  pevLocToAnchor,
  anchorToPevLoc,
} from "./loc.js";
