export {
  DAEMON_BIND_HOST,
  PEV_SESSION_COOKIE_NAME,
  PEV_SESSION_COOKIE_PATH,
  PEV_CSRF_HEADER,
  PEV_PROXY_SECRET_HEADER,
  BrowserSessionStore,
  buildAllowedOrigins,
  extractBearerToken,
  formatSessionCookieHeader,
  generateSecretToken,
  getSingleHeader,
  hasBearerAuthorization,
  isLoopbackAddress,
  isLoopbackHostHeader,
  isLoopbackRequest,
  normalizeOrigin,
  parseCookies,
  timingSafeEqualString,
  validateOriginHeader,
  type AllowedOriginsInput,
  type BrowserSession,
} from "./security.js";

export {
  DAEMON_LOCKFILE_NAME,
  PEV_DIR_NAME,
  DaemonLockfileError,
  acquireDaemonLockfile,
  computeProjectId,
  ensureGitInfoExclude,
  getDaemonLockfilePath,
  getPevDirPath,
  isProcessAlive,
  parseDaemonRegistration,
  readDaemonLockfile,
  releaseDaemonLockfile,
  type AcquireLockfileOptions,
  type DaemonLockfileErrorCode,
} from "./lockfile.js";

export {
  MCP_PROTOCOL_VERSION,
  ModeDisabledError,
  PEV_DAEMON_MCP_TOOLS,
  handleMcpJsonRpcPayload,
  type DaemonMcpToolDefinition,
  type JsonRpcError,
  type JsonRpcId,
  type JsonRpcResponse,
  type McpAuditRequest,
  type McpBeginExternalVerifyRequest,
  type McpDaemonContext,
  type McpFeatureContextRequest,
  type McpHandleResult,
  type McpIngestCheckReportRequest,
  type McpIngestCheckReportResult,
} from "./mcp-handler.js";

export {
  DEFAULT_FEATURE_MAP_FILENAME,
  DEFAULT_MAX_BYTES_PER_SKILL,
  DEFAULT_MAX_SKILLS,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_SKILL_DIR,
  FeatureMapValidationError,
  HARD_MAX_SKILLS,
  TRUTH_HIERARCHY_NOTICE,
  clearContextRouterCaches,
  clearFeatureSkillContentCache,
  clearValidatedFeatureMapCache,
  getFeatureSkillContentCacheSize,
  loadFeatureMap,
  loadFeatureMapSync,
  loadValidatedFeatureMap,
  matchFeatureMetadata,
  resolveFeatureContent,
  resolveFeatureContext,
  resolveFeatureInvariants,
  resolveFeatureInvariantsForFilesSync,
  resolveFeatureMetadata,
  resolveSelectionFeatureSummary,
  validateFeatureMapConfig,
  type FeatureSkillMetadata,
  type LoadedFeatureMap,
  type ResolveFeatureContentInput,
  type ResolveFeatureContextInput,
  type ResolveFeatureInvariantsInput,
  type ResolveFeatureMetadataInput,
  type ResolvedFeatureMetadata,
} from "./context-router.js";

export {
  createDaemonHttpServer,
  type ApplyEditResult,
  type ApplyRequestInput,
  type DaemonServerController,
  type PlanRequestInput,
  type SelectionRequestInput,
  type TabHeartbeatInput,
} from "./server.js";

export {
  ALLOWED_PROP_TYPE_NAMES,
  PevDaemon,
  computePlanDigest,
  isProtectedInternalPath,
  loadDefaultOverlayBootScript,
  sanitizePropsShape,
  type PevDaemonOptions,
} from "./daemon.js";

export {
  DEFAULT_EXTERNAL_VERIFY_TTL_MS,
  DEFAULT_MAX_EXPIRED_SESSION_TOMBSTONES,
  DEFAULT_MAX_EXTERNAL_VERIFY_SESSIONS,
  DEFAULT_MAX_FAST_PATH_SESSIONS,
  VerificationSessionConflictError,
  VerificationSessionStore,
  type CreateVerificationSessionInput,
  type EvaluateSessionVerificationInput,
  type ExpiredSessionTombstone,
  type InvalidateOnDriftInput,
  type SessionDriftRecord,
  type VerificationSessionConflictCode,
  type VerificationSessionRecord,
  type VerificationSessionStoreOptions,
  type VerificationSessionStoreStats,
} from "./verification-session-store.js";

export {
  BaselineCaptureAbortedError,
  BaselineMetadataBudgetError,
  DEFAULT_BASELINE_IO_CONCURRENCY,
  DEFAULT_BASELINE_MEMORY_BUDGET_BYTES,
  DEFAULT_BASELINE_METADATA_BUDGET_BYTES,
  MAX_REPORTED_UNCOVERED_FILES,
  WorkspaceBaselineStore,
  type CaptureBaselineSnapshotOptions,
  type WorkspaceBaselineSnapshotRef,
  type WorkspaceBaselineStoreOptions,
  type WorkspaceBaselineStoreStats,
} from "./workspace-baseline-store.js";

export { DaemonStoppedError } from "./external-verification-coordinator.js";

export {
  ViteProcessSupervisor,
  parseViteListeningPort,
  resolveViteBinPath,
  type ViteProcessSupervisorOptions,
  type ViteSupervisorStatus,
} from "./vite-supervisor.js";

export {
  DEFAULT_AUTO_DISCOVER_MAX_FILES,
  EvidenceFileReadError,
  MAX_EVIDENCE_FILE_BYTES,
  assertAllowedEvidencePath,
  packEvidenceBundleFromDisk,
  readContainedEvidenceFile,
  writeContainedEvidenceBundleFile,
  type PackEvidenceBundleFromDiskOptions,
  type PackEvidenceBundleFromDiskResult,
  type ReadContainedEvidenceFileResult,
} from "./report-packer.js";

export {
  parseCliArgs,
  runCli,
  type CliIoStreams,
  type ParsedCliCommand,
  type ParsedReportPackOptions,
} from "./cli.js";
