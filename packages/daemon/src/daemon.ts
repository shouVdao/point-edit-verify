import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { NodeFileSystemPort } from "@pev/core";
import type { ChangeVerifier, StaticImportGraph } from "@pev/core";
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
  TabHeartbeatResponse,
  TransactionJournalEntry,
  UndoResult,
  VerificationEvidence,
  WriteAuditReport,
} from "@pev/protocol";
import { auditWorkspaceForDaemon } from "./audit-coordinator.js";
import { loadDefaultOverlayBootScript } from "./boot-script-loader.js";
import { resolveDaemonOptions, type PevDaemonOptions } from "./daemon-options.js";
import { createDaemonRuntime } from "./daemon-runtime.js";
import {
  computePlanDigest,
  isProtectedInternalPath,
  type EditCoordinator,
} from "./edit-coordinator.js";
import { ingestCheckReportForDaemon } from "./evidence-ingestion.js";
import {
  DaemonStoppedError,
  beginExternalVerificationForDaemon,
} from "./external-verification-coordinator.js";
import { getFeatureContextForDaemon } from "./feature-context-query.js";
import {
  acquireDaemonLockfile,
  computeProjectId,
  releaseDaemonLockfile,
} from "./lockfile.js";
import type {
  McpAuditRequest,
  McpBeginExternalVerifyRequest,
  McpFeatureContextRequest,
  McpIngestCheckReportRequest,
  McpIngestCheckReportResult,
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
  sanitizePropsShape,
  type TabRegistry,
} from "./tab-registry.js";
import {
  type InvalidateOnDriftInput,
  type SessionDriftRecord,
  type VerificationSessionStore,
  type VerificationSessionStoreStats,
} from "./verification-session-store.js";
import type {
  WorkspaceBaselineSnapshotRef,
  WorkspaceBaselineStore,
  WorkspaceBaselineStoreStats,
} from "./workspace-baseline-store.js";
import { scanWorkspaceIntoImportGraph } from "./workspace-scan.js";

export {
  ALLOWED_PROP_TYPE_NAMES,
  computePlanDigest,
  isProtectedInternalPath,
  sanitizePropsShape,
};
export { loadDefaultOverlayBootScript };
export type { PevDaemonOptions } from "./daemon-options.js";

/**
 * Point. Edit. Verify. Project Supervisor Daemon.
 * Coordinates loopback HTTP security, channel isolation, multi-project lockfile,
 * delegated tab/edit/evidence/audit coordinators, static import graph, shared
 * incremental workspace baseline store, and centralized verification sessions.
 *
 * This class is the lifecycle + facade shell; service composition lives in
 * daemon-runtime.ts, external verification in external-verification-coordinator.ts,
 * feature-context queries in feature-context-query.ts, and HMR deadlines in
 * hmr-observation-timeout.ts.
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
  private lifecycleState: "idle" | "starting" | "running" | "stopping" | "stopped" =
    "idle";
  private lifecycleGeneration = 0;
  private lifecycleAbortController: AbortController | null = null;
  private stopInFlight: Promise<void> | null = null;
  private readonly inFlightOperations = new Set<Promise<unknown>>();

  constructor(options: PevDaemonOptions) {
    const settings = resolveDaemonOptions(options);
    this.projectRoot = settings.projectRoot;
    this.projectId = computeProjectId(this.projectRoot);
    this.nonce = generateSecretToken(24);
    this.now = settings.now;
    this.nowMs = settings.nowMs;
    this.startedAt = this.now();

    this.configuredPort = settings.configuredPort;
    this.vitePortValue = settings.vitePort;
    this.extraAllowedOrigins = settings.extraAllowedOrigins;
    this.mcpToken = settings.mcpToken;
    this.proxySecret = settings.proxySecret;
    this.requireProxySecret = settings.requireProxySecret;
    this.hmrTimeoutMs = settings.hmrTimeoutMs;
    this.bootScriptLoader = settings.bootScriptLoader;
    if (settings.isProcessAliveImpl) {
      this.isProcessAliveImpl = settings.isProcessAliveImpl;
    }
    this.skillDir = settings.skillDir;
    this.externalVerifyTtlMs = settings.externalVerifyTtlMs;
    this.modes = settings.modes;

    const runtime = createDaemonRuntime({
      projectRoot: this.projectRoot,
      skillDir: this.skillDir,
      fs: new NodeFileSystemPort(this.projectRoot),
      now: this.now,
      nowMs: this.nowMs,
      tabTtlMs: settings.tabTtlMs,
      hmrTimeoutMs: this.hmrTimeoutMs,
      planTtlMs: settings.planTtlMs,
      maxIssuedPlans: settings.maxIssuedPlans,
      allowedClassHelpers: settings.allowedClassHelpers,
      ...(settings.maxExternalVerifySessions !== undefined
        ? { maxExternalVerifySessions: settings.maxExternalVerifySessions }
        : {}),
      ...(settings.baselineMemoryBudgetBytes !== undefined
        ? { baselineMemoryBudgetBytes: settings.baselineMemoryBudgetBytes }
        : {}),
      ...(settings.baselineMetadataBudgetBytes !== undefined
        ? { baselineMetadataBudgetBytes: settings.baselineMetadataBudgetBytes }
        : {}),
      ...(settings.baselineMaxFileBytes !== undefined
        ? { baselineMaxFileBytes: settings.baselineMaxFileBytes }
        : {}),
    });

    this.fs = runtime.fs;
    this.verifier = runtime.verifier;
    this.importGraph = runtime.importGraph;
    this.tabRegistry = runtime.tabRegistry;
    this.editCoordinator = runtime.editCoordinator;
    this.sessionStore = runtime.sessionStore;
    this.baselineStore = runtime.baselineStore;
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
    if (this.stopInFlight) {
      await this.stopInFlight;
    }
    if (this.activeRegistration && this.server && this.lifecycleState === "running") {
      return { ...this.activeRegistration };
    }

    this.lifecycleGeneration += 1;
    this.lifecycleAbortController = new AbortController();
    this.lifecycleState = "starting";

    const server = createDaemonHttpServer(this);

    try {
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
    } catch (error) {
      this.lifecycleState = "stopped";
      throw error;
    }

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address.port !== "number") {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      this.lifecycleState = "stopped";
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
      this.lifecycleState = "stopped";
      throw error;
    }

    if (this.lifecycleState !== "starting") {
      await releaseDaemonLockfile(this.projectRoot, this.nonce).catch(
        () => false
      );
      await this.closeServer();
      throw new DaemonStoppedError(
        "PevDaemon was stopped while start() was still completing."
      );
    }

    this.lifecycleState = "running";
    this.activeRegistration = registration;
    return { ...registration };
  }

  /**
   * Stops the daemon cleanly (S7):
   * 1. Stops accepting new work & advances lifecycle generation + aborts in-flight captures;
   * 2. Closes the loopback server so no new HTTP/MCP work enters;
   * 3. Drains all tracked in-flight operations;
   * 4. Releases all sessions, timers, snapshots, blobs, issued plans, and lockfile atomically.
   * Idempotent for concurrent or repeated calls.
   */
  async stop(): Promise<void> {
    if (this.stopInFlight) {
      return this.stopInFlight;
    }
    if (
      this.lifecycleState === "stopped" &&
      !this.server &&
      !this.activeRegistration &&
      this.inFlightOperations.size === 0
    ) {
      return;
    }

    const runStop = async (): Promise<void> => {
      // 1. Refuse new work & cancel in-flight tasks immediately
      this.lifecycleState = "stopping";
      this.lifecycleGeneration += 1;
      const abortController = this.lifecycleAbortController;
      this.lifecycleAbortController = null;
      abortController?.abort();

      // 2. Stop accepting new HTTP/MCP requests
      await this.closeServer();

      // 3. Drain all tracked in-flight async operations before final resource release
      while (this.inFlightOperations.size > 0) {
        const snapshot = Array.from(this.inFlightOperations);
        await Promise.allSettled(snapshot);
      }

      // 4. Unified resource disposal after in-flight work has stopped
      this.sessionStore.disposeAll();
      this.startupBaselineRef?.release();
      this.startupBaselineRef = null;
      this.baselineStore.clear();
      this.editCoordinator.clearIssuedPlans();
      this.sessions.clear();

      await releaseDaemonLockfile(this.projectRoot, this.nonce);
      this.activeRegistration = null;
      this.lifecycleState = "stopped";
    };

    const promise = runStop().finally(() => {
      if (this.stopInFlight === promise) {
        this.stopInFlight = null;
      }
    });
    this.stopInFlight = promise;
    return promise;
  }

  private isLifecycleGenerationActive(generation: number): boolean {
    return (
      this.lifecycleGeneration === generation &&
      this.lifecycleState !== "stopping" &&
      this.lifecycleState !== "stopped"
    );
  }

  private trackInFlightOperation<T>(
    run: (ctx: {
      generation: number;
      signal: AbortSignal;
      isGenerationActive: () => boolean;
    }) => Promise<T>
  ): Promise<T> {
    if (
      this.lifecycleState === "stopping" ||
      this.lifecycleState === "stopped"
    ) {
      return Promise.reject(new DaemonStoppedError());
    }
    if (!this.lifecycleAbortController) {
      this.lifecycleAbortController = new AbortController();
    }
    const generation = this.lifecycleGeneration;
    const signal = this.lifecycleAbortController.signal;
    const isGenerationActive = (): boolean =>
      this.isLifecycleGenerationActive(generation);

    const op = Promise.resolve().then(() =>
      run({ generation, signal, isGenerationActive })
    );
    this.inFlightOperations.add(op);
    const cleanup = (): void => {
      this.inFlightOperations.delete(op);
    };
    op.then(cleanup, cleanup);
    return op;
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
    return this.trackInFlightOperation(
      async ({ signal, isGenerationActive }) => {
        this.startupBaselineRef?.release();
        this.startupBaselineRef = null;
        await scanWorkspaceIntoImportGraph({
          baselineStore: this.baselineStore,
          importGraph: this.importGraph,
          signal,
          isGenerationActive,
          onSnapshotCaptured: (snapshot) => {
            if (!isGenerationActive()) {
              snapshot.release();
              return;
            }
            this.startupBaselineRef?.release();
            this.startupBaselineRef = snapshot;
          },
        });
      }
    );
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

  heartbeatTab(input: TabHeartbeatInput): TabHeartbeatResponse {
    const base = this.tabRegistry.heartbeatTab(input);
    if (input.deliveryFailures && input.deliveryFailures.length > 0) {
      this.sessionStore.recordDeliveryFailures(
        input.tabId,
        input.deliveryFailures
      );
    }
    const pendingExternalSessions =
      this.sessionStore.getPendingExternalSessionsForTab(input.tabId);
    return pendingExternalSessions.length > 0
      ? { ...base, pendingExternalSessions }
      : base;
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

  captureVerificationBaseline(baseline: RuntimeBaseline): VerificationEvidence {
    this.sessionStore.setRuntimeBaseline(baseline);
    return this.getVerificationEvidence(baseline.changeId);
  }

  observeVerification(
    changeId: string,
    observation: RuntimeObservation
  ): VerificationEvidence {
    return this.observeVerificationWithResult(changeId, observation).evidence;
  }

  observeVerificationWithResult(
    changeId: string,
    observation: RuntimeObservation
  ): {
    accepted: boolean;
    rejectionReason?: string;
    evidence: VerificationEvidence;
  } {
    const { accepted, reason } = this.sessionStore.trySetObservation(
      changeId,
      observation
    );
    if (!accepted) {
      return {
        accepted: false,
        ...(reason !== undefined ? { rejectionReason: reason } : {}),
        evidence: this.getVerificationEvidence(changeId),
      };
    }
    const rawIncoming = this.sessionStore.evaluateRawIncomingObservation(
      changeId,
      observation
    );
    if (rawIncoming.status === "regression_detected") {
      this.sessionStore.clearSupersededDeliveryFailure(
        changeId,
        observation.sequence
      );
    }
    this.sessionStore.snapshotObservedFrontendHashes(
      changeId,
      observation,
      rawIncoming
    );
    const evidence = this.getVerificationEvidence(changeId);
    if (evidence.status !== "waiting_for_runtime") {
      this.sessionStore.cancelHmrTimer(changeId);
    }
    return {
      accepted: true,
      evidence,
    };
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
   * Read-only .agent/skill Feature Context router exposed to MCP
   * (pev_get_feature_context). In default Core Mode (modes.headlessContext: false),
   * requires an active browser selection or connected browser tab; enable
   * modes.headlessContext: true for headless backend queries.
   */
  async getFeatureContext(
    input: McpFeatureContextRequest = {}
  ): Promise<FeatureContextResult> {
    return getFeatureContextForDaemon(input, {
      projectRoot: this.projectRoot,
      skillDir: this.skillDir,
      importGraph: this.importGraph,
      modes: this.modes,
      editCoordinator: this.editCoordinator,
      tabRegistry: this.tabRegistry,
      getConnectedTabIds: () => this.getConnectedTabIds(),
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
   * before an external Coding Agent edits watchedFiles. Performs ZERO disk writes
   * and ZERO shell commands.
   */
  async beginExternalVerification(
    input: McpBeginExternalVerifyRequest
  ): Promise<ExternalVerificationSession> {
    return this.trackInFlightOperation(({ signal, isGenerationActive }) =>
      beginExternalVerificationForDaemon(input, {
        projectRoot: this.projectRoot,
        skillDir: this.skillDir,
        fs: this.fs,
        importGraph: this.importGraph,
        tabRegistry: this.tabRegistry,
        sessionStore: this.sessionStore,
        baselineStore: this.baselineStore,
        externalVerifyTtlMs: this.externalVerifyTtlMs,
        now: this.now,
        nowMs: this.nowMs,
        getConnectedTabIds: () => this.getConnectedTabIds(),
        getVerificationEvidence: (changeId) =>
          this.getVerificationEvidence(changeId),
        signal,
        isGenerationActive,
      })
    );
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
