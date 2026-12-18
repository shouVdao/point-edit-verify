import type { HmrBridgeEvent, UndoResult } from "@pev/protocol";
import type { PevApiClient } from "./api-client.js";
import { PEV_CRASH_RESCUE_TAG, PEV_UI_ATTR } from "./inspector.js";
import { PEV_HMR_EVENT_NAME } from "./runtime-observer.js";

export type CrashRescueSeverity = "compile_error" | "runtime_error" | "connection";
export type ConnectionState = "connected" | "disconnected";

export interface CrashRescueErrorDetails {
  severity: CrashRescueSeverity;
  title: string;
  message: string;
  stack?: string;
  changeId?: string | null;
  files?: string[];
}

export interface CrashRescueBarOptions {
  doc?: Document;
  apiClient?: PevApiClient;
  /** Optional resolver returning the latest committed/active changeId to undo. */
  getActiveChangeId?: () => string | null;
  /** Optional custom undo handler (defaults to calling `apiClient.undo(changeId)`). */
  onUndo?: (changeId: string) => Promise<UndoResult>;
  /** Called after an undo action completes so the parent overlay can refresh journal/state. */
  onUndoComplete?: (result: UndoResult) => void;
  /**
   * When true (default), listens directly on `document` for `"pev:hmr-event"`.
   * Set to false when a parent controller (e.g. PevOverlayApp) forwards HMR events manually.
   */
  autoAttachHmrListener?: boolean;
}

const CRASH_RESCUE_STYLES = `
:host {
  all: initial;
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  width: 100%;
  margin: 0;
  padding: 0;
  border: none;
  background: transparent;
  z-index: 2147483647;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: #f8fafc;
  pointer-events: auto;
}

:host([hidden]) {
  display: none !important;
}

.bar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  background: linear-gradient(180deg, #450a0a 0%, #2a0808 100%);
  border-bottom: 2px solid #ef4444;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55);
  box-sizing: border-box;
  width: 100%;
}

.bar[data-severity="connection"] {
  background: linear-gradient(180deg, #451a03 0%, #291002 100%);
  border-bottom-color: #f59e0b;
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex: 1 1 320px;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  background: rgba(239, 68, 68, 0.25);
  border: 1px solid rgba(248, 113, 113, 0.6);
  color: #fecaca;
  white-space: nowrap;
}

.bar[data-severity="connection"] .badge {
  background: rgba(245, 158, 11, 0.22);
  border-color: rgba(251, 191, 36, 0.6);
  color: #fde68a;
}

.conn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: rgba(15, 23, 42, 0.6);
  border: 1px solid rgba(148, 163, 184, 0.35);
  color: #cbd5e1;
  white-space: nowrap;
}

.conn-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #22c55e;
}

.conn[data-connection="disconnected"] .conn-dot {
  background: #f59e0b;
}

.meta {
  font-size: 12px;
  color: #fca5a5;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.message {
  font-size: 13px;
  line-height: 1.4;
  color: #fff1f2;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.stack {
  margin: 0;
  padding: 8px 10px;
  max-height: 120px;
  overflow: auto;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.4);
  border: 1px solid rgba(248, 113, 113, 0.25);
  font-size: 11px;
  line-height: 1.4;
  color: #fecaca;
  white-space: pre-wrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.btn-undo {
  appearance: none;
  border: 1px solid #fca5a5;
  background: #dc2626;
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  padding: 7px 14px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 120ms ease;
}

.btn-undo:hover:not(:disabled) {
  background: #b91c1c;
}

.btn-undo:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.btn-dismiss {
  appearance: none;
  border: 1px solid rgba(248, 250, 252, 0.25);
  background: rgba(15, 23, 42, 0.45);
  color: #e2e8f0;
  font-size: 12px;
  font-weight: 600;
  padding: 6px 10px;
  border-radius: 6px;
  cursor: pointer;
}

.btn-dismiss:hover {
  background: rgba(30, 41, 59, 0.8);
}

.feedback {
  font-size: 12px;
  padding: 6px 10px;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.7);
  border: 1px solid rgba(148, 163, 184, 0.35);
  color: #e2e8f0;
}

.feedback[data-kind="success"] {
  border-color: #22c55e;
  color: #bbf7d0;
}

.feedback[data-kind="conflict"] {
  border-color: #f59e0b;
  color: #fde68a;
}

.feedback[data-kind="error"] {
  border-color: #ef4444;
  color: #fecaca;
}
`;

function isHmrEventDetail(value: unknown): value is HmrBridgeEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return typeof rec.kind === "string" && typeof rec.timestamp === "string";
}

/**
 * Independent Popover API Top-Layer Crash Rescue Bar.
 *
 * Mounted directly on `document.documentElement` as a sibling of `document.body`
 * (`<pev-crash-rescue popover="manual">`), ensuring that React/Vue root crashes
 * or `document.body.innerHTML = ""` never destroy the user's L1 Undo escape hatch.
 */
export class CrashRescueBar {
  readonly #doc: Document;
  readonly #apiClient: PevApiClient | undefined;
  readonly #getActiveChangeId: (() => string | null) | undefined;
  readonly #onUndo: ((changeId: string) => Promise<UndoResult>) | undefined;
  readonly #onUndoComplete: ((result: UndoResult) => void) | undefined;
  readonly #autoAttachHmrListener: boolean;

  #host: HTMLElement | null = null;
  #shadow: ShadowRoot | null = null;

  #barEl: HTMLElement | null = null;
  #badgeEl: HTMLElement | null = null;
  #connEl: HTMLElement | null = null;
  #connLabelEl: HTMLElement | null = null;
  #changeIdEl: HTMLElement | null = null;
  #messageEl: HTMLElement | null = null;
  #stackEl: HTMLElement | null = null;
  #undoBtn: HTMLButtonElement | null = null;
  #feedbackEl: HTMLElement | null = null;

  #visible = false;
  #severity: CrashRescueSeverity = "compile_error";
  #activeChangeId: string | null = null;
  #connectionStatus: ConnectionState = "connected";
  #undoInFlight = false;
  #hmrAttached = false;

  readonly #onDocumentHmrEvent = (rawEvent: Event): void => {
    const detail = (rawEvent as CustomEvent<unknown>).detail;
    if (!isHmrEventDetail(detail)) {
      return;
    }
    this.handleHmrEvent(detail);
  };

  constructor(options: CrashRescueBarOptions = {}) {
    this.#doc = options.doc ?? document;
    this.#apiClient = options.apiClient;
    this.#getActiveChangeId = options.getActiveChangeId;
    this.#onUndo = options.onUndo;
    this.#onUndoComplete = options.onUndoComplete;
    this.#autoAttachHmrListener = options.autoAttachHmrListener ?? true;
  }

  mount(): HTMLElement {
    if (this.#host && this.#host.isConnected) {
      return this.#host;
    }

    const host = this.#doc.createElement(PEV_CRASH_RESCUE_TAG);
    host.setAttribute("popover", "manual");
    host.setAttribute(PEV_UI_ATTR, "true");
    host.setAttribute("role", "alert");
    host.setAttribute("aria-live", "assertive");
    host.hidden = true;

    // Fallback top-layer positioning when browser/DOM lacks Popover API
    host.style.position = "fixed";
    host.style.top = "0";
    host.style.left = "0";
    host.style.right = "0";
    host.style.zIndex = "2147483647";
    host.style.margin = "0";
    host.style.padding = "0";
    host.style.border = "none";
    host.style.background = "transparent";

    const shadow = host.attachShadow({ mode: "open" });

    const styleEl = this.#doc.createElement("style");
    styleEl.textContent = CRASH_RESCUE_STYLES;
    shadow.appendChild(styleEl);

    const bar = this.#doc.createElement("div");
    bar.className = "bar";
    bar.dataset.severity = this.#severity;

    const topRow = this.#doc.createElement("div");
    topRow.className = "row";

    const left = this.#doc.createElement("div");
    left.className = "left";

    const badge = this.#doc.createElement("span");
    badge.className = "badge";
    badge.dataset.pevRole = "rescue-title";
    badge.textContent = "Point. Edit. Verify. Crash Rescue";

    const conn = this.#doc.createElement("span");
    conn.className = "conn";
    conn.dataset.connection = this.#connectionStatus;
    conn.dataset.pevRole = "rescue-connection";

    const connDot = this.#doc.createElement("span");
    connDot.className = "conn-dot";
    const connLabel = this.#doc.createElement("span");
    connLabel.textContent = "HMR Connected";
    conn.appendChild(connDot);
    conn.appendChild(connLabel);

    const changeMeta = this.#doc.createElement("span");
    changeMeta.className = "meta";
    changeMeta.dataset.pevRole = "rescue-change-id";
    changeMeta.hidden = true;

    left.appendChild(badge);
    left.appendChild(conn);
    left.appendChild(changeMeta);

    const actions = this.#doc.createElement("div");
    actions.className = "actions";

    const undoBtn = this.#doc.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "btn-undo";
    undoBtn.dataset.pevAction = "l1-undo";
    undoBtn.textContent = "L1 Undo Last Edit";
    undoBtn.addEventListener("click", () => {
      void this.triggerUndo();
    });

    const dismissBtn = this.#doc.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "btn-dismiss";
    dismissBtn.dataset.pevAction = "dismiss-rescue";
    dismissBtn.textContent = "Dismiss";
    dismissBtn.addEventListener("click", () => {
      this.hide();
    });

    actions.appendChild(undoBtn);
    actions.appendChild(dismissBtn);

    topRow.appendChild(left);
    topRow.appendChild(actions);

    const messageEl = this.#doc.createElement("div");
    messageEl.className = "message";
    messageEl.dataset.pevRole = "rescue-message";

    const stackEl = this.#doc.createElement("pre");
    stackEl.className = "stack";
    stackEl.dataset.pevRole = "rescue-stack";
    stackEl.hidden = true;

    const feedbackEl = this.#doc.createElement("div");
    feedbackEl.className = "feedback";
    feedbackEl.dataset.pevRole = "rescue-feedback";
    feedbackEl.hidden = true;

    bar.appendChild(topRow);
    bar.appendChild(messageEl);
    bar.appendChild(stackEl);
    bar.appendChild(feedbackEl);
    shadow.appendChild(bar);

    // CRITICAL INVARIANT: Mount directly on <html> as a sibling of <body>,
    // NEVER inside #root or <body> so app crashes cannot wipe out Crash Rescue.
    this.#doc.documentElement.appendChild(host);

    this.#host = host;
    this.#shadow = shadow;
    this.#barEl = bar;
    this.#badgeEl = badge;
    this.#connEl = conn;
    this.#connLabelEl = connLabel;
    this.#changeIdEl = changeMeta;
    this.#messageEl = messageEl;
    this.#stackEl = stackEl;
    this.#undoBtn = undoBtn;
    this.#feedbackEl = feedbackEl;

    if (this.#autoAttachHmrListener && !this.#hmrAttached) {
      this.#doc.addEventListener(
        PEV_HMR_EVENT_NAME,
        this.#onDocumentHmrEvent
      );
      this.#hmrAttached = true;
    }

    this.#syncUndoButtonState();
    return host;
  }

  getHostElement(): HTMLElement | null {
    return this.#host;
  }

  getShadowRoot(): ShadowRoot | null {
    return this.#shadow;
  }

  isVisible(): boolean {
    return this.#visible;
  }

  setActiveChangeId(changeId: string | null): void {
    this.#activeChangeId = changeId;
    this.#syncChangeIdDisplay();
    this.#syncUndoButtonState();
  }

  #resolveCurrentChangeId(): string | null {
    return this.#activeChangeId ?? this.#getActiveChangeId?.() ?? null;
  }

  #syncChangeIdDisplay(): void {
    if (!this.#changeIdEl) {
      return;
    }
    const cid = this.#resolveCurrentChangeId();
    if (cid) {
      this.#changeIdEl.textContent = `changeId: ${cid}`;
      this.#changeIdEl.hidden = false;
    } else {
      this.#changeIdEl.textContent = "";
      this.#changeIdEl.hidden = true;
    }
  }

  #syncUndoButtonState(): void {
    if (!this.#undoBtn) {
      return;
    }
    const cid = this.#resolveCurrentChangeId();
    const canUndo = Boolean(cid) && (Boolean(this.#onUndo) || Boolean(this.#apiClient));
    this.#undoBtn.disabled = this.#undoInFlight || !canUndo;
    this.#undoBtn.textContent = this.#undoInFlight
      ? "Reverting…"
      : "L1 Undo Last Edit";
  }

  setConnectionStatus(status: ConnectionState): void {
    this.#connectionStatus = status;
    if (this.#connEl && this.#connLabelEl) {
      this.#connEl.dataset.connection = status;
      this.#connLabelEl.textContent =
        status === "connected" ? "HMR Connected" : "HMR Disconnected";
    }

    if (status === "disconnected") {
      if (!this.#visible) {
        this.show({
          severity: "connection",
          title: "Point. Edit. Verify. Connection Lost",
          message:
            "Vite HMR WebSocket disconnected. Crash Rescue remains active for L1 Undo once the daemon is reachable.",
        });
      }
    } else if (this.#visible && this.#severity === "connection") {
      this.hide();
    }
  }

  showCompileError(details: {
    message: string;
    stack?: string;
    changeId?: string | null;
    files?: string[];
  }): void {
    this.show({
      severity: "compile_error",
      title: "Point. Edit. Verify. Crash Rescue • Compile Error",
      message: details.message,
      ...(details.stack ? { stack: details.stack } : {}),
      ...(details.changeId !== undefined ? { changeId: details.changeId } : {}),
      ...(details.files ? { files: details.files } : {}),
    });
  }

  showRuntimeError(details: {
    message: string;
    stack?: string;
    changeId?: string | null;
  }): void {
    this.show({
      severity: "runtime_error",
      title: "Point. Edit. Verify. Crash Rescue • Runtime Error",
      message: details.message,
      ...(details.stack ? { stack: details.stack } : {}),
      ...(details.changeId !== undefined ? { changeId: details.changeId } : {}),
    });
  }

  show(details: CrashRescueErrorDetails): void {
    if (!this.#host || !this.#host.isConnected) {
      this.mount();
    }

    this.#severity = details.severity;
    if (details.changeId !== undefined) {
      this.#activeChangeId = details.changeId;
    }

    if (this.#barEl) {
      this.#barEl.dataset.severity = details.severity;
    }
    if (this.#badgeEl) {
      this.#badgeEl.textContent = details.title;
    }
    if (this.#messageEl) {
      const fileSuffix =
        details.files && details.files.length > 0
          ? ` (${details.files.join(", ")})`
          : "";
      this.#messageEl.textContent = `${details.message}${fileSuffix}`;
    }
    if (this.#stackEl) {
      if (details.stack && details.stack.trim().length > 0) {
        this.#stackEl.textContent = details.stack;
        this.#stackEl.hidden = false;
      } else {
        this.#stackEl.textContent = "";
        this.#stackEl.hidden = true;
      }
    }
    if (this.#feedbackEl) {
      this.#feedbackEl.hidden = true;
      this.#feedbackEl.textContent = "";
    }

    this.#syncChangeIdDisplay();
    this.#syncUndoButtonState();

    if (this.#host) {
      this.#host.hidden = false;
      this.#visible = true;
      if (typeof this.#host.showPopover === "function") {
        try {
          this.#host.showPopover();
        } catch {
          // Graceful fallback to fixed high-z-index positioning
        }
      }
    }
  }

  hide(): void {
    this.#visible = false;
    if (this.#host) {
      if (typeof this.#host.hidePopover === "function") {
        try {
          this.#host.hidePopover();
        } catch {
          // Ignore if popover wasn't open in top layer
        }
      }
      this.#host.hidden = true;
    }
  }

  /**
   * Handles normalized `@pev/vite` HMR bridge events.
   */
  handleHmrEvent(event: HmrBridgeEvent): void {
    switch (event.kind) {
      case "compile_error":
        this.showCompileError({
          message: event.errorMessage || "Compile error detected by Vite HMR.",
          ...(event.errorStack ? { stack: event.errorStack } : {}),
          ...(event.files ? { files: event.files } : {}),
        });
        break;
      case "ws_disconnect":
        this.setConnectionStatus("disconnected");
        break;
      case "ws_connect":
        this.setConnectionStatus("connected");
        break;
      case "after_update":
        if (this.#visible && this.#severity === "compile_error") {
          this.hide();
        }
        break;
      default:
        break;
    }
  }

  setUndoResult(result: UndoResult): void {
    if (!this.#feedbackEl) {
      return;
    }
    this.#feedbackEl.hidden = false;
    if (result.ok) {
      this.#feedbackEl.dataset.kind = "success";
      this.#feedbackEl.textContent = `L1 Undo succeeded: restored ${result.file} (changeId: ${result.changeId}).`;
    } else if (result.code === "CONCURRENT_MODIFICATION_CONFLICT") {
      this.#feedbackEl.dataset.kind = "conflict";
      this.#feedbackEl.textContent = `L1 Undo conflict (${result.code}): ${result.message} Your external disk edits were preserved.`;
    } else {
      this.#feedbackEl.dataset.kind = "error";
      this.#feedbackEl.textContent = `L1 Undo failed (${result.code}): ${result.message}`;
    }
  }

  async triggerUndo(): Promise<UndoResult | null> {
    const changeId = this.#resolveCurrentChangeId();
    if (!changeId || this.#undoInFlight) {
      return null;
    }

    this.#undoInFlight = true;
    this.#syncUndoButtonState();

    try {
      let result: UndoResult;
      if (this.#onUndo) {
        result = await this.#onUndo(changeId);
      } else if (this.#apiClient) {
        result = await this.#apiClient.undo(changeId);
      } else {
        return null;
      }

      this.setUndoResult(result);
      this.#onUndoComplete?.(result);
      return result;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);
      if (this.#feedbackEl) {
        this.#feedbackEl.hidden = false;
        this.#feedbackEl.dataset.kind = "error";
        this.#feedbackEl.textContent = `L1 Undo request error: ${message}`;
      }
      return null;
    } finally {
      this.#undoInFlight = false;
      this.#syncUndoButtonState();
    }
  }

  destroy(): void {
    if (this.#hmrAttached) {
      this.#doc.removeEventListener(
        PEV_HMR_EVENT_NAME,
        this.#onDocumentHmrEvent
      );
      this.#hmrAttached = false;
    }
    this.hide();
    if (this.#host && this.#host.parentNode) {
      this.#host.parentNode.removeChild(this.#host);
    }
    this.#host = null;
    this.#shadow = null;
  }
}
