import type {
  EditOperationPayload,
  SelectionSnapshot,
  TransactionJournalEntry,
  UndoResult,
  VerificationEvidence,
} from "@pev/protocol";
import {
  PevApiClient,
  type FetchLike,
  type PevApiClientOptions,
} from "./api-client.js";
import { CrashRescueBar, type ConnectionState } from "./crash-rescue.js";
import { findInspectableElement, inspectDomElement } from "./inspector.js";
import { renderDrawerSections } from "./overlay-drawer-sections.js";
import { OverlayEditTransactions } from "./overlay-edit-transactions.js";
import {
  OverlayState,
  resolveUndoableChangeId,
  type OverlayDrawerActions,
  type OverlayDrawerContext,
} from "./overlay-state.js";
import {
  mountOverlayChrome,
  renderHoverHighlight,
  syncConnectionChrome,
  syncDrawerChrome,
  syncPickModeChrome,
  type OverlayChrome,
} from "./overlay-renderer.js";
import { OverlaySessionSync } from "./overlay-session-sync.js";
import { RuntimeObserver } from "./runtime-observer.js";

export {
  CHECKS_PASSED_HONESTY_NOTICE,
  HANDOFF_AGENT_MESSAGE,
} from "./overlay-state.js";

export interface PevOverlayAppOptions {
  win?: Window;
  doc?: Document;
  apiBasePath?: string;
  fetchImpl?: FetchLike;
  apiClient?: PevApiClient;
  /** Interval in ms between tab heartbeat calls. Set 0 to disable periodic timer. Defaults to 1500. */
  heartbeatIntervalMs?: number;
  /** Deadline in ms before reporting `hmr_timeout` if no HMR update arrives. Defaults to 5000. */
  hmrTimeoutMs?: number;
  /** Whether to automatically run bootstrap + initial heartbeat on mount(). Defaults to true. */
  autoConnect?: boolean;
}

/**
 * Point. Edit. Verify. browser overlay application shell.
 *
 * Mounts `<pev-overlay-root>` and `<pev-crash-rescue popover="manual">`
 * directly on `document.documentElement` as siblings of `document.body` so host
 * app crashes or CSS resets cannot break inspection, verification, or L1 Undo.
 *
 * This module only coordinates: mutable state lives in `OverlayState`, DOM
 * chrome in `overlay-renderer.ts`, drawer sections in `overlay-drawer-sections.ts`,
 * the daemon session/HMR loop in `overlay-session-sync.ts`, and edit/undo
 * transactions in `overlay-edit-transactions.ts`.
 */
export class PevOverlayApp {
  readonly #win: Window;
  readonly #doc: Document;
  readonly #apiClient: PevApiClient;
  readonly #runtimeObserver: RuntimeObserver;
  readonly #crashRescue: CrashRescueBar;
  readonly #sessionSync: OverlaySessionSync;
  readonly #editTransactions: OverlayEditTransactions;
  readonly #autoConnect: boolean;
  readonly #state = new OverlayState();
  #chrome: OverlayChrome | null = null;

  readonly #drawerActions: OverlayDrawerActions = {
    commitEdit: (payload) => {
      void this.commitEdit(payload);
    },
    performUndo: (changeId) => {
      void this.performUndo(changeId);
    },
    clearActivePreview: () => {
      this.clearActivePreview();
    },
    renderDrawer: () => {
      this.#renderDrawer();
    },
  };

  readonly #onKeyDown = (event: KeyboardEvent): void => {
    if (event.altKey && event.shiftKey && event.key.toLowerCase() === "p") {
      event.preventDefault();
      this.setPickMode(!this.#state.pickMode);
      return;
    }
    if (event.key === "Escape") {
      if (this.#state.pickMode) {
        this.setPickMode(false);
      } else if (this.#state.drawerOpen) {
        this.setDrawerOpen(false);
      }
    }
  };

  readonly #onPointerMove = (event: Event): void => {
    if (!this.#state.pickMode) {
      return;
    }
    const inspectable = findInspectableElement(event.target);
    this.#updateHoverHighlight(inspectable);
  };

  readonly #onDocumentClick = (event: MouseEvent): void => {
    if (!this.#state.pickMode) {
      return;
    }
    const inspectable = findInspectableElement(event.target);
    if (!inspectable) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.setPickMode(false);
    void this.selectElement(inspectable);
  };

  readonly #onPageHide = (): void => {
    // During a Vite HMR full reload, skip DELETE /api/tabs/:tabId so a late keepalive
    // DELETE cannot race with and evict the freshly reloaded document's heartbeat.
    if (this.#runtimeObserver.isReloadingForHmr) {
      return;
    }
    void this.#apiClient
      .unregisterTab(this.#runtimeObserver.tabId, { keepalive: true })
      .catch(() => {
        // Best-effort unregister on tab close
      });
  };

  constructor(options: PevOverlayAppOptions = {}) {
    this.#win = options.win ?? window;
    this.#doc = options.doc ?? this.#win.document;
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 1_500;
    const hmrTimeoutMs = options.hmrTimeoutMs ?? 5_000;
    this.#autoConnect = options.autoConnect ?? true;

    if (options.apiClient) {
      this.#apiClient = options.apiClient;
    } else {
      const clientOpts: PevApiClientOptions = {};
      if (options.apiBasePath !== undefined) {
        clientOpts.basePath = options.apiBasePath;
      }
      if (options.fetchImpl !== undefined) {
        clientOpts.fetchImpl = options.fetchImpl;
      }
      this.#apiClient = new PevApiClient(clientOpts);
    }

    this.#runtimeObserver = new RuntimeObserver({
      win: this.#win,
      doc: this.#doc,
      callbacks: {
        onHmrEvent: (hmrEvent) => {
          this.#sessionSync.handleHmrEvent(hmrEvent);
        },
        onRuntimeError: (runtimeEvent) => {
          this.#sessionSync.handleRuntimeError(runtimeEvent);
        },
      },
    });

    this.#crashRescue = new CrashRescueBar({
      doc: this.#doc,
      apiClient: this.#apiClient,
      getActiveChangeId: () => resolveUndoableChangeId(this.#state),
      onUndo: (changeId) => this.performUndo(changeId),
      autoAttachHmrListener: false,
    });

    this.#sessionSync = new OverlaySessionSync({
      win: this.#win,
      apiClient: this.#apiClient,
      runtimeObserver: this.#runtimeObserver,
      crashRescue: this.#crashRescue,
      state: this.#state,
      heartbeatIntervalMs,
      hmrTimeoutMs,
      setConnectionState: (state) => {
        this.#setConnectionState(state);
      },
      setDrawerOpen: (open) => {
        this.setDrawerOpen(open);
      },
      renderDrawer: () => {
        this.#renderDrawer();
      },
    });

    this.#editTransactions = new OverlayEditTransactions({
      apiClient: this.#apiClient,
      runtimeObserver: this.#runtimeObserver,
      crashRescue: this.#crashRescue,
      sessionSync: this.#sessionSync,
      state: this.#state,
      renderDrawer: () => {
        this.#renderDrawer();
      },
      clearActivePreview: () => {
        this.clearActivePreview();
      },
    });
  }

  get apiClient(): PevApiClient {
    return this.#apiClient;
  }

  get runtimeObserver(): RuntimeObserver {
    return this.#runtimeObserver;
  }

  get crashRescue(): CrashRescueBar {
    return this.#crashRescue;
  }

  get tabId(): string {
    return this.#runtimeObserver.tabId;
  }

  get documentId(): string {
    return this.#runtimeObserver.documentId;
  }

  getHostElement(): HTMLElement | null {
    return this.#chrome?.host ?? null;
  }

  getShadowRoot(): ShadowRoot | null {
    return this.#chrome?.shadow ?? null;
  }

  getSelection(): SelectionSnapshot | null {
    return this.#state.selection;
  }

  getVerification(): VerificationEvidence | null {
    return this.#state.verification;
  }

  /**
   * Mounts `<pev-overlay-root>` and `<pev-crash-rescue>` on `document.documentElement`,
   * attaches listeners, and initiates same-origin session bootstrap + heartbeat.
   */
  mount(): void {
    const state = this.#state;
    if (state.mounted) {
      return;
    }
    state.mounted = true;

    // 1. Mount Crash Rescue topbar directly on <html> (sibling of <body>)
    this.#crashRescue.mount();

    // 2. Mount Overlay Shadow DOM shell directly on <html> (sibling of <body>)
    this.#chrome = mountOverlayChrome(this.#doc, state.connectionState, {
      onTogglePick: () => {
        this.setPickMode(!this.#state.pickMode);
      },
      onToggleDrawer: () => {
        this.setDrawerOpen(!this.#state.drawerOpen);
      },
      onCloseDrawer: () => {
        this.setDrawerOpen(false);
      },
    });

    // Start runtime observer & DOM listeners
    this.#runtimeObserver.start();
    this.#win.addEventListener("keydown", this.#onKeyDown);
    this.#doc.addEventListener("pointermove", this.#onPointerMove, true);
    this.#doc.addEventListener("mousemove", this.#onPointerMove, true);
    this.#doc.addEventListener("click", this.#onDocumentClick, true);
    this.#win.addEventListener("pagehide", this.#onPageHide);

    this.#renderDrawer();

    if (this.#autoConnect) {
      state.connectPromise = this.connect();
    }
  }

  /**
   * Returns a promise that settles when initial bootstrap + heartbeat complete.
   */
  async ready(): Promise<void> {
    if (this.#state.connectPromise) {
      await this.#state.connectPromise;
    }
  }

  /**
   * Bootstraps the same-origin session (HttpOnly cookie + private in-memory CSRF token),
   * sends initial tab heartbeat, starts periodic heartbeats, checks for any pending
   * cross-reload verification, and loads recent transaction history.
   */
  async connect(): Promise<void> {
    return this.#sessionSync.connect();
  }

  async refreshJournal(): Promise<TransactionJournalEntry[]> {
    return this.#sessionSync.refreshJournal();
  }

  async syncHeartbeatNow(): Promise<void> {
    return this.#sessionSync.syncHeartbeatNow();
  }

  #setConnectionState(state: ConnectionState): void {
    this.#state.connectionState = state;
    syncConnectionChrome(this.#chrome, state);
    this.#crashRescue.setConnectionStatus(state);
  }

  setPickMode(active: boolean): void {
    this.#state.pickMode = active;
    syncPickModeChrome(this.#chrome, active);
    if (!active) {
      this.#updateHoverHighlight(null);
    }
  }

  setDrawerOpen(open: boolean): void {
    this.#state.drawerOpen = open;
    syncDrawerChrome(this.#chrome, open);
    if (open) {
      this.#renderDrawer();
    }
  }

  #updateHoverHighlight(element: Element | null): void {
    renderHoverHighlight(this.#chrome, element, {
      tabId: this.#runtimeObserver.tabId,
      documentId: this.#runtimeObserver.documentId,
    });
  }

  /**
   * Inspects a live DOM element, submits selection to the daemon, and opens the drawer.
   */
  async selectElement(element: Element): Promise<SelectionSnapshot | null> {
    const state = this.#state;
    this.clearActivePreview();
    state.sharedSourceConfirmed = false;
    state.editError = null;
    state.undoAlert = null;

    const inspected = inspectDomElement(element, {
      tabId: this.#runtimeObserver.tabId,
      documentId: this.#runtimeObserver.documentId,
    });

    if (!inspected) {
      return null;
    }

    state.inspected = inspected;
    this.setDrawerOpen(true);

    try {
      const response = await this.#apiClient.reportSelection({
        anchor: inspected.anchor,
        instance: inspected.instance,
        observedInstances: inspected.observedInstances,
      });
      state.selection = response.selection;
      state.impact = response.impact;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.editError = { message: `Failed to analyze selection: ${message}` };
      // Fall back to safe read-only capability so user can still inspect anchor
      state.selection = {
        anchor: inspected.anchor,
        instance: inspected.instance,
        capability: {
          canPlan: false,
          operations: [],
          scope: inspected.observedInstances > 1 ? "shared_source" : "unknown",
          observedInstances: inspected.observedInstances,
          staticReferrers: null,
          reason: message,
        },
        selectedAt: new Date().toISOString(),
      };
      state.impact = null;
    }

    this.#renderDrawer();
    return state.selection;
  }

  clearActivePreview(): void {
    const state = this.#state;
    if (state.activePreview) {
      state.activePreview.restore();
      state.activePreview = null;
    }
    state.isApproximatePreviewActive = false;
    state.styleDragDirty = false;
  }

  setVerificationEvidence(evidence: VerificationEvidence): void {
    this.#state.verification = evidence;
    this.#state.activeChangeId = evidence.changeId;
    this.#crashRescue.setActiveChangeId(evidence.changeId);
    this.#renderDrawer();
  }

  async commitEdit(payload: EditOperationPayload): Promise<boolean> {
    return this.#editTransactions.commitEdit(payload);
  }

  async performUndo(changeId: string): Promise<UndoResult> {
    return this.#editTransactions.performUndo(changeId);
  }

  #renderDrawer(): void {
    const body = this.#chrome?.drawerBodyEl;
    if (!body) {
      return;
    }
    body.textContent = "";

    const context: OverlayDrawerContext = {
      doc: this.#doc,
      state: this.#state,
      actions: this.#drawerActions,
    };
    for (const section of renderDrawerSections(context)) {
      body.appendChild(section);
    }
  }

  destroy(): void {
    if (!this.#state.mounted) {
      return;
    }
    this.#state.mounted = false;

    this.clearActivePreview();
    this.#sessionSync.dispose();

    this.#win.removeEventListener("keydown", this.#onKeyDown);
    this.#doc.removeEventListener("pointermove", this.#onPointerMove, true);
    this.#doc.removeEventListener("mousemove", this.#onPointerMove, true);
    this.#doc.removeEventListener("click", this.#onDocumentClick, true);
    this.#win.removeEventListener("pagehide", this.#onPageHide);

    this.#runtimeObserver.destroy();
    this.#crashRescue.destroy();
    this.#apiClient.resetSession();

    const chrome = this.#chrome;
    if (chrome?.host.parentNode) {
      chrome.host.parentNode.removeChild(chrome.host);
    }
    this.#chrome = null;
  }
}
