import type { EditOperationPayload } from "./plan.js";
import type { SourceAnchor, Utf16Range } from "./anchor.js";

/**
 * Injectable filesystem abstraction so @pev/core can be tested
 * deterministically without real disk I/O or a browser.
 */
export interface FileSystemPort {
  readonly projectRoot: string;
  /** Resolves and validates that a path stays strictly inside projectRoot. */
  normalizeProjectPath(filePath: string): string;
  exists(relativePath: string): Promise<boolean>;
  readFile(relativePath: string): Promise<string>;
  /** Writes content atomically (e.g. temp file + rename on POSIX/Windows). */
  writeFileAtomic(relativePath: string, content: string): Promise<void>;
  /**
   * Optional read-only modification time query (epoch milliseconds) used for
   * secondary anti-forgery verification against test report start timestamps.
   */
  getFileMtimeMs?(relativePath: string): Promise<number | null>;
}

export interface SyntaxValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Injectable post-edit parser validator ensuring patched files remain syntactically valid.
 */
export interface SyntaxValidatorPort {
  validate(relativePath: string, content: string): Promise<SyntaxValidationResult>;
}

export interface LocatedNodeCandidate {
  range: Utf16Range;
  fingerprint: string;
}

export interface ResolvedSubTarget {
  ok: true;
  targetRange: Utf16Range;
  expectedText: string;
  replacement: string;
  description: string;
}

export interface UnresolvedSubTarget {
  ok: false;
  code:
    | "DYNAMIC_EXPRESSION"
    | "UNSUPPORTED_OPERATION"
    | "RESPONSIVE_INTENT_REQUIRED"
    | "STALE_ANCHOR";
  message: string;
}

/**
 * Injectable language/framework AST port used by core for:
 * 1) unique relocation when fileHash changed;
 * 2) resolving exact sub-node replacement range (e.g. className literal, text node).
 */
export interface AstNodeLocatorPort {
  findCandidatesByFingerprint(
    relativePath: string,
    content: string,
    anchor: SourceAnchor
  ): Promise<LocatedNodeCandidate[]>;

  resolveEditSubTarget(
    relativePath: string,
    content: string,
    anchorRange: Utf16Range,
    payload: EditOperationPayload
  ): Promise<ResolvedSubTarget | UnresolvedSubTarget>;
}

/**
 * Daemon instance lock metadata persisted at .pev/daemon.json (0600).
 */
export interface DaemonRegistration {
  projectId: string;
  projectRoot: string;
  pid: number;
  startedAt: string;
  nonce: string;
  port: number;
  /** Separate capability token for external MCP clients (never shared with browser session). */
  mcpToken: string;
}

/**
 * Optional Agent integration boundary (lives outside @pev/core).
 */
export interface AgentCapabilities {
  backendId: string;
  supportsSpawn: boolean;
  supportsToolRestrictions: boolean;
  supportedVersionRange?: string;
}

export interface AgentRequest {
  requestId: string;
  prompt: string;
  anchorIds: string[];
  workDir: string;
}

export interface AgentRun {
  runId: string;
  done: Promise<{ exitCode: number; summary?: string }>;
}

export interface AgentBackend {
  capabilities(): AgentCapabilities;
  start(request: AgentRequest, signal: AbortSignal): AgentRun;
  cancel(runId: string): Promise<void>;
}
