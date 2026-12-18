import { createHash, randomBytes } from "node:crypto";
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
import { auditWorkspaceForDaemon } from "./audit-coordinator.js";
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
import {
  DEFAULT_EXTERNAL_VERIFY_TTL_MS,
  VerificationSessionStore,
  type InvalidateOnDriftInput,
  type SessionDriftRecord,
  type VerificationSessionStoreStats,
} from "./verification-session-store.js";
import {
  WorkspaceBaselineStore,
  type WorkspaceBaselineSnapshotRef,
  type WorkspaceBaselineStoreStats,
} from "./workspace-baseline-store.js";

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

const DEFAULT_HMR_TIMEOUT_MS = 5_000;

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
  /** Maximum concurrent in-memory external verification sessions (default 64). */
  maxExternalVerifySessions?: number;
  /** Global memory budget in bytes for WorkspaceBaselineStore (default 64 MiB). */
  baselineMemoryBudgetBytes?: number;
  /** Maximum single-file byte size captured by WorkspaceBaselineStore (default 2 MiB). */
  baselineMaxFileBytes?: number;
  /**
   * Explicit opt-in mode configuration (all default to false in Core Mode).
   * See `docs/optional-modes-guide.md` for transparent pros, cons, and costs.
   */
  modes?: PevModesConfig;
  now?: () => string;
  nowMs?: () => number;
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

/**
 * Point. Edit. Verify. Project Supervisor Daemon.
 * Coordinates loopback HTTP security, channel isolation, multi-project lockfile,
 * delegated tab/edit/evidence/audit coordinators, static import graph, shared
 * incremental workspace baseline store, and centralized verification sessions.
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
  private readonly sessionStore: VerificationSessionStore;
  private readonly baselineStore: WorkspaceBaselineStore;
  private startupBaselineRef: WorkspaceBaselineSnapshotRef | null = null;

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
    this.sessionStore = new VerificationSessionStore({
      projectRoot: this.projectRoot,
      fs: this.fs,
      verifier: this.verifier,
      ...(options.maxExternalVerifySessions !== undefined
        ? { maxExternalSessions: options.maxExternalVerifySessions }
        : {}),
      now: this.now,
      nowMs: this.nowMs,
    });
    this.baselineStore = new WorkspaceBaselineStore({
      projectRoot: this.projectRoot,
      fs: this.fs,
      ...(options.baselineMemoryBudgetBytes !== undefined
        ? { maxTotalBytes: options.baselineMemoryBudgetBytes }
        : {}),
      ...(options.baselineMaxFileBytes !== undefined
        ? { maxFileBytes: options.baselineMaxFileBytes }
        : {}),
      now: this.now,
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
        this.sessionStore.setRuntimeBaseline(baseline);
      },
      onEditApplied: (changeId) => {
        this.sessionStore.deleteObservation(changeId);
        this.startHmrTimeout(changeId);
        return this.getVerificationEvidence(changeId);
      },
      onEditUndo: (changeId) => {
        this.sessionStore.cancelHmrTimer(changeId);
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
   * Stops the daemon cleanly, clears timers/sessions/baseline cache, and removes
   * `.pev/daemon.json` ONLY if the lockfile's `nonce` still matches this daemon instance.
   */
  async stop(): Promise<void> {
    this.sessionStore.disposeAll();
    this.startupBaselineRef?.release();
    this.startupBaselineRef = null;
    this.baselineStore.clear();
    this.editCoordinator.clearIssuedPlans();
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
   * Asynchronously scans workspace files via `WorkspaceBaselineStore` (ignoring
   * node_modules, .git, dist, .pev and symlinks) to populate the Oxc StaticImportGraph
   * and capture the shared startup baseline for legacy post-hoc write auditing.
   */
  async scanWorkspace(): Promise<void> {
    this.startupBaselineRef?.release();
    const snapshot = await this.baselineStore.captureSnapshot();
    this.startupBaselineRef = snapshot;

    const graphFiles: Record<string, string> = {};
    for (const normalized of snapshot.keys()) {
      const ext = path.posix.extname(normalized).toLowerCase();
      if (IMPORT_GRAPH_EXTENSIONS.has(ext)) {
        const content = snapshot.getFile(normalized);
        if (content !== undefined) {
          graphFiles[normalized] = content;
        }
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
    this.sessionStore.cancelHmrTimer(changeId);
  }

  private startHmrTimeout(changeId: string): void {
    this.cancelHmrTimeout(changeId);
    const timer = setTimeout(() => {
      const record = this.sessionStore.get(changeId);
      if (!record) {
        return;
      }
      delete record.hmrTimer;
      if (record.observation) {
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
      this.sessionStore.setObservation(changeId, timeoutObservation);
    }, this.hmrTimeoutMs);
    timer.unref?.();
    this.sessionStore.setHmrTimer(changeId, timer);
  }

  captureVerificationBaseline(baseline: RuntimeBaseline): VerificationEvidence {
    this.sessionStore.setRuntimeBaseline(baseline);
    return this.getVerificationEvidence(baseline.changeId);
  }

  observeVerification(
    changeId: string,
    observation: RuntimeObservation
  ): VerificationEvidence {
    this.sessionStore.setObservation(changeId, observation);
    const evidence = this.getVerificationEvidence(changeId);
    this.sessionStore.snapshotObservedFrontendHashes(
      changeId,
      observation,
      evidence
    );
    if (evidence.status !== "waiting_for_runtime") {
      this.cancelHmrTimeout(changeId);
    }
    return evidence;
  }

  getSessionStoreStats(): VerificationSessionStoreStats {
    return this.sessionStore.getStats();
  }

  getBaselineStoreStats(): WorkspaceBaselineStoreStats {
    return this.baselineStore.getStats();
  }

  invalidateVerificationOnDrift(
    changeId: string,
    input: InvalidateOnDriftInput
  ): SessionDriftRecord | null {
    return this.sessionStore.invalidateOnDrift(changeId, input);
  }

  pruneExpiredVerificationSessions(): string[] {
    return this.sessionStore.pruneExpired();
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
    const record = this.sessionStore.get(input.changeId);
    const baseline = this.verifier.getBaseline(input.changeId);
    const watchedFiles =
      record?.session?.watchedFiles ?? baseline?.expectedFiles ?? [];
    const activeBaselineRef = record?.baselineRef ?? this.startupBaselineRef;

    return ingestCheckReportForDaemon(input, {
      projectRoot: this.projectRoot,
      skillDir: this.skillDir,
      contractAndTestEvidenceEnabled: this.modes.contractAndTestEvidence,
      fs: this.fs,
      importGraph: this.importGraph,
      getVerificationPlan: (changeId) =>
        this.verifier.getVerificationPlan(changeId),
      registerInvariants: (changeId, invariants) =>
        this.sessionStore.registerInvariants(changeId, invariants),
      recordExternalEvidence: (evidence) =>
        this.sessionStore.recordExternalEvidence(evidence),
      watchedFiles,
      activeBaselineRef,
      now: this.now,
      getVerificationEvidence: (changeId) =>
        this.getVerificationEvidence(changeId),
    });
  }

  /**
   * Opens a lightweight in-memory observation baseline session AND asynchronously
   * captures a shared, incremental, memory-bounded session file baseline snapshot
   * before an external Coding Agent edits `watchedFiles`. Performs ZERO disk writes
   * and ZERO shell commands.
   */
  async beginExternalVerification(
    input: McpBeginExternalVerifyRequest
  ): Promise<ExternalVerificationSession> {
    this.sessionStore.pruneExpired();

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

    // Asynchronously capture a shared/incremental baseline snapshot prioritizing watchedFiles
    // while enforcing global memory budget, symlink/junction containment, and uncovered transparency.
    const baselineRef = await this.baselineStore.captureSnapshot({
      priorityFiles: normalizedWatched,
    });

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
      const fileHash = baselineRef.getFileHash(file);
      if (fileHash !== undefined) {
        baselineDigest.update(`${file}\0${fileHash}\0`);
      } else {
        const uncoveredReason = baselineRef.getUncoveredReason(file);
        baselineDigest.update(
          `${file}\0${uncoveredReason ? `<uncovered:${uncoveredReason}>` : "<missing>"}\0`
        );
      }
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

    const runtimeBaseline: RuntimeBaseline | undefined = trackedTab
      ? {
          changeId: verificationId,
          tabId: trackedTab.registration.tabId,
          documentId: trackedTab.registration.documentId,
          pageGeneration: trackedTab.registration.pageGeneration,
          capturedAt: nowIso,
          expectedFiles: normalizedWatched,
          viewport: { width: 0, height: 0 },
          existingFingerprints: [],
        }
      : undefined;

    const baselineCoverage = baselineRef.coverage;
    const draftSession: ExternalVerificationSession = {
      verificationId,
      origin: "external_agent",
      watchedFiles: normalizedWatched,
      ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
      baselineCapturedAt: nowIso,
      expiresAt,
      status: "waiting_for_runtime",
      sessionBaselineFileCount: baselineRef.size,
      baselineCoverage,
      plan,
    };

    this.sessionStore.create({
      changeId: verificationId,
      origin: "external_agent",
      session: draftSession,
      plan,
      baselineRef,
      ...(runtimeBaseline ? { runtimeBaseline } : {}),
      ...(requiredInvariantRefs.length > 0
        ? { invariants: requiredInvariantRefs }
        : {}),
      baselineVersion,
      expiresAtMs,
    });

    const initialEvidence = this.getVerificationEvidence(verificationId);
    const finalizedSession: ExternalVerificationSession = {
      ...draftSession,
      status: initialEvidence.status,
    };
    this.sessionStore.update(verificationId, (rec) => {
      rec.session = structuredClone(finalizedSession);
    });

    return structuredClone(finalizedSession);
  }

  getVerificationEvidence(changeId: string): VerificationEvidence {
    return this.sessionStore.evaluateVerification({
      changeId,
      connectedTabIds: this.getConnectedTabIds(),
    });
  }

  getImpact(file: string): StaticImpactReport {
    const normalized = this.fs.normalizeProjectPath(file);
    return this.importGraph.getReferrers(normalized);
  }

  async auditChanges(input: McpAuditRequest): Promise<WriteAuditReport> {
    const record = input.changeId
      ? this.sessionStore.get(input.changeId)
      : undefined;
    const activeBaselineRef = record?.baselineRef ?? this.startupBaselineRef;

    return auditWorkspaceForDaemon(input, {
      projectRoot: this.projectRoot,
      skillDir: this.skillDir,
      fs: this.fs,
      recordWriteAudit: (changeId, report) =>
        this.sessionStore.recordWriteAudit(changeId, report),
      activeBaselineRef,
      now: this.now,
    });
  }
}
