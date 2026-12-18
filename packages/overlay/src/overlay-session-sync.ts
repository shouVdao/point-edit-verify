import type { HmrBridgeEvent, TransactionJournalEntry } from "@pev/protocol";
import type { PevApiClient } from "./api-client.js";
import type { ConnectionState, CrashRescueBar } from "./crash-rescue.js";
import {
  resolveUndoableChangeId,
  type OverlayState,
} from "./overlay-state.js";
import type { RuntimeObserver } from "./runtime-observer.js";

/** Everything the session-sync loop needs from the overlay shell. */
export interface OverlaySessionSyncDeps {
  win: Window;
  apiClient: PevApiClient;
  runtimeObserver: RuntimeObserver;
  crashRescue: CrashRescueBar;
  state: OverlayState;
  heartbeatIntervalMs: number;
  hmrTimeoutMs: number;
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
  readonly #state: OverlayState;
  readonly #heartbeatIntervalMs: number;
  readonly #hmrTimeoutMs: number;
  readonly #setConnectionState: (state: ConnectionState) => void;
  readonly #setDrawerOpen: (open: boolean) => void;
  readonly #renderDrawer: () => void;

  constructor(deps: OverlaySessionSyncDeps) {
    this.#win = deps.win;
    this.#apiClient = deps.apiClient;
    this.#runtimeObserver = deps.runtimeObserver;
    this.#crashRescue = deps.crashRescue;
    this.#state = deps.state;
    this.#heartbeatIntervalMs = deps.heartbeatIntervalMs;
    this.#hmrTimeoutMs = deps.hmrTimeoutMs;
    this.#setConnectionState = deps.setConnectionState;
    this.#setDrawerOpen = deps.setDrawerOpen;
    this.#renderDrawer = deps.renderDrawer;
  }

  /**
   * Bootstraps the same-origin session (HttpOnly cookie + private in-memory CSRF token),
   * sends initial tab heartbeat, starts periodic heartbeats, checks for any pending
   * cross-reload verification, and loads recent transaction history.
   */
  async connect(): Promise<void> {
    try {
      await this.#apiClient.bootstrap();
      await this.#sendHeartbeat();

      if (this.#heartbeatIntervalMs > 0 && !this.#state.heartbeatTimer) {
        this.#state.heartbeatTimer = setInterval(() => {
          void this.#sendHeartbeat().catch(() => {
            // Transient heartbeat error will retry next cycle
          });
        }, this.#heartbeatIntervalMs);
      }

      // Handle cross-full-reload pending verification honestly
      const pendingReload = this.#runtimeObserver.consumePendingCrossReload();
      if (pendingReload) {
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

  async #sendHeartbeat(): Promise<void> {
    await this.#apiClient.heartbeatTab({
      tabId: this.#runtimeObserver.tabId,
      documentId: this.#runtimeObserver.documentId,
      pageGeneration: this.#runtimeObserver.pageGeneration,
      url: this.#win.location?.href ?? "",
    });
    this.#setConnectionState("connected");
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
          // Ignore unrelated HMR updates so they neither clear the timeout nor
          // falsely confirm the pending edit as applied.
          break;
        }
        this.clearHmrTimeout();
        this.#crashRescue.handleHmrEvent(event);
        if (activeChangeId) {
          const observation = this.#runtimeObserver.buildObservation({
            changeId: activeChangeId,
            updateApplied: true,
            ...(event.files !== undefined ? { appliedFiles: event.files } : {}),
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
  }

  /** Cancels every timer owned by the sync loop (used by PevOverlayApp.destroy). */
  dispose(): void {
    this.clearHmrTimeout();
    if (this.#state.heartbeatTimer !== null) {
      clearInterval(this.#state.heartbeatTimer);
      this.#state.heartbeatTimer = null;
    }
  }
}
