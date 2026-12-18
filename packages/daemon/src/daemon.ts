import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ReactAstLocator } from "@pev/adapter-react";
import {
  VueAstLocator,
  createVueSyntaxValidator,
} from "@pev/adapter-vue";
import {
  ChangeVerifier,
  EditTransactionEngine,
  FileJournalStore,
  NodeFileSystemPort,
  OxcSyntaxValidator,
  PathEscapeError,
  StaticImportGraph,
  createVerificationPlan,
  normalizeWorktreeRoot,
  sha256,
} from "@pev/core";
import type {
  DaemonHealthResponse,
  DaemonRegistration,
  ExternalVerificationSession,
  FeatureContextResult,
  PevModesConfig,
  PlanResult,
  RuntimeBaseline,
  RuntimeObservation,
  SelectionSnapshot,
  StaticImpactReport,
  SyntaxValidatorPort,
  TransactionJournalEntry,
  UndoResult,
  VerificationEvidence,
  WriteAuditReport,
} from "@pev/protocol";
import {
  IGNORED_SCAN_DIRS,
  MAX_BASELINE_FILE_BYTES,
  auditWorkspaceForDaemon,
  collectProjectFiles,
  readTextFileForBaseline,
} from "./audit-coordinator.js";
import {
  DEFAULT_SKILL_DIR,
  resolveFeatureContext,
  resolveFeatureInvariants,
} from "./context-router.js";
import {
  DEFAULT_MAX_ISSUED_PLANS,
  DEFAULT_PLAN_TTL_MS,
  EditCoordinator,
  computePlanDigest,
  isProtectedInternalPath,
} from "./edit-coordinator.js";
import {
  ingestCheckReportForDaemon,
  isRequiredInvariantRef,
} from "./evidence-ingestion.js";
import {
  acquireDaemonLockfile,
  computeProjectId,
  releaseDaemonLockfile,
} from "./lockfile.js";
import {
  ModeDisabledError,
  type McpAuditRequest,
  type McpBeginExternalVerifyRequest,
  type McpFeatureContextRequest,
  type McpIngestCheckReportRequest,
  type McpIngestCheckReportResult,
} from "./mcp-handler.js";
import {
  BrowserSessionStore,
  DAEMON_BIND_HOST,
  buildAllowedOrigins,
  generateSecretToken,
} from "./security.js";
import {
  createDaemonHttpServer,
  type ApplyEditResult,
  type ApplyRequestInput,
  type DaemonServerController,
  type PlanRequestInput,
  type SelectionRequestInput,
  type TabHeartbeatInput,
} from "./server.js";
import {
  ALLOWED_PROP_TYPE_NAMES,
  DEFAULT_TAB_TTL_MS,
  TabRegistry,
  sanitizePropsShape,
} from "./tab-registry.js";

export {
  ALLOWED_PROP_TYPE_NAMES,
  computePlanDigest,
  isProtectedInternalPath,
  sanitizePropsShape,
};

const IMPORT_GRAPH_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
  ".vue",
  ".json",
]);

const MAX_SESSION_BASELINE_TOTAL_BYTES = 32 * 1024 * 1024; // 32 MiB per session snapshot
const DEFAULT_HMR_TIMEOUT_MS = 5_000;
const DEFAULT_EXTERNAL_VERIFY_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_MAX_EXTERNAL_VERIFY_SESSIONS = 64;
const DEFAULT_MAX_EXPIRED_SESSION_TOMBSTONES = 512;

export interface PevDaemonOptions {
  projectRoot: string;
  /** Port on 127.0.0.1 to bind (default: 0 for OS ephemeral port). */
  port?: number;
  /** Associated Vite dev server port for allowed browser Origins. */
  vitePort?: number;
  /** Additional explicitly allowed browser Origin values. */
  allowedOrigins?: readonly string[];
  /** Isolated MCP Bearer token (generated automatically if omitted). */
  mcpToken?: string;
  /** Shared Vite proxy secret (`X-PEV-Proxy-Secret`, generated automatically if omitted). */
  proxySecret?: string;
  /**
   * Require `X-PEV-Proxy-Secret` on `/api/*` requests.
   * Defaults to `true` to protect browser channel routes behind the Vite proxy.
   */
  requireProxySecret?: boolean;
  /** Maximum age of a tab heartbeat before pruning (default: 30000ms). */
  tabTtlMs?: number;
  /** Timeout waiting for runtime confirmation after apply (default: 5000ms). */
  hmrTimeoutMs?: number;
  /** Maximum age of a server-issued EditPlan before expiry (default: 600000ms = 10 minutes). */
  planTtlMs?: number;
  /** Maximum number of active server-issued EditPlans retained in memory (default: 256). */
  maxIssuedPlans?: number;
  /** Optional loader for `/boot.js` (defaults to dynamically loading `@pev/overlay`'s `dist/boot.js`). */
  bootScriptLoader?: () => Promise<string>;
  /** Optional PID liveness check override for lockfile testing. */
  isProcessAliveImpl?: (pid: number) => boolean;
  /** Optional explicit allowlist of React static class helpers (e.g. ["clsx", "twMerge"]; default []). */
  allowedClassHelpers?: readonly string[];
  /** Optional relative repository directory for Feature Skills (default ".agent/skill"). */
  skillDir?: string;
  /** Maximum age of an in-memory external verification session (default 10 minutes). */
  externalVerifyTtlMs?: number;
  /**
   * Explicit opt-in mode configuration (all default to false in Core Mode).
   * See `docs/optional-modes-guide.md` for transparent pros, cons, and costs.
   */
  modes?: PevModesConfig;
  now?: () => string;
  nowMs?: () => number;
}

interface TrackedExternalVerifySession {
  session: ExternalVerificationSession;
  expiresAtMs: number;
  /** Session-scoped workspace text snapshot captured when `beginExternalVerification` ran. */
  fileBaseline: Map<string, string>;
  /**
   * Live SHA-256 hashes of observed watched frontend files captured at the moment
   * browser runtime confirmed `checks_passed`, used to invalidate stale green verdicts
   * if those files are modified again without a new observation.
   */
  observedFileHashes?: Record<string, string>;
}

function isFrontendUiRelativePath(normalizedPath: string): boolean {
  if (
    /(?:^|\/)(?:test|tests|__tests__|server|backend|api|contracts|scripts)\//i.test(
      normalizedPath
    ) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalizedPath)
  ) {
    return false;
  }
  return /\.(?:tsx|jsx|vue|css|scss|sass|less|html)$/i.test(normalizedPath);
}

function resolveObservedAppliedFileToRelative(
  rawPath: string,
  projectRoot: string
): string | null {
  const withoutQuery = (rawPath.split(/[?#]/, 1)[0] ?? rawPath)
    .replaceAll("\\", "/")
    .trim();
  if (withoutQuery.length === 0) {
    return null;
  }
  let absCandidate: string | null = null;
  if (withoutQuery.startsWith("/@fs/")) {
    let rest = withoutQuery.slice("/@fs/".length);
    if (/^\/[A-Za-z]:\//.test(rest)) {
      rest = rest.slice(1);
    } else if (!/^[A-Za-z]:\//.test(rest) && !rest.startsWith("/")) {
      rest = `/${rest}`;
    }
    absCandidate = rest.replace(/^([A-Za-z]):\//, (_m, d: string) => `${d.toLowerCase()}:/`);
  } else if (/^[A-Za-z]:\//.test(withoutQuery)) {
    absCandidate = withoutQuery.replace(
      /^([A-Za-z]):\//,
      (_m, d: string) => `${d.toLowerCase()}:/`
    );
  }
  if (absCandidate !== null) {
    const normalizedRoot = normalizeWorktreeRoot(projectRoot);
    if (absCandidate.startsWith(`${normalizedRoot}/`)) {
      return absCandidate.slice(normalizedRoot.length + 1);
    }
    return null;
  }
  const rel = withoutQuery.replace(/^\.\//, "").replace(/^\/+/, "");
  return rel.length > 0 ? rel : null;
}

/**
 * Strictly read-only, lexical + lstat(no-symlink) + realpath contained live SHA-256
 * reader used to detect post-evidence file drift without risking symlink escape.
 */
function readContainedFileHashSync(
  projectRoot: string,
  fs: NodeFileSystemPort,
  rawFile: string
): string | null {
  try {
    const normalized = fs.normalizeProjectPath(rawFile);
    if (isProtectedInternalPath(normalized)) {
      return null;
    }
    const absPath = path.resolve(projectRoot, normalized);
    const lstatInfo = lstatSync(absPath);
    if (lstatInfo.isSymbolicLink() || !lstatInfo.isFile()) {
      return null;
    }
    const realRoot = realpathSync(projectRoot);
    const realTarget = realpathSync(absPath);
    const rel = path.relative(realRoot, realTarget);
    if (
      rel === "" ||
      rel === "." ||
      rel === ".." ||
      rel.startsWith(`..${path.sep}`) ||
      rel.startsWith("../") ||
      path.isAbsolute(rel)
    ) {
      return null;
    }
    return sha256(readFileSync(realTarget, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Default runtime boot script loader that resolves `@pev/overlay`'s built
 * `dist/boot.js` dynamically without compile-time TypeScript symbol coupling.
 */
export async function loadDefaultOverlayBootScript(): Promise<string> {
  let resolvedUrl: string;
  try {
    resolvedUrl = import.meta.resolve("@pev/overlay");
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Unable to resolve "@pev/overlay" for /boot.js: ${reason}. Build @pev/overlay before requesting /boot.js.`
    );
  }

  const entryPath = fileURLToPath(resolvedUrl);
  const bootScriptPath = path.resolve(path.dirname(entryPath), "boot.js");

  try {
    return await readFile(bootScriptPath, "utf8");
  } catch (error: unknown) {
    const errCode = (error as NodeJS.ErrnoException | null)?.code;
    if (errCode === "ENOENT") {
      throw new Error(
        `Overlay boot script was not found at "${bootScriptPath}". Run "pnpm --filter @pev/overlay build" first.`
      );
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to read overlay boot script at "${bootScriptPath}": ${reason}`
    );
  }
}

function readTextFileForBaselineSync(absPath: string): string | null {
  try {
    const info = statSync(absPath);
    if (!info.isFile() || info.size > MAX_BASELINE_FILE_BYTES) {
      return null;
    }
    const content = readFileSync(absPath, "utf8");
    if (content.includes("\0")) {
      return null;
    }
    return content;
  } catch {
    return null;
  }
}

/**
 * Captures a strictly read-only, in-memory session file baseline snapshot synchronously
 * when `pev_begin_external_verify` opens a session, guaranteeing `watchedFiles` are captured
 * first and skipping symlinks, ignored directories, binary files, and oversized files.
 * (Retained here until M1.2-4 replaces it with the shared async `WorkspaceBaselineStore`.)
 */
function captureWorkspaceBaselineSync(
  projectRoot: string,
  fs: NodeFileSystemPort,
  priorityFiles: readonly string[]
): Map<string, string> {
  const snapshot = new Map<string, string>();
  let totalBytes = 0;

  const tryCapture = (normalized: string): void => {
    if (snapshot.has(normalized) || isProtectedInternalPath(normalized)) {
      return;
    }
    const absPath = path.resolve(projectRoot, normalized);
    const content = readTextFileForBaselineSync(absPath);
    if (content === null) {
      return;
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (totalBytes + bytes > MAX_SESSION_BASELINE_TOTAL_BYTES) {
      return;
    }
    snapshot.set(normalized, content);
    totalBytes += bytes;
  };

  for (const file of priorityFiles) {
    tryCapture(file);
  }

  function walk(currentAbsDir: string, relPrefix: string): void {
    if (totalBytes >= MAX_SESSION_BASELINE_TOTAL_BYTES) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(currentAbsDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (totalBytes >= MAX_SESSION_BASELINE_TOTAL_BYTES) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const relPath =
        relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = path.join(currentAbsDir, entry.name);

      if (entry.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(entry.name)) {
          continue;
        }
        walk(absPath, relPath);
      } else if (entry.isFile()) {
        try {
          const normalized = fs.normalizeProjectPath(relPath);
          tryCapture(normalized);
        } catch {
          // Skip paths outside root
        }
      }
    }
  }

  walk(projectRoot, "");
  return snapshot;
}

/**
 * Point. Edit. Verify. Project Supervisor Daemon.
 * Coordinates loopback HTTP security, channel isolation, multi-project lockfile,
 * delegated tab/edit/evidence/audit coordinators, static import graph, and
 * per-changeId runtime verification sessions.
 */
export class PevDaemon implements DaemonServerController {
  readonly projectRoot: string;
  readonly projectId: string;
  readonly nonce: string;
  readonly startedAt: string;
  readonly mcpToken: string;
  readonly proxySecret: string;
  readonly requireProxySecret: boolean;
  readonly sessions = new BrowserSessionStore();

  private readonly configuredPort: number;
  private readonly extraAllowedOrigins: readonly string[];
  private readonly hmrTimeoutMs: number;
  private readonly bootScriptLoader: () => Promise<string>;
  private readonly isProcessAliveImpl?: (pid: number) => boolean;
  private readonly now: () => string;
  private readonly nowMs: () => number;

  private readonly fs: NodeFileSystemPort;
  private readonly verifier: ChangeVerifier;
  private readonly importGraph: StaticImportGraph;
  private readonly skillDir: string;
  private readonly externalVerifyTtlMs: number;
  private readonly modes: Required<PevModesConfig>;

  private readonly tabRegistry: TabRegistry;
  private readonly editCoordinator: EditCoordinator;

  // Retained for M1.2-3 (VerificationSessionStore) & M1.2-4 (WorkspaceBaselineStore)
  private readonly externalVerifySessions = new Map<
    string,
    TrackedExternalVerifySession
  >();
  private readonly expiredExternalSessionIds = new Set<string>();
  private readonly observations = new Map<string, RuntimeObservation>();
  private readonly pendingHmrTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly workspaceBaseline = new Map<string, string>();

  private vitePortValue: number | undefined;
  private server: Server | null = null;
  private boundPort: number | undefined;
  private activeRegistration: DaemonRegistration | null = null;

  constructor(options: PevDaemonOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.projectId = computeProjectId(this.projectRoot);
    this.nonce = generateSecretToken(24);
    this.now = options.now ?? (() => new Date().toISOString());
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.startedAt = this.now();

    this.configuredPort = options.port ?? 0;
    this.vitePortValue = options.vitePort;
    this.extraAllowedOrigins = options.allowedOrigins
      ? [...options.allowedOrigins]
      : [];
    this.mcpToken = options.mcpToken ?? generateSecretToken(32);
    this.proxySecret = options.proxySecret ?? generateSecretToken(32);
    this.requireProxySecret = options.requireProxySecret ?? true;
    const tabTtlMs =
      options.tabTtlMs !== undefined && options.tabTtlMs > 0
        ? options.tabTtlMs
        : DEFAULT_TAB_TTL_MS;
    this.hmrTimeoutMs =
      options.hmrTimeoutMs !== undefined && options.hmrTimeoutMs > 0
        ? options.hmrTimeoutMs
        : DEFAULT_HMR_TIMEOUT_MS;
    const planTtlMs =
      options.planTtlMs !== undefined && options.planTtlMs > 0
        ? options.planTtlMs
        : DEFAULT_PLAN_TTL_MS;
    const maxIssuedPlans =
      options.maxIssuedPlans !== undefined &&
      Number.isInteger(options.maxIssuedPlans) &&
      options.maxIssuedPlans > 0
        ? options.maxIssuedPlans
        : DEFAULT_MAX_ISSUED_PLANS;
    this.bootScriptLoader =
      options.bootScriptLoader ?? loadDefaultOverlayBootScript;
    if (options.isProcessAliveImpl) {
      this.isProcessAliveImpl = options.isProcessAliveImpl;
    }

    this.fs = new NodeFileSystemPort(this.projectRoot);
    const journal = new FileJournalStore(
      path.join(this.projectRoot, ".pev", "journal")
    );
    const oxcValidator = new OxcSyntaxValidator();
    const vueValidator = createVueSyntaxValidator();
    const syntaxValidator: SyntaxValidatorPort = {
      validate(relativePath: string, content: string) {
        if (relativePath.toLowerCase().endsWith(".vue")) {
          return vueValidator.validate(relativePath, content);
        }
        return oxcValidator.validate(relativePath, content);
      },
    };
    const engine = new EditTransactionEngine({
      fs: this.fs,
      journal,
      syntaxValidator,
      now: this.now,
    });
    this.verifier = new ChangeVerifier();
    this.importGraph = new StaticImportGraph();
    const allowedClassHelpers = options.allowedClassHelpers
      ? [...options.allowedClassHelpers]
      : [];
    this.skillDir = options.skillDir ?? DEFAULT_SKILL_DIR;
    this.externalVerifyTtlMs =
      options.externalVerifyTtlMs !== undefined &&
      options.externalVerifyTtlMs > 0
        ? options.externalVerifyTtlMs
        : DEFAULT_EXTERNAL_VERIFY_TTL_MS;
    this.modes = {
      headlessContext: options.modes?.headlessContext === true,
      contractAndTestEvidence: options.modes?.contractAndTestEvidence === true,
      backendRuntimeObservability:
        options.modes?.backendRuntimeObservability === true,
    };
    if (this.modes.backendRuntimeObservability) {
      throw new Error(
        'MODE_NOT_IMPLEMENTED (backendRuntimeObservability): Backend runtime / OpenTelemetry observability is deferred to v0.3+ and is not yet implemented. See docs/optional-modes-guide.md.'
      );
    }

    this.tabRegistry = new TabRegistry({
      tabTtlMs,
      now: this.now,
      nowMs: this.nowMs,
    });
    this.editCoordinator = new EditCoordinator({
      projectRoot: this.projectRoot,
      skillDir: this.skillDir,
      fs: this.fs,
      journal,
      engine,
      importGraph: this.importGraph,
      reactLocator: new ReactAstLocator({ allowedClassHelpers }),
      vueLocator: new VueAstLocator(),
      allowedClassHelpers,
      tabRegistry: this.tabRegistry,
      planTtlMs,
      maxIssuedPlans,
      now: this.now,
      nowMs: this.nowMs,
      captureBaseline: (baseline) => {
        this.verifier.captureBaseline(baseline);
      },
      onEditApplied: (changeId) => {
        this.observations.delete(changeId);
        this.startHmrTimeout(changeId);
        return this.getVerificationEvidence(changeId);
      },
      onEditUndo: (changeId) => {
        this.cancelHmrTimeout(changeId);
      },
    });
  }

  get port(): number | undefined {
    return this.boundPort;
  }

  get vitePort(): number | undefined {
    return this.vitePortValue;
  }

  get registration(): DaemonRegistration | null {
    return this.activeRegistration ? { ...this.activeRegistration } : null;
  }

  setVitePort(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new RangeError(`Invalid vitePort: ${String(port)}`);
    }
    this.vitePortValue = port;
  }

  getAllowedOrigins(): Set<string> {
    return buildAllowedOrigins({
      ...(this.vitePortValue !== undefined
        ? { vitePort: this.vitePortValue }
        : {}),
      ...(this.boundPort !== undefined ? { daemonPort: this.boundPort } : {}),
      allowedOrigins: this.extraAllowedOrigins,
    });
  }

  resolveViteOrigin(requestOrigin: string): string {
    if (this.vitePortValue !== undefined) {
      const viteOrigins = buildAllowedOrigins({ vitePort: this.vitePortValue });
      if (viteOrigins.has(requestOrigin)) {
        return requestOrigin;
      }
      return `http://127.0.0.1:${this.vitePortValue}`;
    }
    return requestOrigin;
  }

  /**
   * Starts the loopback HTTP server, scans the workspace for static imports and
   * post-hoc audit baseline, and acquires `.pev/daemon.json`.
   */
  async start(): Promise<DaemonRegistration> {
    if (this.activeRegistration && this.server) {
      return { ...this.activeRegistration };
    }

    const server = createDaemonHttpServer(this);

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      // Security invariant: strictly bind 127.0.0.1, NEVER 0.0.0.0 or ::.
      server.listen(this.configuredPort, DAEMON_BIND_HOST);
    });

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address.port !== "number") {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error("Failed to determine bound port for Point. Edit. Verify. Daemon.");
    }

    this.server = server;
    this.boundPort = address.port;

    const registration: DaemonRegistration = {
      projectId: this.projectId,
      projectRoot: this.projectRoot,
      pid: process.pid,
      startedAt: this.startedAt,
      nonce: this.nonce,
      port: address.port,
      mcpToken: this.mcpToken,
    };

    try {
      await acquireDaemonLockfile(
        registration,
        this.isProcessAliveImpl
          ? { isProcessAliveImpl: this.isProcessAliveImpl }
          : {}
      );
      await this.scanWorkspace();
    } catch (error) {
      await releaseDaemonLockfile(this.projectRoot, this.nonce).catch(
        () => false
      );
      await this.closeServer();
      throw error;
    }

    this.activeRegistration = registration;
    return { ...registration };
  }

  /**
   * Stops the daemon cleanly, clears timers/sessions, and removes `.pev/daemon.json`
   * ONLY if the lockfile's `nonce` still matches this daemon instance.
   */
  async stop(): Promise<void> {
    for (const timer of this.pendingHmrTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingHmrTimers.clear();
    this.editCoordinator.clearIssuedPlans();
    this.expiredExternalSessionIds.clear();
    this.sessions.clear();

    await this.closeServer();
    await releaseDaemonLockfile(this.projectRoot, this.nonce);
    this.activeRegistration = null;
  }

  private async closeServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundPort = undefined;
    if (!server) {
      return;
    }

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
  }

  /**
   * Scans workspace files (ignoring node_modules, .git, dist, .pev) to populate
   * the Oxc StaticImportGraph and capture the initial baseline for post-hoc write auditing.
   */
  async scanWorkspace(): Promise<void> {
    const relFiles = await collectProjectFiles(this.projectRoot);
    const graphFiles: Record<string, string> = {};
    this.workspaceBaseline.clear();

    for (const relFile of relFiles) {
      const normalized = this.fs.normalizeProjectPath(relFile);
      const absPath = path.resolve(this.projectRoot, normalized);
      const content = await readTextFileForBaseline(absPath);
      if (content === null) {
        continue;
      }

      this.workspaceBaseline.set(normalized, content);

      const ext = path.posix.extname(normalized).toLowerCase();
      if (IMPORT_GRAPH_EXTENSIONS.has(ext)) {
        graphFiles[normalized] = content;
      }
    }

    this.importGraph.indexFiles(graphFiles);
  }

  getConnectedTabIds(): string[] {
    return this.tabRegistry.getConnectedTabIds();
  }

  getHealth(): DaemonHealthResponse {
    return {
      ok: true,
      projectId: this.projectId,
      projectRoot: this.projectRoot,
      pid: process.pid,
      nonce: this.nonce,
      startedAt: this.startedAt,
      ...(this.vitePortValue !== undefined
        ? { vitePort: this.vitePortValue }
        : {}),
      connectedTabs: this.getConnectedTabIds().length,
      enabledModes: { ...this.modes },
    };
  }

  async loadBootScript(): Promise<string> {
    return this.bootScriptLoader();
  }

  heartbeatTab(input: TabHeartbeatInput): {
    ok: true;
    connectedTabIds: string[];
  } {
    return this.tabRegistry.heartbeatTab(input);
  }

  removeTab(tabId: string): {
    ok: true;
    removed: boolean;
    connectedTabIds: string[];
  } {
    return this.tabRegistry.removeTab(tabId);
  }

  async recordSelection(input: SelectionRequestInput): Promise<{
    ok: true;
    selection: SelectionSnapshot;
    impact: StaticImpactReport;
  }> {
    return this.editCoordinator.recordSelection(input);
  }

  getSelection(): SelectionSnapshot | null {
    return this.editCoordinator.getSelection();
  }

  async planEdit(input: PlanRequestInput): Promise<PlanResult> {
    return this.editCoordinator.planEdit(input);
  }

  async applyEdit(input: ApplyRequestInput): Promise<ApplyEditResult> {
    return this.editCoordinator.applyEdit(input);
  }

  async undoEdit(changeId: string): Promise<UndoResult> {
    return this.editCoordinator.undoEdit(changeId);
  }

  async getJournalEntries(limit?: number): Promise<TransactionJournalEntry[]> {
    return this.editCoordinator.getJournalEntries(limit);
  }

  private cancelHmrTimeout(changeId: string): void {
    const existing = this.pendingHmrTimers.get(changeId);
    if (existing) {
      clearTimeout(existing);
      this.pendingHmrTimers.delete(changeId);
    }
  }

  private startHmrTimeout(changeId: string): void {
    this.cancelHmrTimeout(changeId);
    const timer = setTimeout(() => {
      this.pendingHmrTimers.delete(changeId);
      if (this.observations.has(changeId)) {
        return;
      }

      const baseline = this.verifier.getBaseline(changeId);
      const connectedTabIds = this.getConnectedTabIds();
      const singleTabId =
        connectedTabIds.length === 1 ? connectedTabIds[0] : undefined;
      const boundTabId = baseline?.tabId ?? singleTabId;
      const tracked = boundTabId ? this.tabRegistry.get(boundTabId) : undefined;

      const timeoutObservation: RuntimeObservation = {
        tabId: boundTabId ?? "unknown",
        documentId:
          baseline?.documentId ?? tracked?.registration.documentId ?? "unknown",
        pageGeneration:
          baseline?.pageGeneration ?? tracked?.registration.pageGeneration ?? 0,
        observedAt: this.now(),
        updateApplied: false,
        crossedFullReload: false,
        timedOut: true,
        events: [],
      };
      this.observations.set(changeId, timeoutObservation);
    }, this.hmrTimeoutMs);
    timer.unref?.();
    this.pendingHmrTimers.set(changeId, timer);
  }

  captureVerificationBaseline(baseline: RuntimeBaseline): VerificationEvidence {
    this.verifier.captureBaseline(baseline);
    return this.getVerificationEvidence(baseline.changeId);
  }

  observeVerification(
    changeId: string,
    observation: RuntimeObservation
  ): VerificationEvidence {
    this.observations.set(changeId, structuredClone(observation));
    const extRecord = this.externalVerifySessions.get(changeId);
    if (extRecord && observation.updateApplied) {
      delete extRecord.observedFileHashes;
    }
    const evidence = this.getVerificationEvidence(changeId);
    if (extRecord && evidence.status === "checks_passed") {
      const watchedSet = new Set(extRecord.session.watchedFiles);
      const observedTargets = new Set<string>();
      if (Array.isArray(observation.appliedFiles)) {
        for (const rawApplied of observation.appliedFiles) {
          const rel = resolveObservedAppliedFileToRelative(
            rawApplied,
            this.projectRoot
          );
          if (rel && watchedSet.has(rel)) {
            observedTargets.add(rel);
          }
        }
      }
      if (observedTargets.size === 0 && evidence.crossedFullReload) {
        for (const wf of extRecord.session.watchedFiles) {
          if (isFrontendUiRelativePath(wf)) {
            observedTargets.add(wf);
          }
        }
      }
      if (observedTargets.size > 0) {
        const snapshot: Record<string, string> = {};
        for (const relFile of observedTargets) {
          const hash = readContainedFileHashSync(
            this.projectRoot,
            this.fs,
            relFile
          );
          if (hash !== null) {
            snapshot[relFile] = hash;
          }
        }
        if (Object.keys(snapshot).length > 0) {
          extRecord.observedFileHashes = snapshot;
        }
      }
    }
    if (evidence.status !== "waiting_for_runtime") {
      this.cancelHmrTimeout(changeId);
    }
    return evidence;
  }

  private recordExpiredExternalSession(verificationId: string): void {
    this.expiredExternalSessionIds.delete(verificationId);
    this.expiredExternalSessionIds.add(verificationId);
    while (
      this.expiredExternalSessionIds.size >
      DEFAULT_MAX_EXPIRED_SESSION_TOMBSTONES
    ) {
      const oldest = this.expiredExternalSessionIds.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.expiredExternalSessionIds.delete(oldest);
    }
  }

  private pruneExpiredExternalVerifySessions(): void {
    const nowMs = this.nowMs();
    for (const [id, entry] of this.externalVerifySessions.entries()) {
      if (nowMs >= entry.expiresAtMs) {
        this.externalVerifySessions.delete(id);
        this.recordExpiredExternalSession(id);
      }
    }
    while (
      this.externalVerifySessions.size >= DEFAULT_MAX_EXTERNAL_VERIFY_SESSIONS
    ) {
      const oldestKey = this.externalVerifySessions.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.externalVerifySessions.delete(oldestKey);
      this.recordExpiredExternalSession(oldestKey);
    }
  }

  /**
   * Read-only `.agent/skill` Feature Context router exposed to MCP (`pev_get_feature_context`).
   * In default Core Mode (`modes.headlessContext: false`), requires an active browser selection
   * or connected browser tab; enable `modes.headlessContext: true` for headless backend queries.
   */
  async getFeatureContext(
    input: McpFeatureContextRequest = {}
  ): Promise<FeatureContextResult> {
    const selection = this.editCoordinator.getCurrentSelectionRef();
    const connectedIds = this.getConnectedTabIds();
    if (
      !this.modes.headlessContext &&
      selection === null &&
      connectedIds.length === 0
    ) {
      throw new ModeDisabledError(
        "headlessContext",
        'No browser tab or active selection is present. Enable modes.headlessContext=true (or pass "--enable-mode headless_context") to query .agent/skill headlessly. See docs/optional-modes-guide.md.'
      );
    }

    const effectiveFile = input.file ?? selection?.anchor.file;
    const effectiveComponents =
      input.components ??
      (selection ? selection.instance.ownerChain.map((f) => f.component) : undefined);

    let effectiveRoute = input.route;
    if (!effectiveRoute && selection) {
      effectiveRoute = this.tabRegistry.get(selection.instance.tabId)
        ?.registration.url;
    }
    if (!effectiveRoute && connectedIds.length === 1) {
      effectiveRoute = this.tabRegistry.get(connectedIds[0]!)?.registration.url;
    }

    return resolveFeatureContext({
      projectRoot: this.projectRoot,
      skillDir: this.skillDir,
      ...(effectiveFile !== undefined ? { file: effectiveFile } : {}),
      ...(effectiveComponents !== undefined
        ? { components: effectiveComponents }
        : {}),
      ...(effectiveRoute !== undefined ? { route: effectiveRoute } : {}),
      importGraph: this.importGraph,
      ...(input.includeContent !== undefined
        ? { includeContent: input.includeContent }
        : {}),
      ...(input.includeImportGraph !== undefined
        ? { includeImportGraph: input.includeImportGraph }
        : {}),
      ...(input.maxSkills !== undefined ? { maxSkills: input.maxSkills } : {}),
    });
  }

  async ingestCheckReport(
    input: McpIngestCheckReportRequest
  ): Promise<McpIngestCheckReportResult> {
    const extSession = this.externalVerifySessions.get(input.changeId);
    const baseline = this.verifier.getBaseline(input.changeId);
    const watchedFiles =
      extSession?.session.watchedFiles ?? baseline?.expectedFiles ?? [];
    const activeFileBaseline = extSession?.fileBaseline ?? this.workspaceBaseline;

    return ingestCheckReportForDaemon(input, {
      projectRoot: this.projectRoot,
      skillDir: this.skillDir,
      contractAndTestEvidenceEnabled: this.modes.contractAndTestEvidence,
      fs: this.fs,
      importGraph: this.importGraph,
      verifier: this.verifier,
      watchedFiles,
      activeFileBaseline,
      now: this.now,
      getVerificationEvidence: (changeId) =>
        this.getVerificationEvidence(changeId),
    });
  }

  /**
   * Opens a lightweight in-memory observation baseline session AND captures a
   * session-scoped workspace file baseline snapshot before an external Coding Agent
   * edits `watchedFiles`. Performs ZERO disk writes and ZERO shell commands.
   */
  beginExternalVerification(
    input: McpBeginExternalVerifyRequest
  ): ExternalVerificationSession {
    this.pruneExpiredExternalVerifySessions();

    const normalizedWatched: string[] = [];
    const seen = new Set<string>();
    for (const rawFile of input.watchedFiles) {
      const normalized = this.fs.normalizeProjectPath(rawFile);
      if (isProtectedInternalPath(normalized)) {
        throw new PathEscapeError(
          `Path "${normalized}" targets protected internal metadata (.pev / .git) and is forbidden.`
        );
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        normalizedWatched.push(normalized);
      }
    }

    const verificationId = `ext_${randomBytes(8).toString("hex")}`;
    const connectedTabIds = this.getConnectedTabIds();
    const resolvedTabId =
      input.tabId ?? (connectedTabIds.length === 1 ? connectedTabIds[0] : undefined);
    const trackedTab = resolvedTabId
      ? this.tabRegistry.get(resolvedTabId)
      : undefined;
    const nowIso = this.now();
    const expiresAtMs = this.nowMs() + this.externalVerifyTtlMs;
    const expiresAt = new Date(expiresAtMs).toISOString();

    // Capture session-scoped file baseline snapshot so api_contract diff and pev_audit_changes
    // stay strictly scoped to THIS session across multi-round edits on a single Daemon.
    const fileBaseline = captureWorkspaceBaselineSync(
      this.projectRoot,
      this.fs,
      normalizedWatched
    );

    // Up-front FeatureMap invariant resolution & VerificationPlan registration (v0.3 M1.1-5 / P0-4):
    // Decouples what MUST be verified from whichever reports happen to be uploaded later.
    const linkedInvariants = resolveFeatureInvariants({
      projectRoot: this.projectRoot,
      skillDir: this.skillDir,
      files: normalizedWatched,
      importGraph: this.importGraph,
      includeImportGraph: true,
    });
    const requiredInvariantRefs = linkedInvariants.filter(
      isRequiredInvariantRef
    );

    const baselineDigest = createHash("sha256");
    baselineDigest.update(`${verificationId}\0${nowIso}\0`);
    for (const file of [...normalizedWatched].sort()) {
      const content = fileBaseline.get(file);
      baselineDigest.update(
        `${file}\0${content === undefined ? "<missing>" : sha256(content)}\0`
      );
    }
    const baselineVersion = `ext:${verificationId}:${baselineDigest.digest("hex").slice(0, 12)}`;

    const plan = createVerificationPlan({
      changeId: verificationId,
      watchedFiles: normalizedWatched,
      origin: "external_agent",
      invariants: linkedInvariants,
      hasConnectedBrowser: connectedTabIds.length > 0,
      baselineVersion,
      createdAt: nowIso,
    });
    this.verifier.setVerificationPlan(plan);
    if (requiredInvariantRefs.length > 0) {
      this.verifier.registerInvariants(verificationId, requiredInvariantRefs);
    }

    if (trackedTab) {
      this.verifier.captureBaseline({
        changeId: verificationId,
        tabId: trackedTab.registration.tabId,
        documentId: trackedTab.registration.documentId,
        pageGeneration: trackedTab.registration.pageGeneration,
        capturedAt: nowIso,
        expectedFiles: normalizedWatched,
        viewport: { width: 0, height: 0 },
        existingFingerprints: [],
      });
    }

    const initialEvidence = this.verifier.evaluate({
      changeId: verificationId,
      connectedTabIds,
      ...(resolvedTabId !== undefined ? { targetTabId: resolvedTabId } : {}),
      origin: "external_agent",
      activeBaselineVersion: baselineVersion,
      now: this.now,
    });

    const session: ExternalVerificationSession = {
      verificationId,
      origin: "external_agent",
      watchedFiles: normalizedWatched,
      ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
      baselineCapturedAt: nowIso,
      expiresAt,
      status: initialEvidence.status,
      sessionBaselineFileCount: fileBaseline.size,
      plan,
    };

    this.externalVerifySessions.set(verificationId, {
      session,
      expiresAtMs,
      fileBaseline,
    });

    return structuredClone(session);
  }

  private computeActiveExternalBaselineVersion(
    changeId: string,
    extRecord: TrackedExternalVerifySession
  ): string | undefined {
    const plan = extRecord.session.plan;
    if (!plan) {
      return undefined;
    }
    if (this.nowMs() >= extRecord.expiresAtMs) {
      return `expired:${plan.baselineVersion}`;
    }

    const driftedFiles = new Set<string>();
    const verifyFileStillMatches = (
      relFile: string,
      expectedHash: string
    ): void => {
      if (driftedFiles.has(relFile)) {
        return;
      }
      const liveHash = readContainedFileHashSync(
        this.projectRoot,
        this.fs,
        relFile
      );
      if (liveHash === null || liveHash !== expectedHash.toLowerCase()) {
        driftedFiles.add(relFile);
      }
    };

    const evidences = this.verifier.getExternalEvidence(changeId);

    const testEvidences = evidences.filter(
      (e) =>
        e.tests.length > 0 ||
        e.provenance.source === "vitest_json" ||
        (e.attributionStatus !== "verified_match" &&
          e.contractCheck === undefined)
    );
    const latestTest = testEvidences[testEvidences.length - 1];
    if (latestTest && latestTest.attributionStatus === "verified_match") {
      for (const [file, expectedHash] of Object.entries(
        latestTest.provenance.fileHashes
      )) {
        verifyFileStillMatches(file, expectedHash);
      }
    }

    const contractEvidences = evidences.filter(
      (e) =>
        e.contractCheck !== undefined || e.provenance.source === "openapi_diff"
    );
    const latestContract = contractEvidences[contractEvidences.length - 1];
    if (
      latestContract &&
      latestContract.attributionStatus === "verified_match"
    ) {
      const contractFile = latestContract.contractCheck?.contractFile;
      if (
        contractFile &&
        contractFile in latestContract.provenance.fileHashes
      ) {
        verifyFileStillMatches(
          contractFile,
          latestContract.provenance.fileHashes[contractFile]!
        );
      } else {
        for (const [file, expectedHash] of Object.entries(
          latestContract.provenance.fileHashes
        )) {
          verifyFileStillMatches(file, expectedHash);
        }
      }
    }

    if (extRecord.observedFileHashes) {
      for (const [file, expectedHash] of Object.entries(
        extRecord.observedFileHashes
      )) {
        verifyFileStillMatches(file, expectedHash);
      }
    }

    if (driftedFiles.size > 0) {
      const sorted = Array.from(driftedFiles).sort();
      return `superseded:${plan.baselineVersion}:modified(${sorted.join(",")})`;
    }
    return plan.baselineVersion;
  }

  getVerificationEvidence(changeId: string): VerificationEvidence {
    const connectedTabIds = this.getConnectedTabIds();
    const observation = this.observations.get(changeId);
    const extRecord = this.externalVerifySessions.get(changeId);
    const isExpiredEvicted =
      !extRecord && this.expiredExternalSessionIds.has(changeId);
    const origin =
      extRecord || isExpiredEvicted ? "external_agent" : "pev_fast_path";
    const targetTabId = extRecord?.session.tabId;
    const activeBaselineVersion = extRecord
      ? this.computeActiveExternalBaselineVersion(changeId, extRecord)
      : isExpiredEvicted
        ? `expired:${changeId}`
        : undefined;
    return this.verifier.evaluate({
      changeId,
      connectedTabIds,
      projectRoot: this.projectRoot,
      ...(targetTabId !== undefined ? { targetTabId } : {}),
      ...(observation !== undefined ? { observation } : {}),
      origin,
      ...(activeBaselineVersion !== undefined
        ? { activeBaselineVersion }
        : {}),
      now: this.now,
    });
  }

  getImpact(file: string): StaticImpactReport {
    const normalized = this.fs.normalizeProjectPath(file);
    return this.importGraph.getReferrers(normalized);
  }

  async auditChanges(input: McpAuditRequest): Promise<WriteAuditReport> {
    const extSession = input.changeId
      ? this.externalVerifySessions.get(input.changeId)
      : undefined;
    const activeBaseline = extSession?.fileBaseline ?? this.workspaceBaseline;

    return auditWorkspaceForDaemon(input, {
      projectRoot: this.projectRoot,
      skillDir: this.skillDir,
      fs: this.fs,
      verifier: this.verifier,
      activeBaseline,
      now: this.now,
    });
  }
}
