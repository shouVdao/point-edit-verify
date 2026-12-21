import type {
  HmrBridgeEvent,
  ObservationDeliveryFailure,
  RuntimeEvent,
  TransactionJournalEntry,
} from "@pev/protocol";
import type { PevApiClient } from "./api-client.js";
import type { ConnectionState, CrashRescueBar } from "./crash-rescue.js";
import {
  ExternalSessionObserver,
  type ExternalSessionObservationRejection,
  type ExternalSessionObserverDeps,
} from "./external-session-observer.js";
import {
  resolveUndoableChangeId,
  type OverlayState,
} from "./overlay-state.js";
import type { PendingReloadMarker, RuntimeObserver } from "./runtime-observer.js";

function sameDeliveryFailureList(
  a: readonly ObservationDeliveryFailure[],
  b: readonly ObservationDeliveryFailure[]
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.verificationId !== right.verificationId ||
      left.kind !== right.kind ||
      left.attempts !== right.attempts ||
      left.failedAt !== right.failedAt ||
      left.reason !== right.reason ||
      left.sequence.documentGeneration !== right.sequence.documentGeneration ||
      left.sequence.updateRound !== right.sequence.updateRound ||
      left.sequence.eventSeq !== right.sequence.eventSeq
    ) {
      return false;
    }
  }
  return true;
}

function sameObservationRejectionList(
  a: readonly ExternalSessionObservationRejection[],
  b: readonly ExternalSessionObservationRejection[]
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.verificationId !== right.verificationId ||
      left.category !== right.category ||
      left.reason !== right.reason ||
      left.rejectedAt !== right.rejectedAt ||
      left.evidenceStatus !== right.evidenceStatus ||
      left.sequence.documentGeneration !== right.sequence.documentGeneration ||
      left.sequence.updateRound !== right.sequence.updateRound ||
      left.sequence.eventSeq !== right.sequence.eventSeq
    ) {
      return false;
    }
  }
  return true;
}

/** Everything the session-sync loop needs from the overlay shell. */
export interface OverlaySessionSyncDeps {
  win: Window;
  apiClient: PevApiClient;
  runtimeObserver: RuntimeObserver;
  crashRescue: CrashRescueBar;
  state: OverlayState;
  heartbeatIntervalMs: number;
  hmrTimeoutMs: number;
  externalObserverOptions?: Pick<
    ExternalSessionObserverDeps,
    | "runtimeErrorDebounceMs"
    | "maxDeliveryRetries"
    | "maxPendingDeliveriesPerSession"
    | "pendingDeliveryTtlMs"
  >;
  setConnectionState(state: ConnectionState): void;
  setDrawerOpen(open: boolean): void;
  renderDrawer(): void;
}

/**
 * Owns the overlay's daemon session loop: bootstrap, tab heartbeats, pending
 * cross-reload observations, journal refresh, and HMR observation timeouts.
 * Pure browser code: zero Node built-ins.
 */
export class OverlaySessionSync {
  readonly #win: Window;
  readonly #apiClient: PevApiClient;
  readonly #runtimeObserver: RuntimeObserver;
  readonly #crashRescue: CrashRescueBar;
  readonly #externalObserver: ExternalSessionObserver;
  readonly #state: OverlayState;
  readonly #heartbeatIntervalMs: number;
  readonly #hmrTimeoutMs: number;
  readonly #setConnectionState: (state: ConnectionState) => void;
  readonly #setDrawerOpen: (open: boolean) => void;
  readonly #renderDrawer: () => void;
  #heartbeatInFlight: Promise<void> | null = null;
  #resyncHeartbeatRequested = false;
  #pendingReload: PendingReloadMarker | null = null;

  constructor(deps: OverlaySessionSyncDeps) {
    this.#win = deps.win;
    this.#apiClient = deps.apiClient;
    this.#runtimeObserver = deps.runtimeObserver;
    this.#crashRescue = deps.crashRescue;
    this.#externalObserver = new ExternalSessionObserver({
      apiClient: deps.apiClient,
      runtimeObserver: deps.runtimeObserver,
      ...(deps.externalObserverOptions ?? {}),
      onDeliveryStateChange: ({
        hasUnreportedFailure,
        activeFailures,
        activeRejections,
      }) => {
        this.#state.externalDeliveryFailures = activeFailures;
        this.#state.externalObservationRejections = activeRejections;
        this.#renderDrawer();
        if (hasUnreportedFailure && this.#apiClient.isBootstrapped) {
          void this.#sendHeartbeat({ followUpIfInFlight: true }).catch(() => {
            // Transient heartbeat error will retry next cycle
          });
        }
      },
    });
    this.#state = deps.state;
    this.#heartbeatIntervalMs = deps.heartbeatIntervalMs;
    this.#hmrTimeoutMs = deps.hmrTimeoutMs;
    this.#setConnectionState = deps.setConnectionState;
    this.#setDrawerOpen = deps.setDrawerOpen;
    this.#renderDrawer = deps.renderDrawer;
  }

  /**
   * Bootstraps the same-origin session (HttpOnly cookie + private in-memory CSRF token),
   * sends initial tab heartbeat (syncing any pending external verification sessions),
   * starts periodic heartbeats, checks for any pending cross-reload verification,
   * and loads recent transaction history.
   */
  async connect(): Promise<void> {
    try {
      // Consume one-shot cross-reload marker before initial heartbeat so both
      // fast-path and external verification sessions recover seamlessly across reload.
      if (this.#pendingReload === null) {
        this.#pendingReload = this.#runtimeObserver.consumePendingCrossReload();
      }
      if (this.#pendingReload !== null) {
        this.#externalObserver.setPostReloadContext(this.#pendingReload);
      }

      await this.#apiClient.bootstrap();
      await this.#sendHeartbeat();

      if (this.#heartbeatIntervalMs > 0 && !this.#state.heartbeatTimer) {
        this.#state.heartbeatTimer = setInterval(() => {
          void this.#sendHeartbeat().catch(() => {
            // Transient heartbeat error will retry next cycle
          });
        }, this.#heartbeatIntervalMs);
      }

      // Handle fast-path cross-full-reload pending verification honestly
      const pendingReload = this.#pendingReload;
      this.#pendingReload = null;
      if (pendingReload && pendingReload.changeId.length > 0) {
        this.#state.activeChangeId = pendingReload.changeId;
        this.#crashRescue.setActiveChangeId(pendingReload.changeId);
        const obs = this.#runtimeObserver.buildObservation({
          changeId: pendingReload.changeId,
          updateApplied: true,
          crossedFullReload: true,
        });
        try {
          const verified = await this.#apiClient.reportObservation(
            pendingReload.changeId,
            obs
          );
          this.#state.verification = verified.evidence;
          this.#setDrawerOpen(true);
        } catch {
          // Non-fatal if daemon restarted during reload
        }
      }

      await this.refreshJournal().catch(() => {
        // Ignore if journal is empty or unavailable on initial load
      });
    } catch {
      this.#setConnectionState("disconnected");
    }
  }

  async #sendHeartbeat(options: { followUpIfInFlight?: boolean } = {}): Promise<void> {
    if (this.#heartbeatInFlight !== null) {
      if (options.followUpIfInFlight) {
        this.#resyncHeartbeatRequested = true;
      }
      return this.#heartbeatInFlight;
    }

    const run = async (): Promise<void> => {
      const unreported = this.#externalObserver.getUnreportedDeliveryFailures();
      const response = await this.#apiClient.heartbeatTab({
        tabId: this.#runtimeObserver.tabId,
        documentId: this.#runtimeObserver.documentId,
        pageGeneration: this.#runtimeObserver.pageGeneration,
        url: this.#win.location?.href ?? "",
        ...(unreported.length > 0 ? { deliveryFailures: unreported } : {}),
      });
      if (unreported.length > 0) {
        this.#externalObserver.markDeliveryFailuresReported(unreported);
      }
      this.#setConnectionState("connected");
      await this.#externalObserver.syncFromHeartbeat(
        response.pendingExternalSessions
      );
      const latestFailures = this.#externalObserver.getActiveDeliveryFailures();
      const latestRejections =
        this.#externalObserver.getActiveObservationRejections();
      if (
        !sameDeliveryFailureList(
          this.#state.externalDeliveryFailures,
          latestFailures
        ) ||
        !sameObservationRejectionList(
          this.#state.externalObservationRejections,
          latestRejections
        )
      ) {
        this.#state.externalDeliveryFailures = latestFailures;
        this.#state.externalObservationRejections = latestRejections;
        this.#renderDrawer();
      }
    };

    const promise = run().finally(() => {
      if (this.#heartbeatInFlight === promise) {
        this.#heartbeatInFlight = null;
      }
      if (this.#resyncHeartbeatRequested) {
        this.#resyncHeartbeatRequested = false;
        void this.#sendHeartbeat().catch(() => {
          // Transient follow-up heartbeat error will retry next cycle
        });
      }
    });

    this.#heartbeatInFlight = promise;
    await promise;
  }

  /** Manually triggers a single-flight heartbeat sync (used on HMR race or tests). */
  async syncHeartbeatNow(): Promise<void> {
    await this.#sendHeartbeat();
  }

  handleRuntimeError(event: RuntimeEvent): void {
    this.#externalObserver.handleRuntimeError(event);
  }

  async refreshJournal(): Promise<TransactionJournalEntry[]> {
    const res = await this.#apiClient.getJournal();
    // Keep internal storage oldest-first (matching FileJournalStore.list())
    // so reverse scans in resolveUndoableChangeId() always find the newest entry.
    this.#state.journalEntries = [...res.entries];
    this.#crashRescue.setActiveChangeId(resolveUndoableChangeId(this.#state));
    this.#renderDrawer();
    return this.#state.journalEntries;
  }

  startHmrObservationTimeout(changeId: string): void {
    this.clearHmrTimeout();
    if (this.#hmrTimeoutMs <= 0) {
      return;
    }
    this.#state.hmrTimeoutTimer = setTimeout(() => {
      if (this.#state.activeChangeId !== changeId) {
        return;
      }
      const observation = this.#runtimeObserver.buildObservation({
        changeId,
        updateApplied: false,
        timedOut: true,
        targetElement: this.#state.inspected?.element ?? null,
      });
      void this.#submitObservation(changeId, observation);
    }, this.#hmrTimeoutMs);
  }

  clearHmrTimeout(): void {
    if (this.#state.hmrTimeoutTimer !== null) {
      clearTimeout(this.#state.hmrTimeoutTimer);
      this.#state.hmrTimeoutTimer = null;
    }
  }

  async #submitObservation(
    changeId: string,
    observation: ReturnType<RuntimeObserver["buildObservation"]>
  ): Promise<void> {
    try {
      const response = await this.#apiClient.reportObservation(
        changeId,
        observation
      );
      this.#state.verification = response.evidence;
      this.#renderDrawer();
    } catch {
      // Non-fatal if daemon is temporarily unreachable
    }
  }

  handleHmrEvent(event: HmrBridgeEvent): void {
    const activeChangeId =
      this.#state.activeChangeId ?? this.#runtimeObserver.activeChangeId;
    const preUpdateSnapshot =
      event.kind === "after_update" || event.kind === "compile_error"
        ? this.#runtimeObserver.consumeLatestPreUpdateSnapshot()
        : null;

    let externalSyncNeeded = false;
    if (event.kind === "after_update" || event.kind === "compile_error") {
      const extResult = this.#externalObserver.handleHmrEvent(
        event,
        preUpdateSnapshot
      );
      externalSyncNeeded = extResult.shouldTriggerHeartbeatSync;
    }

    switch (event.kind) {
      case "compile_error": {
        this.clearHmrTimeout();
        this.#crashRescue.showCompileError({
          message: event.errorMessage || "Compile error detected by Vite HMR.",
          ...(event.errorStack ? { stack: event.errorStack } : {}),
          changeId: activeChangeId,
          ...(event.files ? { files: event.files } : {}),
        });
        if (activeChangeId) {
          const observation = this.#runtimeObserver.buildObservation({
            changeId: activeChangeId,
            updateApplied: true,
            targetElement: this.#state.inspected?.element ?? null,
          });
          void this.#submitObservation(activeChangeId, observation);
        }
        break;
      }
      case "after_update": {
        if (
          activeChangeId &&
          event.files !== undefined &&
          !this.#runtimeObserver.matchesActiveExpectedFiles(event.files)
        ) {
          // Ignore unrelated HMR updates for the fast-path edit so they neither
          // clear its timeout nor falsely confirm it as applied.
          break;
        }
        this.clearHmrTimeout();
        this.#crashRescue.handleHmrEvent(event);
        if (activeChangeId) {
          const observation = this.#runtimeObserver.buildObservation({
            changeId: activeChangeId,
            updateApplied: true,
            ...(event.files !== undefined ? { appliedFiles: event.files } : {}),
            ...(event.fileHashes !== undefined
              ? { appliedFileHashes: event.fileHashes }
              : {}),
            targetElement: this.#state.inspected?.element ?? null,
          });
          void this.#submitObservation(activeChangeId, observation);
        }
        break;
      }
      case "before_full_reload": {
        // Cancel HMR timer cleanly; RuntimeObserver persisted non-sensitive pending-reload marker
        this.clearHmrTimeout();
        break;
      }
      case "ws_disconnect": {
        this.#setConnectionState("disconnected");
        break;
      }
      case "ws_connect": {
        this.#setConnectionState("connected");
        break;
      }
      default:
        break;
    }

    // On HMR race (external verification session opened between scheduled heartbeats),
    // immediately pull pending external sessions so the buffered HMR event replays cleanly.
    if (externalSyncNeeded && this.#apiClient.isBootstrapped) {
      void this.#sendHeartbeat({ followUpIfInFlight: true }).catch(() => {
        // Transient heartbeat error will retry next cycle
      });
    }
  }

  /** Cancels every timer owned by the sync loop (used by PevOverlayApp.destroy). */
  dispose(): void {
    this.clearHmrTimeout();
    this.#resyncHeartbeatRequested = false;
    this.#externalObserver.dispose();
    this.#state.externalDeliveryFailures = [];
    if (this.#state.heartbeatTimer !== null) {
      clearInterval(this.#state.heartbeatTimer);
      this.#state.heartbeatTimer = null;
    }
  }
}
