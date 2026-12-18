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
  PEV_DAEMON_MCP_TOOLS,
  handleMcpJsonRpcPayload,
  type DaemonMcpToolDefinition,
  type JsonRpcError,
  type JsonRpcId,
  type JsonRpcResponse,
  type McpAuditRequest,
  type McpDaemonContext,
  type McpHandleResult,
} from "./mcp-handler.js";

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
  ViteProcessSupervisor,
  parseViteListeningPort,
  resolveViteBinPath,
  type ViteProcessSupervisorOptions,
  type ViteSupervisorStatus,
} from "./vite-supervisor.js";

export {
  parseCliArgs,
  runCli,
  type ParsedCliCommand,
} from "./cli.js";
