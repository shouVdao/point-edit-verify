import type {
  EditOperationPayload,
  HmrBridgeEvent,
  ResponsiveIntent,
  SelectionSnapshot,
  StaticImpactReport,
  TransactionJournalEntry,
  UndoResult,
  VerificationEvidence,
  VerificationStatus,
} from "@pev/protocol";
import {
  PevApiClient,
  type FetchLike,
  type PevApiClientOptions,
} from "./api-client.js";
import {
  APPROXIMATE_PREVIEW_LABEL,
  applyInlineStylePreview,
  applyTailwindClassPreview,
  type PreviewSessionHandle,
} from "./approx-preview.js";
import { CrashRescueBar, type ConnectionState } from "./crash-rescue.js";
import {
  PEV_OVERLAY_TAG,
  PEV_UI_ATTR,
  findInspectableElement,
  inspectDomElement,
  type InspectedElementResult,
} from "./inspector.js";
import { RuntimeObserver } from "./runtime-observer.js";

export const CHECKS_PASSED_HONESTY_NOTICE =
  "Runtime checks passed (visual & requirement check still requires human confirmation)";

export const HANDOFF_AGENT_MESSAGE =
  "Handoff to External Agent via pev mcp";

export interface PevOverlayAppOptions {
  win?: Window;
  doc?: Document;
  apiBasePath?: string;
  fetchImpl?: FetchLike;
  apiClient?: PevApiClient;
  /** Interval in ms between tab heartbeat calls. Set 0 to disable periodic timer. Defaults to 10000. */
  heartbeatIntervalMs?: number;
  /** Deadline in ms before reporting `hmr_timeout` if no HMR update arrives. Defaults to 5000. */
  hmrTimeoutMs?: number;
  /** Whether to automatically run bootstrap + initial heartbeat on mount(). Defaults to true. */
  autoConnect?: boolean;
}

interface StylePropertyConfig {
  label: string;
  min: number;
  max: number;
  step: number;
  unit: string;
  defaultNumeric: number;
  supportsSlider: boolean;
}

const STYLE_PROPERTY_CONFIGS: Readonly<Record<string, StylePropertyConfig>> = {
  padding: {
    label: "padding",
    min: 0,
    max: 64,
    step: 1,
    unit: "px",
    defaultNumeric: 12,
    supportsSlider: true,
  },
  fontSize: {
    label: "fontSize",
    min: 10,
    max: 48,
    step: 1,
    unit: "px",
    defaultNumeric: 16,
    supportsSlider: true,
  },
  opacity: {
    label: "opacity",
    min: 0,
    max: 1,
    step: 0.05,
    unit: "",
    defaultNumeric: 1,
    supportsSlider: true,
  },
  borderRadius: {
    label: "borderRadius",
    min: 0,
    max: 32,
    step: 1,
    unit: "px",
    defaultNumeric: 6,
    supportsSlider: true,
  },
  margin: {
    label: "margin",
    min: 0,
    max: 64,
    step: 1,
    unit: "px",
    defaultNumeric: 0,
    supportsSlider: true,
  },
  gap: {
    label: "gap",
    min: 0,
    max: 48,
    step: 1,
    unit: "px",
    defaultNumeric: 8,
    supportsSlider: true,
  },
  color: {
    label: "color",
    min: 0,
    max: 0,
    step: 1,
    unit: "",
    defaultNumeric: 0,
    supportsSlider: false,
  },
  backgroundColor: {
    label: "backgroundColor",
    min: 0,
    max: 0,
    step: 1,
    unit: "",
    defaultNumeric: 0,
    supportsSlider: false,
  },
};

const VERIFICATION_STATUS_META: Readonly<
  Record<VerificationStatus, { label: string; tone: string }>
> = {
  no_browser_connected: { label: "No Browser Connected", tone: "neutral" },
  multiple_tabs: { label: "Multiple Tabs Connected", tone: "warn" },
  waiting_for_runtime: { label: "Waiting for Runtime", tone: "info" },
  hmr_timeout: { label: "HMR Timeout", tone: "warn" },
  applied_unverified: { label: "Applied (Unverified)", tone: "warn" },
  regression_detected: { label: "Regression Detected", tone: "danger" },
  checks_passed: { label: "Checks Passed", tone: "success" },
  inconclusive: { label: "Inconclusive", tone: "warn" },
};

const OVERLAY_STYLES = `
:host {
  all: initial;
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 2147483640;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: #e2e8f0;
  font-size: 13px;
  line-height: 1.45;
}

* {
  box-sizing: border-box;
}

.hover-box {
  position: fixed;
  pointer-events: none;
  border: 2px solid #6366f1;
  background: rgba(99, 102, 241, 0.14);
  border-radius: 4px;
  transition: transform 40ms ease, width 40ms ease, height 40ms ease;
  z-index: 2147483641;
}

.hover-label {
  position: absolute;
  top: -24px;
  left: -2px;
  padding: 2px 7px;
  border-radius: 4px;
  background: #312e81;
  color: #e0e7ff;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
}

.pill {
  position: fixed;
  right: 18px;
  bottom: 18px;
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.94);
  border: 1px solid rgba(148, 163, 184, 0.28);
  box-shadow: 0 12px 32px rgba(2, 6, 23, 0.55);
  backdrop-filter: blur(10px);
  z-index: 2147483645;
}

.conn-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-left: 4px;
  background: #22c55e;
}

.conn-dot[data-connection="disconnected"] {
  background: #f59e0b;
}

.pill-btn {
  appearance: none;
  border: 1px solid rgba(99, 102, 241, 0.45);
  background: rgba(79, 70, 229, 0.22);
  color: #e0e7ff;
  font-size: 12px;
  font-weight: 600;
  padding: 5px 11px;
  border-radius: 999px;
  cursor: pointer;
}

.pill-btn:hover {
  background: rgba(79, 70, 229, 0.38);
}

.pill-btn[aria-pressed="true"] {
  background: #4f46e5;
  color: #ffffff;
  border-color: #818cf8;
}

.pill-btn-secondary {
  border-color: rgba(148, 163, 184, 0.28);
  background: rgba(30, 41, 59, 0.7);
  color: #cbd5e1;
}

.drawer {
  position: fixed;
  top: 16px;
  right: 16px;
  bottom: 68px;
  width: 390px;
  max-width: calc(100vw - 32px);
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  background: rgba(15, 23, 42, 0.96);
  border: 1px solid rgba(148, 163, 184, 0.24);
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(2, 6, 23, 0.65);
  overflow: hidden;
  z-index: 2147483644;
}

.drawer[hidden] {
  display: none !important;
}

.drawer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
  background: rgba(30, 41, 59, 0.55);
}

.drawer-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  font-size: 13px;
  color: #f8fafc;
}

.drawer-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.card {
  border: 1px solid rgba(148, 163, 184, 0.18);
  background: rgba(30, 41, 59, 0.45);
  border-radius: 9px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.card-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #94a3b8;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  background: rgba(51, 65, 85, 0.8);
  color: #e2e8f0;
  border: 1px solid rgba(148, 163, 184, 0.25);
}

.badge[data-tone="success"] {
  background: rgba(16, 185, 129, 0.18);
  border-color: rgba(52, 211, 153, 0.45);
  color: #a7f3d0;
}

.badge[data-tone="warn"] {
  background: rgba(245, 158, 11, 0.18);
  border-color: rgba(251, 191, 36, 0.45);
  color: #fde68a;
}

.badge[data-tone="danger"] {
  background: rgba(239, 68, 68, 0.2);
  border-color: rgba(248, 113, 113, 0.5);
  color: #fecaca;
}

.badge[data-tone="info"] {
  background: rgba(99, 102, 241, 0.2);
  border-color: rgba(129, 140, 248, 0.5);
  color: #c7d2fe;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  word-break: break-all;
  color: #cbd5e1;
}

.metrics-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.metric-box {
  padding: 8px;
  border-radius: 7px;
  background: rgba(15, 23, 42, 0.65);
  border: 1px solid rgba(148, 163, 184, 0.16);
}

.metric-label {
  font-size: 10.5px;
  color: #94a3b8;
}

.metric-value {
  margin-top: 2px;
  font-size: 13px;
  font-weight: 700;
  color: #f8fafc;
}

.gate-banner {
  padding: 10px;
  border-radius: 8px;
  background: rgba(245, 158, 11, 0.15);
  border: 1px solid rgba(251, 191, 36, 0.55);
  color: #fef3c7;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.gate-checkbox {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  cursor: pointer;
}

.handoff-box {
  padding: 10px;
  border-radius: 8px;
  background: rgba(99, 102, 241, 0.14);
  border: 1px solid rgba(129, 140, 248, 0.45);
  color: #e0e7ff;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.approx-banner {
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(245, 158, 11, 0.18);
  border: 1px solid rgba(251, 191, 36, 0.55);
  color: #fde68a;
  font-size: 11.5px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.field-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.label {
  font-size: 11px;
  color: #94a3b8;
  font-weight: 600;
}

input[type="text"],
select {
  width: 100%;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid rgba(148, 163, 184, 0.3);
  background: rgba(15, 23, 42, 0.85);
  color: #f8fafc;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

input[type="range"] {
  width: 100%;
  accent-color: #6366f1;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.chip {
  appearance: none;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(15, 23, 42, 0.8);
  color: #cbd5e1;
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  cursor: pointer;
}

.chip:hover {
  border-color: #818cf8;
  color: #ffffff;
}

.btn-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}

.btn {
  appearance: none;
  border: 1px solid rgba(129, 140, 248, 0.5);
  background: #4f46e5;
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  padding: 6px 11px;
  border-radius: 6px;
  cursor: pointer;
}

.btn:hover:not(:disabled) {
  background: #4338ca;
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn-ghost {
  background: rgba(30, 41, 59, 0.85);
  border-color: rgba(148, 163, 184, 0.32);
  color: #e2e8f0;
}

.btn-ghost:hover:not(:disabled) {
  background: rgba(51, 65, 85, 0.9);
}

.btn-danger {
  background: rgba(220, 38, 38, 0.22);
  border-color: rgba(248, 113, 113, 0.55);
  color: #fecaca;
}

.btn-danger:hover:not(:disabled) {
  background: rgba(220, 38, 38, 0.38);
}

.alert {
  padding: 8px 10px;
  border-radius: 7px;
  font-size: 12px;
  border: 1px solid rgba(248, 113, 113, 0.5);
  background: rgba(127, 29, 29, 0.35);
  color: #fecaca;
}

.alert[data-kind="conflict"] {
  border-color: rgba(251, 191, 36, 0.6);
  background: rgba(120, 53, 15, 0.4);
  color: #fde68a;
}

.honesty-note {
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(16, 185, 129, 0.14);
  border: 1px solid rgba(52, 211, 153, 0.4);
  color: #a7f3d0;
  font-size: 11.5px;
}

.ev-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ev-item {
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.18);
  font-size: 11.5px;
}

.ev-item[data-kind="error"] {
  border-color: rgba(248, 113, 113, 0.45);
  color: #fecaca;
}

.ev-item[data-kind="layout"] {
  border-color: rgba(251, 191, 36, 0.45);
  color: #fde68a;
}

.journal-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 8px;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.18);
}

.journal-info {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.empty-muted {
  font-size: 12px;
  color: #94a3b8;
}
`;

let changeSeq = 0;

function nextChangeId(): string {
  changeSeq += 1;
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.randomUUID === "function") {
    return `chg_${webCrypto.randomUUID().slice(0, 12)}`;
  }
  return `chg_${Date.now().toString(36)}_${changeSeq}`;
}

function parseNumericStyleValue(raw: string, fallback: number): number {
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Point. Edit. Verify. browser overlay application shell.
 *
 * Mounts `<pev-overlay-root>` and `<pev-crash-rescue popover="manual">`
 * directly on `document.documentElement` as siblings of `document.body` so host
 * app crashes or CSS resets cannot break inspection, verification, or L1 Undo.
 */
export class PevOverlayApp {
  readonly #win: Window;
  readonly #doc: Document;
  readonly #apiClient: PevApiClient;
  readonly #runtimeObserver: RuntimeObserver;
  readonly #crashRescue: CrashRescueBar;
  readonly #heartbeatIntervalMs: number;
  readonly #hmrTimeoutMs: number;
  readonly #autoConnect: boolean;

  #host: HTMLElement | null = null;
  #shadow: ShadowRoot | null = null;

  // Core UI references inside Shadow DOM
  #hoverBoxEl: HTMLElement | null = null;
  #hoverLabelEl: HTMLElement | null = null;
  #pickBtn: HTMLButtonElement | null = null;
  #drawerToggleBtn: HTMLButtonElement | null = null;
  #connDotEl: HTMLElement | null = null;
  #drawerEl: HTMLElement | null = null;
  #drawerBodyEl: HTMLElement | null = null;

  // Interactive state
  #mounted = false;
  #pickMode = false;
  #drawerOpen = false;
  #connectionState: ConnectionState = "connected";

  #inspected: InspectedElementResult | null = null;
  #selection: SelectionSnapshot | null = null;
  #impact: StaticImpactReport | null = null;
  #sharedSourceConfirmed = false;

  #activePreview: PreviewSessionHandle | null = null;
  #isApproximatePreviewActive = false;

  // Drag state (ensures zero API calls during drag and exactly ONE commit on release)
  #styleDragDirty = false;
  #styleDragProperty = "padding";
  #styleDragValue = "12px";

  // Active transaction / verification / journal state (stored oldest-first to match FileJournalStore.list())
  #activeChangeId: string | null = null;
  #verification: VerificationEvidence | null = null;
  #journalEntries: TransactionJournalEntry[] = [];
  #editError: { message: string; handoffRecommended?: boolean } | null = null;
  #undoAlert: { kind: "conflict" | "error" | "success"; message: string } | null = null;

  // Timers
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #hmrTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  #connectPromise: Promise<void> | null = null;

  readonly #onKeyDown = (event: KeyboardEvent): void => {
    if (event.altKey && event.shiftKey && event.key.toLowerCase() === "p") {
      event.preventDefault();
      this.setPickMode(!this.#pickMode);
      return;
    }
    if (event.key === "Escape") {
      if (this.#pickMode) {
        this.setPickMode(false);
      } else if (this.#drawerOpen) {
        this.setDrawerOpen(false);
      }
    }
  };

  readonly #onPointerMove = (event: Event): void => {
    if (!this.#pickMode) {
      return;
    }
    const inspectable = findInspectableElement(event.target);
    this.#updateHoverHighlight(inspectable);
  };

  readonly #onDocumentClick = (event: MouseEvent): void => {
    if (!this.#pickMode) {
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
    void this.#apiClient
      .unregisterTab(this.#runtimeObserver.tabId, { keepalive: true })
      .catch(() => {
        // Best-effort unregister on tab close
      });
  };

  constructor(options: PevOverlayAppOptions = {}) {
    this.#win = options.win ?? window;
    this.#doc = options.doc ?? this.#win.document;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;
    this.#hmrTimeoutMs = options.hmrTimeoutMs ?? 5_000;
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
          this.#handleHmrEvent(hmrEvent);
        },
      },
    });

    this.#crashRescue = new CrashRescueBar({
      doc: this.#doc,
      apiClient: this.#apiClient,
      getActiveChangeId: () => this.#resolveUndoableChangeId(),
      onUndo: (changeId) => this.performUndo(changeId),
      autoAttachHmrListener: false,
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
    return this.#host;
  }

  getShadowRoot(): ShadowRoot | null {
    return this.#shadow;
  }

  getSelection(): SelectionSnapshot | null {
    return this.#selection;
  }

  getVerification(): VerificationEvidence | null {
    return this.#verification;
  }

  /**
   * Mounts `<pev-overlay-root>` and `<pev-crash-rescue>` on `document.documentElement`,
   * attaches listeners, and initiates same-origin session bootstrap + heartbeat.
   */
  mount(): void {
    if (this.#mounted) {
      return;
    }
    this.#mounted = true;

    // 1. Mount Crash Rescue topbar directly on <html> (sibling of <body>)
    this.#crashRescue.mount();

    // 2. Mount Overlay Shadow DOM shell directly on <html> (sibling of <body>)
    const host = this.#doc.createElement(PEV_OVERLAY_TAG);
    host.setAttribute(PEV_UI_ATTR, "true");
    const shadow = host.attachShadow({ mode: "open" });

    const styleEl = this.#doc.createElement("style");
    styleEl.textContent = OVERLAY_STYLES;
    shadow.appendChild(styleEl);

    // Hover highlight box
    const hoverBox = this.#doc.createElement("div");
    hoverBox.className = "hover-box";
    hoverBox.dataset.pevRole = "hover-box";
    hoverBox.hidden = true;
    const hoverLabel = this.#doc.createElement("div");
    hoverLabel.className = "hover-label";
    hoverBox.appendChild(hoverLabel);
    shadow.appendChild(hoverBox);

    // Floating dock pill
    const pill = this.#doc.createElement("div");
    pill.className = "pill";
    pill.dataset.pevRole = "floating-pill";

    const connDot = this.#doc.createElement("span");
    connDot.className = "conn-dot";
    connDot.dataset.connection = this.#connectionState;
    connDot.title = "Point. Edit. Verify. HMR connection status";

    const pickBtn = this.#doc.createElement("button");
    pickBtn.type = "button";
    pickBtn.className = "pill-btn";
    pickBtn.dataset.pevAction = "toggle-pick";
    pickBtn.setAttribute("aria-pressed", "false");
    pickBtn.textContent = "Point. Edit. Verify. • Pick";
    pickBtn.addEventListener("click", () => {
      this.setPickMode(!this.#pickMode);
    });

    const drawerBtn = this.#doc.createElement("button");
    drawerBtn.type = "button";
    drawerBtn.className = "pill-btn pill-btn-secondary";
    drawerBtn.dataset.pevAction = "toggle-drawer";
    drawerBtn.textContent = "Drawer";
    drawerBtn.addEventListener("click", () => {
      this.setDrawerOpen(!this.#drawerOpen);
    });

    pill.appendChild(connDot);
    pill.appendChild(pickBtn);
    pill.appendChild(drawerBtn);
    shadow.appendChild(pill);

    // Main interaction drawer
    const drawer = this.#doc.createElement("aside");
    drawer.className = "drawer";
    drawer.dataset.pevRole = "drawer";
    drawer.hidden = true;

    const drawerHeader = this.#doc.createElement("div");
    drawerHeader.className = "drawer-header";

    const titleWrap = this.#doc.createElement("div");
    titleWrap.className = "drawer-title";
    titleWrap.textContent = "Point. Edit. Verify. Inspector";

    const closeBtn = this.#doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-ghost";
    closeBtn.dataset.pevAction = "close-drawer";
    closeBtn.textContent = "Close";
    closeBtn.addEventListener("click", () => {
      this.setDrawerOpen(false);
    });

    drawerHeader.appendChild(titleWrap);
    drawerHeader.appendChild(closeBtn);

    const drawerBody = this.#doc.createElement("div");
    drawerBody.className = "drawer-body";

    drawer.appendChild(drawerHeader);
    drawer.appendChild(drawerBody);
    shadow.appendChild(drawer);

    this.#doc.documentElement.appendChild(host);

    this.#host = host;
    this.#shadow = shadow;
    this.#hoverBoxEl = hoverBox;
    this.#hoverLabelEl = hoverLabel;
    this.#pickBtn = pickBtn;
    this.#drawerToggleBtn = drawerBtn;
    this.#connDotEl = connDot;
    this.#drawerEl = drawer;
    this.#drawerBodyEl = drawerBody;

    // Start runtime observer & DOM listeners
    this.#runtimeObserver.start();
    this.#win.addEventListener("keydown", this.#onKeyDown);
    this.#doc.addEventListener("pointermove", this.#onPointerMove, true);
    this.#doc.addEventListener("mousemove", this.#onPointerMove, true);
    this.#doc.addEventListener("click", this.#onDocumentClick, true);
    this.#win.addEventListener("pagehide", this.#onPageHide);

    this.#renderDrawer();

    if (this.#autoConnect) {
      this.#connectPromise = this.connect();
    }
  }

  /**
   * Returns a promise that settles when initial bootstrap + heartbeat complete.
   */
  async ready(): Promise<void> {
    if (this.#connectPromise) {
      await this.#connectPromise;
    }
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

      if (this.#heartbeatIntervalMs > 0 && !this.#heartbeatTimer) {
        this.#heartbeatTimer = setInterval(() => {
          void this.#sendHeartbeat().catch(() => {
            // Transient heartbeat error will retry next cycle
          });
        }, this.#heartbeatIntervalMs);
      }

      // Handle cross-full-reload pending verification honestly
      const pendingReload = this.#runtimeObserver.consumePendingCrossReload();
      if (pendingReload) {
        this.#activeChangeId = pendingReload.changeId;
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
          this.#verification = verified.evidence;
          this.setDrawerOpen(true);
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

  #setConnectionState(state: ConnectionState): void {
    this.#connectionState = state;
    if (this.#connDotEl) {
      this.#connDotEl.dataset.connection = state;
    }
    this.#crashRescue.setConnectionStatus(state);
  }

  setPickMode(active: boolean): void {
    this.#pickMode = active;
    if (this.#pickBtn) {
      this.#pickBtn.setAttribute("aria-pressed", active ? "true" : "false");
      this.#pickBtn.textContent = active ? "Picking… (Esc)" : "Point. Edit. Verify. • Pick";
    }
    if (!active) {
      this.#updateHoverHighlight(null);
    }
  }

  setDrawerOpen(open: boolean): void {
    this.#drawerOpen = open;
    if (this.#drawerEl) {
      this.#drawerEl.hidden = !open;
    }
    if (this.#drawerToggleBtn) {
      this.#drawerToggleBtn.setAttribute("aria-pressed", open ? "true" : "false");
    }
    if (open) {
      this.#renderDrawer();
    }
  }

  #updateHoverHighlight(element: Element | null): void {
    if (!this.#hoverBoxEl || !this.#hoverLabelEl) {
      return;
    }
    if (!element) {
      this.#hoverBoxEl.hidden = true;
      return;
    }
    const rect = element.getBoundingClientRect();
    this.#hoverBoxEl.hidden = false;
    this.#hoverBoxEl.style.left = `${rect.left}px`;
    this.#hoverBoxEl.style.top = `${rect.top}px`;
    this.#hoverBoxEl.style.width = `${Math.max(rect.width, 4)}px`;
    this.#hoverBoxEl.style.height = `${Math.max(rect.height, 4)}px`;

    const inspected = inspectDomElement(element, {
      tabId: this.#runtimeObserver.tabId,
      documentId: this.#runtimeObserver.documentId,
    });
    if (inspected) {
      const owner = inspected.instance.ownerChain[0]?.component;
      const parts = [
        `<${inspected.tagName}>`,
        owner ? owner : null,
        `${inspected.observedInstances} inst`,
      ].filter((p): p is string => Boolean(p));
      this.#hoverLabelEl.textContent = parts.join(" • ");
    } else {
      this.#hoverLabelEl.textContent = `<${element.tagName.toLowerCase()}>`;
    }
  }

  /**
   * Inspects a live DOM element, submits selection to the daemon, and opens the drawer.
   */
  async selectElement(element: Element): Promise<SelectionSnapshot | null> {
    this.clearActivePreview();
    this.#sharedSourceConfirmed = false;
    this.#editError = null;
    this.#undoAlert = null;

    const inspected = inspectDomElement(element, {
      tabId: this.#runtimeObserver.tabId,
      documentId: this.#runtimeObserver.documentId,
    });

    if (!inspected) {
      return null;
    }

    this.#inspected = inspected;
    this.setDrawerOpen(true);

    try {
      const response = await this.#apiClient.reportSelection({
        anchor: inspected.anchor,
        instance: inspected.instance,
        observedInstances: inspected.observedInstances,
      });
      this.#selection = response.selection;
      this.#impact = response.impact;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#editError = { message: `Failed to analyze selection: ${message}` };
      // Fall back to safe read-only capability so user can still inspect anchor
      this.#selection = {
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
      this.#impact = null;
    }

    this.#renderDrawer();
    return this.#selection;
  }

  clearActivePreview(): void {
    if (this.#activePreview) {
      this.#activePreview.restore();
      this.#activePreview = null;
    }
    this.#isApproximatePreviewActive = false;
    this.#styleDragDirty = false;
  }

  setVerificationEvidence(evidence: VerificationEvidence): void {
    this.#verification = evidence;
    this.#activeChangeId = evidence.changeId;
    this.#crashRescue.setActiveChangeId(evidence.changeId);
    this.#renderDrawer();
  }

  async refreshJournal(): Promise<TransactionJournalEntry[]> {
    const res = await this.#apiClient.getJournal();
    // Keep internal storage oldest-first (matching FileJournalStore.list())
    // so reverse scans in #resolveUndoableChangeId() always find the newest entry.
    this.#journalEntries = [...res.entries];
    this.#crashRescue.setActiveChangeId(this.#resolveUndoableChangeId());
    this.#renderDrawer();
    return this.#journalEntries;
  }

  #resolveUndoableChangeId(): string | null {
    if (this.#activeChangeId) {
      const activeEntry = this.#journalEntries.find(
        (entry) => entry.changeId === this.#activeChangeId
      );
      if (!activeEntry || activeEntry.status === "committed") {
        return this.#activeChangeId;
      }
    }
    for (let i = this.#journalEntries.length - 1; i >= 0; i -= 1) {
      const entry = this.#journalEntries[i];
      if (entry && entry.status === "committed") {
        return entry.changeId;
      }
    }
    return null;
  }

  #requiresSharedSourceConfirmation(): boolean {
    if (!this.#selection) {
      return false;
    }
    return (
      this.#selection.capability.scope === "shared_source" ||
      this.#selection.capability.observedInstances > 1
    );
  }

  #isSharedSourceGateBlocked(): boolean {
    return this.#requiresSharedSourceConfirmation() && !this.#sharedSourceConfirmed;
  }

  /**
   * Executes ONE deterministic EditPlan creation + Apply transaction with pre-edit
   * RuntimeBaseline capture and post-apply HMR verification tracking.
   */
  async commitEdit(payload: EditOperationPayload): Promise<boolean> {
    if (!this.#selection || !this.#inspected) {
      return false;
    }

    if (!this.#selection.capability.canPlan) {
      this.#editError = {
        message:
          this.#selection.capability.reason ||
          "Selected node is not eligible for deterministic fast-path edits.",
        handoffRecommended: true,
      };
      this.#renderDrawer();
      return false;
    }

    // Hard UI + API gate: never call /__pev/api/plan for shared_source until confirmed
    if (this.#isSharedSourceGateBlocked()) {
      const count = this.#selection.capability.observedInstances;
      this.#editError = {
        message: `修改共享源码，将影响当前观察到的 ${count} 个实例 — 请先勾选确认后再提交。`,
      };
      this.#renderDrawer();
      return false;
    }

    // Restore local approximate preview before disk write so post-HMR DOM is authoritative
    this.clearActivePreview();
    this.#editError = null;
    this.#undoAlert = null;

    const changeId = nextChangeId();

    try {
      const planResult = await this.#apiClient.createPlan({
        changeId,
        anchor: this.#selection.anchor,
        observedInstances: this.#selection.capability.observedInstances,
        ...(this.#requiresSharedSourceConfirmation()
          ? { confirmSharedSource: true }
          : {}),
        payload,
      });

      if (!planResult.ok) {
        this.#editError = {
          message: `${planResult.code}: ${planResult.message}`,
          handoffRecommended: planResult.handoffToAgentRecommended,
        };
        this.#renderDrawer();
        return false;
      }

      if (planResult.relocatedAnchor) {
        this.#selection = {
          ...this.#selection,
          anchor: planResult.relocatedAnchor,
        };
      }

      // Capture pre-edit baseline immediately before applying to disk
      const baseline = this.#runtimeObserver.captureBaseline({
        changeId: planResult.plan.changeId,
        expectedFiles: [planResult.plan.file],
        targetElement: this.#inspected.element,
      });

      const applyResponse = await this.#apiClient.applyPlan({
        plan: planResult.plan,
        baseline,
      });

      const applied = applyResponse.apply;
      if (!applied.ok) {
        this.#editError = {
          message: `${applied.code}: ${applied.message}`,
        };
        this.#renderDrawer();
        return false;
      }

      this.#activeChangeId = applied.changeId;
      this.#crashRescue.setActiveChangeId(this.#activeChangeId);

      // Update local journal immediately in oldest-first chronological order
      // (matching FileJournalStore.list() so reverse scans always find the newest entry).
      const existingIdx = this.#journalEntries.findIndex(
        (e) => e.changeId === applied.changeId
      );
      if (existingIdx >= 0) {
        this.#journalEntries = this.#journalEntries.map((entry, idx) =>
          idx === existingIdx ? applied.entry : entry
        );
      } else {
        this.#journalEntries = [...this.#journalEntries, applied.entry];
      }

      this.#verification = applyResponse.verification ?? {
        changeId: applied.changeId,
        status: "waiting_for_runtime",
        tabId: this.#runtimeObserver.tabId,
        documentId: this.#runtimeObserver.documentId,
        crossedFullReload: false,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary: "Patch applied on disk; waiting for runtime confirmation from browser.",
        observedAt: new Date().toISOString(),
      };

      this.#startHmrObservationTimeout(applied.changeId);
      this.#renderDrawer();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#editError = { message: `Edit transaction failed: ${message}` };
      this.#renderDrawer();
      return false;
    }
  }

  async performUndo(changeId: string): Promise<UndoResult> {
    this.#clearHmrTimeout();
    this.#undoAlert = null;

    const result = await this.#apiClient.undo(changeId);

    if (result.ok) {
      this.#undoAlert = {
        kind: "success",
        message: `L1 Undo restored ${result.file} (changeId: ${result.changeId}).`,
      };
      this.#journalEntries = this.#journalEntries.map((entry) =>
        entry.changeId === changeId ? { ...entry, status: "reverted" } : entry
      );
      if (this.#activeChangeId === changeId) {
        this.#activeChangeId = null;
      }
      this.#crashRescue.setActiveChangeId(this.#resolveUndoableChangeId());
    } else if (result.code === "CONCURRENT_MODIFICATION_CONFLICT") {
      this.#undoAlert = {
        kind: "conflict",
        message: `CONCURRENT_MODIFICATION_CONFLICT: ${result.message} External disk edits were preserved (no files overwritten).`,
      };
    } else {
      this.#undoAlert = {
        kind: "error",
        message: `${result.code}: ${result.message}`,
      };
    }

    this.#renderDrawer();
    return result;
  }

  #startHmrObservationTimeout(changeId: string): void {
    this.#clearHmrTimeout();
    if (this.#hmrTimeoutMs <= 0) {
      return;
    }
    this.#hmrTimeoutTimer = setTimeout(() => {
      if (this.#activeChangeId !== changeId) {
        return;
      }
      const observation = this.#runtimeObserver.buildObservation({
        changeId,
        updateApplied: false,
        timedOut: true,
        targetElement: this.#inspected?.element ?? null,
      });
      void this.#submitObservation(changeId, observation);
    }, this.#hmrTimeoutMs);
  }

  #clearHmrTimeout(): void {
    if (this.#hmrTimeoutTimer !== null) {
      clearTimeout(this.#hmrTimeoutTimer);
      this.#hmrTimeoutTimer = null;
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
      this.#verification = response.evidence;
      this.#renderDrawer();
    } catch {
      // Non-fatal if daemon is temporarily unreachable
    }
  }

  #handleHmrEvent(event: HmrBridgeEvent): void {
    const activeChangeId =
      this.#activeChangeId ?? this.#runtimeObserver.activeChangeId;

    switch (event.kind) {
      case "compile_error": {
        this.#clearHmrTimeout();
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
            targetElement: this.#inspected?.element ?? null,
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
        this.#clearHmrTimeout();
        this.#crashRescue.handleHmrEvent(event);
        if (activeChangeId) {
          const observation = this.#runtimeObserver.buildObservation({
            changeId: activeChangeId,
            updateApplied: true,
            ...(event.files !== undefined ? { appliedFiles: event.files } : {}),
            targetElement: this.#inspected?.element ?? null,
          });
          void this.#submitObservation(activeChangeId, observation);
        }
        break;
      }
      case "before_full_reload": {
        // Cancel HMR timer cleanly; RuntimeObserver persisted non-sensitive pending-reload marker
        this.#clearHmrTimeout();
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

  #renderDrawer(): void {
    const body = this.#drawerBodyEl;
    if (!body) {
      return;
    }
    body.textContent = "";

    // 1. Selection & Capability section
    body.appendChild(this.#renderSelectionSection());

    // 1b. Matched `.agent/skill` Feature Context & Verifiable Invariants (metadata-only)
    if (
      this.#selection?.featureContext &&
      (this.#selection.featureContext.skills.length > 0 ||
        this.#selection.featureContext.invariants.length > 0)
    ) {
      body.appendChild(this.#renderFeatureContextSection());
    }

    // 2. Fast-path Editors OR Agent Handoff Notice
    if (this.#selection && this.#inspected) {
      if (this.#selection.capability.canPlan) {
        body.appendChild(this.#renderEditorsSection());
      } else {
        body.appendChild(this.#renderHandoffSection());
      }
    }

    // 3. Edit / Undo alerts
    if (this.#editError) {
      const alert = this.#doc.createElement("div");
      alert.className = "alert";
      alert.dataset.pevAlert = "edit-error";
      alert.textContent = this.#editError.handoffRecommended
        ? `${this.#editError.message} — ${HANDOFF_AGENT_MESSAGE}`
        : this.#editError.message;
      body.appendChild(alert);
    }

    if (this.#undoAlert) {
      const alert = this.#doc.createElement("div");
      alert.className = "alert";
      alert.dataset.kind = this.#undoAlert.kind;
      alert.dataset.pevAlert =
        this.#undoAlert.kind === "conflict" ? "undo-conflict" : "undo-status";
      alert.textContent = this.#undoAlert.message;
      body.appendChild(alert);
    }

    // 4. 8-State & Multi-Dimensional Verification Evidence Panel
    body.appendChild(this.#renderVerificationSection());

    // 5. L1 Undo & Transaction History Panel
    body.appendChild(this.#renderJournalSection());
  }

  #renderFeatureContextSection(): HTMLElement {
    const card = this.#doc.createElement("section");
    card.className = "card";
    card.dataset.pevSection = "feature-context";

    const title = this.#doc.createElement("div");
    title.className = "card-title";
    title.textContent = "Matched Feature Context (.agent/skill)";
    card.appendChild(title);

    const ctx = this.#selection?.featureContext;
    if (!ctx) {
      return card;
    }

    if (ctx.skills.length > 0) {
      const list = this.#doc.createElement("div");
      list.style.display = "flex";
      list.style.flexDirection = "column";
      list.style.gap = "6px";
      for (const skill of ctx.skills) {
        const row = this.#doc.createElement("div");
        row.dataset.pevFeatureSkill = skill.path;
        row.style.fontSize = "12px";
        row.style.color = "#e2e8f0";
        const heading = skill.title ? ` — ${skill.title}` : "";
        row.textContent = `${skill.path}${heading} [${skill.matchedBy.join(", ")} · ${skill.source}]`;
        list.appendChild(row);
      }
      card.appendChild(list);
    }

    if (ctx.invariants.length > 0) {
      const invWrap = this.#doc.createElement("div");
      invWrap.style.display = "flex";
      invWrap.style.flexDirection = "column";
      invWrap.style.gap = "4px";
      for (const inv of ctx.invariants) {
        const invEl = this.#doc.createElement("div");
        invEl.dataset.pevInvariant = inv.id;
        invEl.style.fontSize = "11px";
        invEl.style.color = inv.severity === "critical" ? "#fbbf24" : "#cbd5e1";
        invEl.textContent = `[${inv.severity}] ${inv.id}: ${inv.description}`;
        invWrap.appendChild(invEl);
      }
      card.appendChild(invWrap);
    }

    const hint = this.#doc.createElement("div");
    hint.className = "empty-muted";
    hint.style.fontSize = "11px";
    hint.textContent =
      "Metadata only (browser channel). Pull full Skill text via pev_get_feature_context (MCP).";
    card.appendChild(hint);

    return card;
  }

  #renderSelectionSection(): HTMLElement {
    const card = this.#doc.createElement("section");
    card.className = "card";
    card.dataset.pevSection = "selection";

    const title = this.#doc.createElement("div");
    title.className = "card-title";
    title.textContent = "Selection & Source Impact";
    card.appendChild(title);

    if (!this.#selection || !this.#inspected) {
      const empty = this.#doc.createElement("div");
      empty.className = "empty-muted";
      empty.textContent =
        "Click \"Point. Edit. Verify. • Pick\" (or press Alt+Shift+P) to inspect an element on this page.";
      card.appendChild(empty);
      return card;
    }

    const { anchor, instance, capability } = this.#selection;

    const badges = this.#doc.createElement("div");
    badges.className = "badges";

    const tagBadge = this.#doc.createElement("span");
    tagBadge.className = "badge";
    tagBadge.dataset.pevRole = "selected-tag";
    tagBadge.textContent = `<${this.#inspected.tagName}>`;

    const fwBadge = this.#doc.createElement("span");
    fwBadge.className = "badge";
    fwBadge.textContent = anchor.framework;

    const confBadge = this.#doc.createElement("span");
    confBadge.className = "badge";
    confBadge.dataset.pevRole = "confidence-badge";
    confBadge.dataset.tone =
      anchor.confidence === "exact_ast" ? "success" : "warn";
    confBadge.textContent = anchor.confidence;

    badges.appendChild(tagBadge);
    badges.appendChild(fwBadge);
    badges.appendChild(confBadge);
    card.appendChild(badges);

    // Owner chain breadcrumb
    if (instance.ownerChain.length > 0) {
      const chainEl = this.#doc.createElement("div");
      chainEl.className = "mono";
      chainEl.dataset.pevRole = "owner-chain";
      chainEl.textContent = `Components: ${instance.ownerChain
        .map((f) => f.component)
        .join(" › ")}`;
      card.appendChild(chainEl);
    }

    // File + UTF-16 range
    const locEl = this.#doc.createElement("div");
    locEl.className = "mono";
    locEl.dataset.pevRole = "source-location";
    locEl.textContent = `${anchor.file} [${anchor.range[0]}, ${anchor.range[1]})`;
    card.appendChild(locEl);

    // STRICT SEPARATION: Observed page instances vs Static import referrers
    const metricsGrid = this.#doc.createElement("div");
    metricsGrid.className = "metrics-grid";

    const observedBox = this.#doc.createElement("div");
    observedBox.className = "metric-box";
    observedBox.dataset.pevMetric = "observed-instances";
    const obsLabel = this.#doc.createElement("div");
    obsLabel.className = "metric-label";
    obsLabel.textContent = "Observed instances (this page)";
    const obsVal = this.#doc.createElement("div");
    obsVal.className = "metric-value";
    obsVal.textContent = `Observed instances (this page): ${capability.observedInstances}`;
    observedBox.appendChild(obsLabel);
    observedBox.appendChild(obsVal);

    const staticBox = this.#doc.createElement("div");
    staticBox.className = "metric-box";
    staticBox.dataset.pevMetric = "static-referrers";
    const staticLabel = this.#doc.createElement("div");
    staticLabel.className = "metric-label";
    staticLabel.textContent = "Static import referrers";
    const staticVal = this.#doc.createElement("div");
    staticVal.className = "metric-value";
    const staticCount =
      this.#impact?.count ?? capability.staticReferrers;
    staticVal.textContent =
      staticCount === null
        ? "Static import referrers: N/A"
        : `Static import referrers: ${staticCount} files`;
    staticBox.appendChild(staticLabel);
    staticBox.appendChild(staticVal);

    metricsGrid.appendChild(observedBox);
    metricsGrid.appendChild(staticBox);
    card.appendChild(metricsGrid);

    if (this.#impact && this.#impact.referrers.length > 0) {
      const refList = this.#doc.createElement("div");
      refList.className = "mono";
      refList.dataset.pevRole = "static-referrer-files";
      refList.textContent = `Importers: ${this.#impact.referrers.join(", ")}`;
      card.appendChild(refList);
    }

    // Shared-Source Confirmation Gate
    if (this.#requiresSharedSourceConfirmation()) {
      const gate = this.#doc.createElement("div");
      gate.className = "gate-banner";
      gate.dataset.pevSection = "shared-source-gate";

      const warnText = this.#doc.createElement("div");
      warnText.dataset.pevRole = "shared-source-warning";
      warnText.textContent = `修改共享源码，将影响当前观察到的 ${capability.observedInstances} 个实例`;

      const label = this.#doc.createElement("label");
      label.className = "gate-checkbox";

      const checkbox = this.#doc.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = this.#sharedSourceConfirmed;
      checkbox.dataset.pevInput = "confirm-shared-source";
      checkbox.addEventListener("change", () => {
        this.#sharedSourceConfirmed = checkbox.checked;
        this.#editError = null;
        this.#renderDrawer();
      });

      const cbText = this.#doc.createElement("span");
      cbText.textContent = `Confirm editing shared source affecting ${capability.observedInstances} observed instances`;

      label.appendChild(checkbox);
      label.appendChild(cbText);

      gate.appendChild(warnText);
      gate.appendChild(label);
      card.appendChild(gate);
    }

    return card;
  }

  #renderHandoffSection(): HTMLElement {
    const box = this.#doc.createElement("section");
    box.className = "handoff-box";
    box.dataset.pevSection = "agent-handoff";

    const title = this.#doc.createElement("strong");
    title.textContent = HANDOFF_AGENT_MESSAGE;

    const reason = this.#doc.createElement("div");
    reason.dataset.pevRole = "handoff-reason";
    reason.textContent =
      this.#selection?.capability.reason ||
      "Fast-path editing is disabled for this node (dynamic expression, low confidence, or locator-only framework).";

    const meta = this.#doc.createElement("div");
    meta.className = "mono";
    if (this.#selection) {
      meta.textContent = `sourceId=${this.#selection.anchor.sourceId} • file=${this.#selection.anchor.file}`;
    }

    box.appendChild(title);
    box.appendChild(reason);
    box.appendChild(meta);
    return box;
  }

  #renderEditorsSection(): HTMLElement {
    const container = this.#doc.createElement("section");
    container.className = "card";
    container.dataset.pevSection = "editors";

    const title = this.#doc.createElement("div");
    title.className = "card-title";
    title.textContent = "Fast-Path Editors";
    container.appendChild(title);

    // Approximate Preview Badge (always mounted, shown when approximate preview is active)
    const approxBanner = this.#doc.createElement("div");
    approxBanner.className = "approx-banner";
    approxBanner.dataset.pevBadge = "approximate-preview";
    approxBanner.hidden = !this.#isApproximatePreviewActive;

    const approxText = this.#doc.createElement("span");
    approxText.textContent = APPROXIMATE_PREVIEW_LABEL;

    const resetPreviewBtn = this.#doc.createElement("button");
    resetPreviewBtn.type = "button";
    resetPreviewBtn.className = "btn btn-ghost";
    resetPreviewBtn.dataset.pevAction = "reset-preview";
    resetPreviewBtn.textContent = "Reset";
    resetPreviewBtn.addEventListener("click", () => {
      this.clearActivePreview();
      this.#renderDrawer();
    });

    approxBanner.appendChild(approxText);
    approxBanner.appendChild(resetPreviewBtn);
    container.appendChild(approxBanner);

    const ops = this.#selection?.capability.operations ?? [];
    const gateBlocked = this.#isSharedSourceGateBlocked();

    if (ops.includes("replace_class_token")) {
      container.appendChild(
        this.#renderTailwindEditor(gateBlocked, approxBanner)
      );
    }

    if (ops.includes("replace_style_property")) {
      container.appendChild(
        this.#renderStyleEditor(gateBlocked, approxBanner)
      );
    }

    if (ops.includes("replace_text")) {
      container.appendChild(this.#renderTextEditor(gateBlocked));
    }

    return container;
  }

  #renderTailwindEditor(
    gateBlocked: boolean,
    approxBanner: HTMLElement
  ): HTMLElement {
    const wrap = this.#doc.createElement("div");
    wrap.className = "field-row";
    wrap.dataset.pevEditor = "tailwind";

    const heading = this.#doc.createElement("div");
    heading.className = "label";
    heading.textContent = "Tailwind Class Editor";
    wrap.appendChild(heading);

    const prevInput = this.#doc.createElement("input");
    prevInput.type = "text";
    prevInput.placeholder = "Previous token (optional, e.g. p-4)";
    prevInput.dataset.pevInput = "class-prev";

    const nextInput = this.#doc.createElement("input");
    nextInput.type = "text";
    nextInput.placeholder = "Next token (e.g. p-6 or bg-emerald-600)";
    nextInput.dataset.pevInput = "class-next";

    // Current class tokens as clickable chips
    if (this.#inspected && this.#inspected.classTokens.length > 0) {
      const chips = this.#doc.createElement("div");
      chips.className = "chips";
      for (const token of this.#inspected.classTokens) {
        const chip = this.#doc.createElement("button");
        chip.type = "button";
        chip.className = "chip";
        chip.textContent = token;
        chip.addEventListener("click", () => {
          prevInput.value = token;
        });
        chips.appendChild(chip);
      }
      wrap.appendChild(chips);
    }

    const tokenGrid = this.#doc.createElement("div");
    tokenGrid.className = "field-grid";
    tokenGrid.appendChild(prevInput);
    tokenGrid.appendChild(nextInput);
    wrap.appendChild(tokenGrid);

    // Explicit Responsive Intent & Breakpoint selector (never guessed from viewport!)
    const respGrid = this.#doc.createElement("div");
    respGrid.className = "field-grid";

    const intentSelect = this.#doc.createElement("select");
    intentSelect.dataset.pevInput = "responsive-intent";
    intentSelect.setAttribute("aria-label", "Responsive Intent");
    const intentOptions: Array<{ value: ResponsiveIntent; label: string }> = [
      { value: "base", label: "base (all viewports)" },
      { value: "active_breakpoint", label: "active_breakpoint" },
      { value: "add_breakpoint_override", label: "add_breakpoint_override" },
    ];
    for (const opt of intentOptions) {
      const el = this.#doc.createElement("option");
      el.value = opt.value;
      el.textContent = opt.label;
      intentSelect.appendChild(el);
    }

    const bpSelect = this.#doc.createElement("select");
    bpSelect.dataset.pevInput = "breakpoint-prefix";
    bpSelect.setAttribute("aria-label", "Breakpoint Prefix");
    for (const bp of ["", "sm", "md", "lg", "xl", "2xl"]) {
      const el = this.#doc.createElement("option");
      el.value = bp;
      el.textContent = bp === "" ? "No breakpoint" : `${bp}:`;
      bpSelect.appendChild(el);
    }

    respGrid.appendChild(intentSelect);
    respGrid.appendChild(bpSelect);
    wrap.appendChild(respGrid);

    const btnRow = this.#doc.createElement("div");
    btnRow.className = "btn-row";

    const previewBtn = this.#doc.createElement("button");
    previewBtn.type = "button";
    previewBtn.className = "btn btn-ghost";
    previewBtn.dataset.pevAction = "preview-class";
    previewBtn.textContent = "Preview Class";
    previewBtn.addEventListener("click", () => {
      const nextToken = nextInput.value.trim();
      if (!nextToken || !this.#inspected) {
        return;
      }
      this.clearActivePreview();
      const bp = bpSelect.value.trim();
      const previewToken =
        bp && !nextToken.includes(":") ? `${bp}:${nextToken}` : nextToken;
      const handle = applyTailwindClassPreview(
        this.#inspected.element,
        prevInput.value.trim() || undefined,
        previewToken
      );
      this.#activePreview = handle;
      this.#isApproximatePreviewActive = handle.isApproximate;
      approxBanner.hidden = !handle.isApproximate;
    });

    const applyBtn = this.#doc.createElement("button");
    applyBtn.type = "button";
    applyBtn.className = "btn";
    applyBtn.dataset.pevAction = "apply-class";
    applyBtn.disabled = gateBlocked;
    applyBtn.textContent = "Apply Class";
    applyBtn.addEventListener("click", () => {
      const nextToken = nextInput.value.trim();
      if (!nextToken) {
        return;
      }
      const previousToken = prevInput.value.trim();
      const responsiveIntent = intentSelect.value as ResponsiveIntent;
      const breakpointPrefix = bpSelect.value.trim();
      void this.commitEdit({
        operation: "replace_class_token",
        ...(previousToken ? { previousToken } : {}),
        nextToken,
        responsiveIntent,
        ...(breakpointPrefix ? { breakpointPrefix } : {}),
      });
    });

    btnRow.appendChild(previewBtn);
    btnRow.appendChild(applyBtn);
    wrap.appendChild(btnRow);

    return wrap;
  }

  #renderStyleEditor(
    gateBlocked: boolean,
    approxBanner: HTMLElement
  ): HTMLElement {
    const wrap = this.#doc.createElement("div");
    wrap.className = "field-row";
    wrap.dataset.pevEditor = "style";

    const heading = this.#doc.createElement("div");
    heading.className = "label";
    heading.textContent = "Inline Style Editor & Drag Preview";
    wrap.appendChild(heading);

    const grid = this.#doc.createElement("div");
    grid.className = "field-grid";

    const propSelect = this.#doc.createElement("select");
    propSelect.dataset.pevInput = "style-property";
    for (const [key, cfg] of Object.entries(STYLE_PROPERTY_CONFIGS)) {
      const opt = this.#doc.createElement("option");
      opt.value = key;
      opt.textContent = cfg.label;
      propSelect.appendChild(opt);
    }
    propSelect.value = this.#styleDragProperty;

    const valueInput = this.#doc.createElement("input");
    valueInput.type = "text";
    valueInput.dataset.pevInput = "style-value";

    const slider = this.#doc.createElement("input");
    slider.type = "range";
    slider.dataset.pevInput = "style-slider";

    const syncSliderForProperty = (propName: string): void => {
      const cfg =
        STYLE_PROPERTY_CONFIGS[propName] ?? STYLE_PROPERTY_CONFIGS["padding"]!;
      slider.hidden = !cfg.supportsSlider;
      slider.min = String(cfg.min);
      slider.max = String(cfg.max);
      slider.step = String(cfg.step);

      const el = this.#inspected?.element as HTMLElement | undefined;
      const currentInline = el?.style
        ? ((el.style as unknown as Record<string, string>)[propName] ?? "")
        : "";
      if (cfg.supportsSlider) {
        const numeric = parseNumericStyleValue(currentInline, cfg.defaultNumeric);
        slider.value = String(numeric);
        valueInput.value = `${numeric}${cfg.unit}`;
      } else {
        valueInput.value = currentInline || "#4f46e5";
      }
      this.#styleDragProperty = propName;
      this.#styleDragValue = valueInput.value;
    };

    syncSliderForProperty(propSelect.value);

    propSelect.addEventListener("change", () => {
      syncSliderForProperty(propSelect.value);
    });

    const applyDragPreview = (): void => {
      const propName = propSelect.value;
      const cfg =
        STYLE_PROPERTY_CONFIGS[propName] ?? STYLE_PROPERTY_CONFIGS["padding"]!;
      const formatted = `${slider.value}${cfg.unit}`;
      valueInput.value = formatted;
      this.#styleDragProperty = propName;
      this.#styleDragValue = formatted;
      this.#styleDragDirty = true;

      if (this.#inspected) {
        if (!this.#activePreview) {
          this.#activePreview = applyInlineStylePreview(
            this.#inspected.element,
            propName,
            formatted
          );
        } else {
          const htmlEl = this.#inspected.element as HTMLElement;
          if (htmlEl.style) {
            (htmlEl.style as unknown as Record<string, string>)[propName] =
              formatted;
          }
        }
        this.#isApproximatePreviewActive = true;
        approxBanner.hidden = false;
      }
    };

    const commitDragIfDirty = (): void => {
      if (!this.#styleDragDirty) {
        return;
      }
      this.#styleDragDirty = false;
      const propName = this.#styleDragProperty;
      const nextVal = this.#styleDragValue;
      void this.commitEdit({
        operation: "replace_style_property",
        property: propName,
        nextValue: nextVal,
      });
    };

    // During drag: ZERO API calls — pure DOM approximate preview!
    slider.addEventListener("pointerdown", () => {
      this.#styleDragDirty = false;
    });
    slider.addEventListener("input", () => {
      applyDragPreview();
    });
    // On release (pointerup or change): commit EXACTLY ONE EditPlan transaction!
    slider.addEventListener("pointerup", () => {
      commitDragIfDirty();
    });
    slider.addEventListener("mouseup", () => {
      commitDragIfDirty();
    });
    slider.addEventListener("change", () => {
      commitDragIfDirty();
    });

    grid.appendChild(propSelect);
    grid.appendChild(valueInput);
    wrap.appendChild(grid);
    wrap.appendChild(slider);

    const applyStyleBtn = this.#doc.createElement("button");
    applyStyleBtn.type = "button";
    applyStyleBtn.className = "btn";
    applyStyleBtn.dataset.pevAction = "apply-style";
    applyStyleBtn.disabled = gateBlocked;
    applyStyleBtn.textContent = "Apply Style";
    applyStyleBtn.addEventListener("click", () => {
      const nextValue = valueInput.value.trim();
      if (!nextValue) {
        return;
      }
      void this.commitEdit({
        operation: "replace_style_property",
        property: propSelect.value,
        nextValue,
      });
    });

    const btnRow = this.#doc.createElement("div");
    btnRow.className = "btn-row";
    btnRow.appendChild(applyStyleBtn);
    wrap.appendChild(btnRow);

    return wrap;
  }

  #renderTextEditor(gateBlocked: boolean): HTMLElement {
    const wrap = this.#doc.createElement("div");
    wrap.className = "field-row";
    wrap.dataset.pevEditor = "text";

    const heading = this.#doc.createElement("div");
    heading.className = "label";
    heading.textContent = "Static Text Editor";
    wrap.appendChild(heading);

    const textInput = this.#doc.createElement("input");
    textInput.type = "text";
    textInput.dataset.pevInput = "text-value";
    textInput.value = this.#inspected?.directTextContent ?? "";
    textInput.placeholder = "Static text content";

    const applyTextBtn = this.#doc.createElement("button");
    applyTextBtn.type = "button";
    applyTextBtn.className = "btn";
    applyTextBtn.dataset.pevAction = "apply-text";
    applyTextBtn.disabled = gateBlocked;
    applyTextBtn.textContent = "Apply Text";
    applyTextBtn.addEventListener("click", () => {
      void this.commitEdit({
        operation: "replace_text",
        nextText: textInput.value,
        escapeJsxText: true,
      });
    });

    wrap.appendChild(textInput);
    const btnRow = this.#doc.createElement("div");
    btnRow.className = "btn-row";
    btnRow.appendChild(applyTextBtn);
    wrap.appendChild(btnRow);

    return wrap;
  }

  #renderVerificationSection(): HTMLElement {
    const card = this.#doc.createElement("section");
    card.className = "card";
    card.dataset.pevSection = "verification-panel";

    const title = this.#doc.createElement("div");
    title.className = "card-title";
    title.textContent = "Runtime Verification Evidence";
    card.appendChild(title);

    if (!this.#verification) {
      const empty = this.#doc.createElement("div");
      empty.className = "empty-muted";
      empty.textContent =
        "No active verification evidence yet. Apply an edit to track per-changeId runtime verification.";
      card.appendChild(empty);
      return card;
    }

    const ev = this.#verification;
    const meta = VERIFICATION_STATUS_META[ev.status];

    const badges = this.#doc.createElement("div");
    badges.className = "badges";

    const statusBadge = this.#doc.createElement("span");
    statusBadge.className = "badge";
    statusBadge.dataset.pevVerificationStatus = ev.status;
    statusBadge.dataset.tone = meta.tone;
    statusBadge.textContent = `${meta.label} (${ev.status})`;
    badges.appendChild(statusBadge);

    if (ev.crossedFullReload) {
      const reloadBadge = this.#doc.createElement("span");
      reloadBadge.className = "badge";
      reloadBadge.dataset.pevBadge = "crossed-full-reload";
      reloadBadge.dataset.tone = "warn";
      reloadBadge.textContent = "Crossed Full Reload";
      badges.appendChild(reloadBadge);
    }

    const changeBadge = this.#doc.createElement("span");
    changeBadge.className = "badge";
    changeBadge.textContent = ev.changeId;
    badges.appendChild(changeBadge);

    card.appendChild(badges);

    const summary = this.#doc.createElement("div");
    summary.dataset.pevRole = "verification-summary";
    summary.textContent = ev.summary;
    card.appendChild(summary);

    if (ev.status === "multiple_tabs" && ev.availableTabs && ev.availableTabs.length > 0) {
      const tabsNote = this.#doc.createElement("div");
      tabsNote.className = "mono";
      tabsNote.textContent = `Connected tabs: ${ev.availableTabs.join(", ")}`;
      card.appendChild(tabsNote);
    }

    // Explicit honesty reminder for `checks_passed`
    if (ev.status === "checks_passed") {
      const honesty = this.#doc.createElement("div");
      honesty.className = "honesty-note";
      honesty.dataset.pevNotice = "human-confirmation";
      honesty.textContent = CHECKS_PASSED_HONESTY_NOTICE;
      card.appendChild(honesty);
    }

    // Separate List 1: Runtime / Compile Errors (`newErrors`)
    const errorsHeading = this.#doc.createElement("div");
    errorsHeading.className = "label";
    errorsHeading.textContent = `Runtime / Compile Errors (${ev.newErrors.length})`;
    card.appendChild(errorsHeading);

    const errorsList = this.#doc.createElement("ul");
    errorsList.className = "ev-list";
    errorsList.dataset.pevList = "new-errors";
    if (ev.newErrors.length === 0) {
      const li = this.#doc.createElement("li");
      li.className = "empty-muted";
      li.textContent = "None observed relative to baseline.";
      errorsList.appendChild(li);
    } else {
      for (const err of ev.newErrors) {
        const li = this.#doc.createElement("li");
        li.className = "ev-item";
        li.dataset.kind = "error";
        li.textContent = `[${err.kind}] ${err.message}`;
        errorsList.appendChild(li);
      }
    }
    card.appendChild(errorsList);

    // Separate List 2: Suspected Layout Anomalies (`suspectedLayoutAnomalies`)
    const layoutHeading = this.#doc.createElement("div");
    layoutHeading.className = "label";
    layoutHeading.textContent = `Suspected Layout Anomalies (${ev.suspectedLayoutAnomalies.length})`;
    card.appendChild(layoutHeading);

    const layoutList = this.#doc.createElement("ul");
    layoutList.className = "ev-list";
    layoutList.dataset.pevList = "layout-anomalies";
    if (ev.suspectedLayoutAnomalies.length === 0) {
      const li = this.#doc.createElement("li");
      li.className = "empty-muted";
      li.textContent = "No suspected layout anomalies detected.";
      layoutList.appendChild(li);
    } else {
      for (const anomaly of ev.suspectedLayoutAnomalies) {
        const li = this.#doc.createElement("li");
        li.className = "ev-item";
        li.dataset.kind = "layout";
        const selectorSuffix = anomaly.elementSelector
          ? ` (${anomaly.elementSelector})`
          : "";
        li.textContent = `${anomaly.message}${selectorSuffix}`;
        layoutList.appendChild(li);
      }
    }
    card.appendChild(layoutList);

    return card;
  }

  #renderJournalSection(): HTMLElement {
    const card = this.#doc.createElement("section");
    card.className = "card";
    card.dataset.pevSection = "journal-panel";

    const header = this.#doc.createElement("div");
    header.className = "card-title";

    const titleText = this.#doc.createElement("span");
    titleText.textContent = `L1 Transaction History (${this.#journalEntries.length})`;
    header.appendChild(titleText);

    const latestUndoable = this.#resolveUndoableChangeId();
    if (latestUndoable) {
      const quickUndo = this.#doc.createElement("button");
      quickUndo.type = "button";
      quickUndo.className = "btn btn-danger";
      quickUndo.dataset.pevAction = "undo-last";
      quickUndo.textContent = "L1 Undo Last";
      quickUndo.addEventListener("click", () => {
        void this.performUndo(latestUndoable);
      });
      header.appendChild(quickUndo);
    }

    card.appendChild(header);

    if (this.#journalEntries.length === 0) {
      const empty = this.#doc.createElement("div");
      empty.className = "empty-muted";
      empty.textContent = "No L1 edit transactions recorded yet.";
      card.appendChild(empty);
      return card;
    }

    // Display newest-first in the drawer while keeping #journalEntries oldest-first internally
    for (const entry of [...this.#journalEntries].reverse()) {
      const row = this.#doc.createElement("div");
      row.className = "journal-item";
      row.dataset.pevJournalEntry = entry.changeId;

      const info = this.#doc.createElement("div");
      info.className = "journal-info";

      const desc = this.#doc.createElement("div");
      desc.textContent = entry.plan.description || entry.plan.operation;

      const meta = this.#doc.createElement("div");
      meta.className = "mono";
      meta.textContent = `${entry.file} • ${entry.status} • ${entry.changeId}`;

      info.appendChild(desc);
      info.appendChild(meta);
      row.appendChild(info);

      if (entry.status === "committed") {
        const undoBtn = this.#doc.createElement("button");
        undoBtn.type = "button";
        undoBtn.className = "btn btn-danger";
        undoBtn.dataset.pevAction = "undo-entry";
        undoBtn.dataset.changeId = entry.changeId;
        undoBtn.textContent = "L1 Undo";
        undoBtn.addEventListener("click", () => {
          void this.performUndo(entry.changeId);
        });
        row.appendChild(undoBtn);
      }

      card.appendChild(row);
    }

    return card;
  }

  destroy(): void {
    if (!this.#mounted) {
      return;
    }
    this.#mounted = false;

    this.clearActivePreview();
    this.#clearHmrTimeout();
    if (this.#heartbeatTimer !== null) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }

    this.#win.removeEventListener("keydown", this.#onKeyDown);
    this.#doc.removeEventListener("pointermove", this.#onPointerMove, true);
    this.#doc.removeEventListener("mousemove", this.#onPointerMove, true);
    this.#doc.removeEventListener("click", this.#onDocumentClick, true);
    this.#win.removeEventListener("pagehide", this.#onPageHide);

    this.#runtimeObserver.destroy();
    this.#crashRescue.destroy();
    this.#apiClient.resetSession();

    if (this.#host && this.#host.parentNode) {
      this.#host.parentNode.removeChild(this.#host);
    }
    this.#host = null;
    this.#shadow = null;
  }
}
