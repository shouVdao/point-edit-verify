import type {
  EditCapability,
  RuntimeInstance,
  SourceAnchor,
} from "./anchor.js";
import type {
  PevModesConfig,
  SelectionFeatureContextSummary,
} from "./context.js";
import type { PendingExternalVerificationSession } from "./verification.js";

/**
 * Compact wire payload encoded into the `data-pev-loc="v1:<base64url-json>"` attribute
 * on instrumented native HTML elements during development (`apply: "serve"`).
 */
export interface PevLocPayload {
  /** Wire format version. */
  v: 1;
  /** Stable semantic sourceId matching SourceAnchor.sourceId. */
  id: string;
  /** Framework identifier ("react", "vue3", or custom adapter). */
  fw: "react" | "vue3" | (string & {});
  /** Normalized project-relative POSIX path (no leading slash, no '..'). */
  f: string;
  /** Full-file SHA-256 hex digest at instrumentation time. */
  h: string;
  /** UTF-16 code unit range [start, end) of the semantic node. */
  r: readonly [start: number, end: number];
  /** Structural node fingerprint for unique AST relocation. */
  fp: string;
}

/**
 * Snapshot of the currently selected element combining source anchor,
 * live DOM runtime instance, and pre-computed edit capability.
 */
export interface SelectionSnapshot {
  anchor: SourceAnchor;
  instance: RuntimeInstance;
  capability: EditCapability;
  selectedAt: string;
  /**
   * Optional metadata-only `.agent/skill` matches for Overlay display.
   * Raw Skill markdown bodies are intentionally omitted on the browser channel.
   */
  featureContext?: SelectionFeatureContextSummary;
}

/**
 * Static import-graph impact summary for a source file.
 * Reported separately from live observed DOM instances.
 */
export interface StaticImpactReport {
  file: string;
  referrers: string[];
  count: number;
  scannedFiles: number;
}

/**
 * Normalized HMR bridge event kinds emitted by `/__pev/hmr-bridge.js`.
 */
export type HmrBridgeEventKind =
  | "before_update"
  | "after_update"
  | "compile_error"
  | "before_full_reload"
  | "ws_disconnect"
  | "ws_connect";

/**
 * Event payload forwarded from the Vite HMR bridge to the daemon verifier.
 */
export interface HmrBridgeEvent {
  kind: HmrBridgeEventKind;
  timestamp: string;
  files?: string[];
  /** Optional raw-file SHA-256 hex digests emitted by `@pev/vite` for this HMR update/reload (v0.3 S2). */
  fileHashes?: Record<string, string>;
  /**
   * Optional normalized file paths whose HMR version hash could not be bound
   * strictly (e.g. missing/unmatched update timestamp or evicted cache entry).
   * Overlay must not substitute DOM `[data-pev-loc]` hashes for these files.
   */
  unverifiedFiles?: string[];
  errorMessage?: string;
  errorStack?: string;
  id?: string;
}

/**
 * Live browser tab registration tracked by the daemon for multi-tab
 * disambiguation and per-changeId runtime verification.
 */
export interface TabRegistration {
  tabId: string;
  documentId: string;
  pageGeneration: number;
  url: string;
  lastSeenAt: string;
}

/**
 * Response returned by `POST /__pev/api/tabs/heartbeat`.
 * Carries active connected tabs and any non-sensitive pending external
 * verification sessions bound to the heartbeating tab (v0.3 M1.2-6).
 */
export interface TabHeartbeatResponse {
  ok: true;
  connectedTabIds: string[];
  pendingExternalSessions?: PendingExternalVerificationSession[];
}

/**
 * Daemon health response returned by the local loopback status endpoint.
 */
export interface DaemonHealthResponse {
  ok: true;
  projectId: string;
  projectRoot: string;
  pid: number;
  nonce: string;
  startedAt: string;
  vitePort?: number;
  connectedTabs: number;
  /** Transparent snapshot of active optional modes (all default to false in Core Mode). */
  enabledModes?: PevModesConfig;
}

/**
 * Protected session bootstrap response paired with an `HttpOnly; SameSite=Strict`
 * browser session cookie (token never placed in URL query strings or localStorage).
 */
export interface SessionBootstrapResponse {
  ok: true;
  csrfToken: string;
  projectId: string;
  viteOrigin: string;
}

/**
 * Explicit three-layer distinction for external agent permission claims:
 * - `write_audit`: post-hoc diff inspection (advisory, never claimed as prevention)
 * - `backend_constraint`: pre-execution CLI backend restrictions (only when verified)
 * - `workspace_isolation`: worktree / OS boundary isolation
 */
export type PermissionLayer =
  | "write_audit"
  | "backend_constraint"
  | "workspace_isolation";

export type WriteAuditFindingKind =
  | "out_of_scope_write"
  | "manifest_or_lockfile_modified"
  | "test_deleted"
  | "unsafe_type_escape"
  | "skill_sync_suggested";

export type MemorySyncTier = "invariant" | "advisory";

export interface WriteAuditFinding {
  kind: WriteAuditFindingKind;
  file: string;
  message: string;
  severity: "warning" | "high";
  line?: number;
  snippet?: string;
  /** Populated on `skill_sync_suggested` findings to separate high-signal invariant files from low-noise hints. */
  syncTier?: MemorySyncTier;
  /** Project-relative `.agent/skill/*.md` paths suggested for review. */
  suggestedSkills?: string[];
}

/**
 * Post-hoc audit report flagging risky or out-of-scope external agent changes.
 */
export interface WriteAuditReport {
  auditedAt: string;
  permissionLayer: "write_audit";
  disclaimer: string;
  passed: boolean;
  findings: WriteAuditFinding[];
  /**
   * Audited files whose baseline snapshot was not captured (e.g. budget_exceeded,
   * file_too_large, symlink_skipped, read_error, or LRU-evicted); never treated as unmodified.
   */
  uncoveredBaselineFiles?: string[];
}

/**
 * L2 workspace snapshot metadata for non-isolated external agent runs.
 * Restoring an L2 snapshot must explicitly warn that concurrent user edits
 * may be reverted.
 */
export interface L2SnapshotWarning {
  level: "L2";
  snapshotId: string;
  createdAt: string;
  files: Record<string, string>;
  restoreWarning: string;
}

/**
 * L3 isolated Git worktree execution result.
 * Guarantees the main workspace was not directly written by the agent while
 * still requiring explicit human review before merging.
 */
export interface L3WorktreeResult {
  level: "L3";
  worktreePath: string;
  branchName: string;
  baseCommit: string;
  isolatedFilesChanged: string[];
  mainWorkspaceUntouched: boolean;
  mergeRequiresReview: true;
}
