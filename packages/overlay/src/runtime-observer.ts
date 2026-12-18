import type {
  HmrBridgeEvent,
  RectSnapshot,
  RuntimeBaseline,
  RuntimeDiagnosticKind,
  RuntimeEvent,
  RuntimeObservation,
} from "@pev/protocol";
import { PEV_LOC_ATTR, decodePevLoc } from "@pev/core/loc";

export const PEV_HMR_EVENT_NAME = "pev:hmr-event";
export const PEV_PENDING_RELOAD_STORAGE_KEY = "pev:pending-reload";

export interface PendingReloadMarker {
  changeId: string;
  tabId: string;
  pageGeneration: number;
  expectedFiles: string[];
  markedAt: string;
}

export interface RuntimeObserverCallbacks {
  onHmrEvent?: (event: HmrBridgeEvent, runtimeEvent?: RuntimeEvent) => void;
  onRuntimeError?: (event: RuntimeEvent) => void;
}

export interface RuntimeObserverOptions {
  win?: Window;
  doc?: Document;
  tabId?: string;
  documentId?: string;
  callbacks?: RuntimeObserverCallbacks;
}

export interface CaptureBaselineInput {
  changeId: string;
  expectedFiles: string[];
  targetElement?: Element | null;
}

export interface BuildObservationOptions {
  changeId?: string;
  updateApplied: boolean;
  appliedFiles?: string[];
  crossedFullReload?: boolean;
  pageUnstable?: boolean;
  timedOut?: boolean;
  targetElement?: Element | null;
  extraEvents?: RuntimeEvent[];
}

let fallbackIdCounter = 0;

function generateId(prefix: string): string {
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.randomUUID === "function") {
    return `${prefix}_${webCrypto.randomUUID()}`;
  }
  fallbackIdCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${fallbackIdCounter}`;
}

/**
 * Normalizes a runtime message before fingerprinting so volatile HMR cache
 * query timestamps (`?t=123456`) or duplicate whitespace do not break baseline diffing.
 */
function normalizeDiagnosticText(input: string): string {
  return input
    .replace(/[?&]t=\d+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
}

/**
 * Deterministic 64-bit FNV-1a hex digest (two independent 32-bit lanes).
 * Pure JS & synchronous — works in any browser or test environment.
 */
function fnv1aHex64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

/**
 * Computes a stable normalized fingerprint for a RuntimeEvent so pre-existing
 * page errors captured in `RuntimeBaseline.existingFingerprints` are excluded
 * from post-edit regression diffs.
 */
export function computeRuntimeFingerprint(
  kind: RuntimeDiagnosticKind,
  message: string,
  extraKey?: string
): string {
  const normalizedMsg = normalizeDiagnosticText(message);
  const normalizedExtra = extraKey ? normalizeDiagnosticText(extraKey) : "";
  const canonical = `${kind}|${normalizedMsg}|${normalizedExtra}`;
  return `${kind}:${fnv1aHex64(canonical)}`;
}

function formatConsoleArg(arg: unknown): string {
  if (typeof arg === "string") {
    return arg;
  }
  if (arg instanceof Error) {
    return arg.message ? `${arg.name}: ${arg.message}` : arg.name;
  }
  if (
    typeof arg === "number" ||
    typeof arg === "boolean" ||
    arg === null ||
    arg === undefined
  ) {
    return String(arg);
  }
  try {
    return JSON.stringify(arg);
  } catch {
    return Object.prototype.toString.call(arg);
  }
}

function buildElementSelector(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const id = element.getAttribute("id");
  if (id) {
    return `${tag}#${id}`;
  }
  const classAttr = element.getAttribute("class")?.trim() ?? "";
  if (classAttr.length > 0) {
    const classes = classAttr.split(/\s+/).slice(0, 3).join(".");
    return `${tag}.${classes}`;
  }
  return tag;
}

function readElementRect(element: Element): RectSnapshot | null {
  if (typeof element.getBoundingClientRect !== "function") {
    return null;
  }
  const rect = element.getBoundingClientRect();
  return {
    x: Number.isFinite(rect.x) ? rect.x : 0,
    y: Number.isFinite(rect.y) ? rect.y : 0,
    width: Number.isFinite(rect.width) ? rect.width : 0,
    height: Number.isFinite(rect.height) ? rect.height : 0,
    top: Number.isFinite(rect.top) ? rect.top : 0,
    right: Number.isFinite(rect.right) ? rect.right : 0,
    bottom: Number.isFinite(rect.bottom) ? rect.bottom : 0,
    left: Number.isFinite(rect.left) ? rect.left : 0,
  };
}

function extractSourceId(element: Element): string | undefined {
  const attr = element.getAttribute(PEV_LOC_ATTR);
  if (!attr) {
    return undefined;
  }
  return decodePevLoc(attr)?.id;
}

/**
 * Lightweight, non-fatal layout anomaly heuristic.
 * ALWAYS emits events with `kind: "suspected_layout_anomaly"` — NEVER
 * misclassified as hard compile/runtime errors.
 */
export function detectSuspectedLayoutAnomalies(
  targetElement?: Element | null,
  doc?: Document,
  baselineRect?: RectSnapshot | null
): RuntimeEvent[] {
  const anomalies: RuntimeEvent[] = [];
  const timestamp = new Date().toISOString();
  const resolvedDoc = doc ?? targetElement?.ownerDocument;
  const win = resolvedDoc?.defaultView;

  // 1. Document-level horizontal overflow check (`scrollWidth > clientWidth + 2`)
  const docEl = resolvedDoc?.documentElement;
  if (docEl) {
    const clientWidth = docEl.clientWidth ?? 0;
    const scrollWidth = docEl.scrollWidth ?? 0;
    if (clientWidth > 0 && scrollWidth > clientWidth + 2) {
      const message = `Suspected document horizontal overflow (scrollWidth=${scrollWidth}px > clientWidth=${clientWidth}px).`;
      anomalies.push({
        kind: "suspected_layout_anomaly",
        fingerprint: computeRuntimeFingerprint(
          "suspected_layout_anomaly",
          "doc_horizontal_overflow",
          "html"
        ),
        message,
        elementSelector: "html",
        timestamp,
      });
    }
  }

  if (targetElement && targetElement.isConnected) {
    const selector = buildElementSelector(targetElement);
    const sourceId = extractSourceId(targetElement);

    // 2. Target element clipping check when overflow is hidden/clip
    let overflowX = "";
    let overflowY = "";
    if (win && typeof win.getComputedStyle === "function") {
      try {
        const computed = win.getComputedStyle(targetElement);
        overflowX = computed.overflowX || computed.overflow || "";
        overflowY = computed.overflowY || computed.overflow || "";
      } catch {
        // Ignore computed style failure in constrained DOM environments
      }
    }

    const elClientW = targetElement.clientWidth ?? 0;
    const elScrollW = targetElement.scrollWidth ?? 0;
    if (
      (overflowX === "hidden" || overflowX === "clip") &&
      elClientW > 0 &&
      elScrollW > elClientW + 2
    ) {
      const message = `Suspected horizontal content clipping on ${selector} (scrollWidth=${elScrollW}px > clientWidth=${elClientW}px).`;
      anomalies.push({
        kind: "suspected_layout_anomaly",
        fingerprint: computeRuntimeFingerprint(
          "suspected_layout_anomaly",
          "target_horizontal_clip",
          sourceId ?? selector
        ),
        message,
        ...(sourceId ? { sourceId } : {}),
        elementSelector: selector,
        timestamp,
      });
    }

    const elClientH = targetElement.clientHeight ?? 0;
    const elScrollH = targetElement.scrollHeight ?? 0;
    if (
      (overflowY === "hidden" || overflowY === "clip") &&
      elClientH > 0 &&
      elScrollH > elClientH + 2
    ) {
      const message = `Suspected vertical content clipping on ${selector} (scrollHeight=${elScrollH}px > clientHeight=${elClientH}px).`;
      anomalies.push({
        kind: "suspected_layout_anomaly",
        fingerprint: computeRuntimeFingerprint(
          "suspected_layout_anomaly",
          "target_vertical_clip",
          sourceId ?? selector
        ),
        message,
        ...(sourceId ? { sourceId } : {}),
        elementSelector: selector,
        timestamp,
      });
    }

    // 3. Severe zero-size collapse compared against pre-edit baseline rect
    if (baselineRect && baselineRect.width > 0 && baselineRect.height > 0) {
      const currentRect = readElementRect(targetElement);
      if (currentRect && (currentRect.width <= 0 || currentRect.height <= 0)) {
        const message = `Suspected zero-size collapse on ${selector} (was ${Math.round(baselineRect.width)}x${Math.round(baselineRect.height)}, now ${Math.round(currentRect.width)}x${Math.round(currentRect.height)}).`;
        anomalies.push({
          kind: "suspected_layout_anomaly",
          fingerprint: computeRuntimeFingerprint(
            "suspected_layout_anomaly",
            "target_zero_collapse",
            sourceId ?? selector
          ),
          message,
          ...(sourceId ? { sourceId } : {}),
          elementSelector: selector,
          timestamp,
        });
      }
    }
  }

  return anomalies;
}

function normalizeBrowserHmrPath(rawPath: string): {
  isAbsoluteFs: boolean;
  normalized: string;
} {
  const withoutQuery = (rawPath.split(/[?#]/, 1)[0] ?? rawPath)
    .replaceAll("\\", "/")
    .trim();
  if (withoutQuery.startsWith("/@fs/") || /^[A-Za-z]:\//.test(withoutQuery)) {
    return { isAbsoluteFs: true, normalized: withoutQuery };
  }
  return {
    isAbsoluteFs: false,
    normalized: withoutQuery.replace(/^\.\//, "").replace(/^\/+/, ""),
  };
}

function isHmrBridgeEvent(value: unknown): value is HmrBridgeEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.kind === "string" &&
    typeof record.timestamp === "string" &&
    (record.kind === "before_update" ||
      record.kind === "after_update" ||
      record.kind === "compile_error" ||
      record.kind === "before_full_reload" ||
      record.kind === "ws_disconnect" ||
      record.kind === "ws_connect")
  );
}

function readPendingReloadMarker(win: Window): PendingReloadMarker | null {
  try {
    const raw = win.sessionStorage?.getItem(PEV_PENDING_RELOAD_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    win.sessionStorage.removeItem(PEV_PENDING_RELOAD_STORAGE_KEY);
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.changeId !== "string" ||
      typeof rec.tabId !== "string" ||
      typeof rec.pageGeneration !== "number"
    ) {
      return null;
    }
    return {
      changeId: rec.changeId,
      tabId: rec.tabId,
      pageGeneration: rec.pageGeneration,
      expectedFiles: Array.isArray(rec.expectedFiles)
        ? rec.expectedFiles.filter((f): f is string => typeof f === "string")
        : [],
      markedAt:
        typeof rec.markedAt === "string" ? rec.markedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function writePendingReloadMarker(
  win: Window,
  marker: PendingReloadMarker
): void {
  try {
    // Only non-sensitive reload tracking metadata — NEVER stores any token!
    const safePayload: PendingReloadMarker = {
      changeId: marker.changeId,
      tabId: marker.tabId,
      pageGeneration: marker.pageGeneration,
      expectedFiles: [...marker.expectedFiles],
      markedAt: marker.markedAt,
    };
    win.sessionStorage?.setItem(
      PEV_PENDING_RELOAD_STORAGE_KEY,
      JSON.stringify(safePayload)
    );
  } catch {
    // Ignore storage quota or private-browsing restrictions
  }
}

/**
 * Per-`changeId` runtime observer and baseline capture engine.
 *
 * Non-invasively tracks:
 * - `window` `"error"` and `"unhandledrejection"` events
 * - `console.error` calls (wrapped cleanly and restored on `destroy()`)
 * - `document` `"pev:hmr-event"` bridge events from `@pev/vite`
 * - Lightweight suspected layout anomalies (strictly separated from hard errors)
 */
export class RuntimeObserver {
  readonly #win: Window;
  readonly #doc: Document;
  readonly #callbacks: RuntimeObserverCallbacks;
  readonly #tabId: string;
  readonly #documentId: string;
  #pageGeneration: number;
  #activeChangeId: string | null = null;
  #activeExpectedFiles: string[] = [];
  #crossedFullReload = false;
  #pendingReloadOnStartup: PendingReloadMarker | null = null;

  readonly #observedEvents: RuntimeEvent[] = [];
  readonly #baselineRects = new Map<string, RectSnapshot>();

  #originalConsoleError: ((...args: unknown[]) => void) | null = null;
  #started = false;

  readonly #onWindowError = (event: ErrorEvent): void => {
    const err = event.error as Error | undefined;
    const message =
      event.message ||
      (err && typeof err.message === "string" ? err.message : "") ||
      "Uncaught window error";
    const stack =
      err && typeof err.stack === "string" ? err.stack : undefined;
    const runtimeEvent: RuntimeEvent = {
      kind: "uncaught_exception",
      fingerprint: computeRuntimeFingerprint(
        "uncaught_exception",
        message,
        event.filename ? `${event.filename}:${event.lineno}` : undefined
      ),
      message,
      ...(stack ? { stack } : {}),
      timestamp: new Date().toISOString(),
    };
    this.#recordEvent(runtimeEvent);
    this.#callbacks.onRuntimeError?.(runtimeEvent);
  };

  readonly #onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    const reason: unknown = event.reason;
    const message =
      reason instanceof Error
        ? reason.message || reason.name
        : `Unhandled promise rejection: ${formatConsoleArg(reason)}`;
    const stack =
      reason instanceof Error && typeof reason.stack === "string"
        ? reason.stack
        : undefined;
    const runtimeEvent: RuntimeEvent = {
      kind: "uncaught_exception",
      fingerprint: computeRuntimeFingerprint("uncaught_exception", message),
      message,
      ...(stack ? { stack } : {}),
      timestamp: new Date().toISOString(),
    };
    this.#recordEvent(runtimeEvent);
    this.#callbacks.onRuntimeError?.(runtimeEvent);
  };

  readonly #onHmrEvent = (rawEvent: Event): void => {
    const detail = (rawEvent as CustomEvent<unknown>).detail;
    if (!isHmrBridgeEvent(detail)) {
      return;
    }

    let runtimeEvent: RuntimeEvent | undefined;

    if (detail.kind === "compile_error") {
      const message = detail.errorMessage || "Vite compile error";
      runtimeEvent = {
        kind: "compile_error",
        fingerprint: computeRuntimeFingerprint(
          "compile_error",
          message,
          detail.id
        ),
        message,
        ...(detail.errorStack ? { stack: detail.errorStack } : {}),
        timestamp: detail.timestamp || new Date().toISOString(),
      };
      this.#recordEvent(runtimeEvent);
    } else if (detail.kind === "before_full_reload") {
      this.#crossedFullReload = true;
      if (this.#activeChangeId) {
        writePendingReloadMarker(this.#win, {
          changeId: this.#activeChangeId,
          tabId: this.#tabId,
          pageGeneration: this.#pageGeneration,
          expectedFiles: this.#activeExpectedFiles,
          markedAt: detail.timestamp || new Date().toISOString(),
        });
      }
      this.#pageGeneration += 1;
    }

    this.#callbacks.onHmrEvent?.(detail, runtimeEvent);
  };

  constructor(options: RuntimeObserverOptions = {}) {
    this.#win = options.win ?? window;
    this.#doc = options.doc ?? this.#win.document;
    this.#callbacks = options.callbacks ?? {};

    // Restore non-sensitive pending cross-reload marker if the previous document reloaded
    const pendingReload = readPendingReloadMarker(this.#win);
    if (pendingReload) {
      this.#pendingReloadOnStartup = pendingReload;
      this.#tabId = options.tabId ?? pendingReload.tabId;
      this.#pageGeneration = pendingReload.pageGeneration + 1;
      this.#crossedFullReload = true;
      this.#activeChangeId = pendingReload.changeId;
      this.#activeExpectedFiles = [...pendingReload.expectedFiles];
    } else {
      this.#tabId = options.tabId ?? generateId("tab");
      this.#pageGeneration = 1;
    }

    this.#documentId = options.documentId ?? generateId("doc");
  }

  get tabId(): string {
    return this.#tabId;
  }

  get documentId(): string {
    return this.#documentId;
  }

  get pageGeneration(): number {
    return this.#pageGeneration;
  }

  get activeChangeId(): string | null {
    return this.#activeChangeId;
  }

  get activeExpectedFiles(): readonly string[] {
    return this.#activeExpectedFiles;
  }

  /**
   * Returns true ONLY when `updatedFiles` matches an active expected file by exact
   * web-root relative path (never unsafe suffix matching across different directories),
   * or when an `/@fs/` absolute path must be forwarded to Daemon for authoritative
   * projectRoot-relative verification. Empty `expectedFiles` returns false.
   */
  matchesActiveExpectedFiles(updatedFiles?: readonly string[]): boolean {
    const expectedSet = new Set(
      this.#activeExpectedFiles
        .map((file) =>
          file.replaceAll("\\", "/").trim().replace(/^\.\//, "").replace(/^\/+/, "")
        )
        .filter((file) => file.length > 0)
    );
    if (expectedSet.size === 0) {
      return false;
    }
    if (updatedFiles === undefined || updatedFiles.length === 0) {
      return false;
    }
    for (const rawFile of updatedFiles) {
      const parsed = normalizeBrowserHmrPath(rawFile);
      if (parsed.isAbsoluteFs) {
        // Forward /@fs/ absolute paths to Daemon so ChangeVerifier validates strictly against projectRoot.
        return true;
      }
      if (expectedSet.has(parsed.normalized)) {
        return true;
      }
    }
    return false;
  }

  get crossedFullReload(): boolean {
    return this.#crossedFullReload;
  }

  consumePendingCrossReload(): PendingReloadMarker | null {
    const pending = this.#pendingReloadOnStartup;
    this.#pendingReloadOnStartup = null;
    return pending;
  }

  setActiveChange(changeId: string | null, expectedFiles: string[] = []): void {
    this.#activeChangeId = changeId;
    this.#activeExpectedFiles = [...expectedFiles];
    if (changeId !== null) {
      this.#crossedFullReload = false;
    }
  }

  start(): void {
    if (this.#started) {
      return;
    }
    this.#started = true;

    this.#win.addEventListener("error", this.#onWindowError);
    this.#win.addEventListener(
      "unhandledrejection",
      this.#onUnhandledRejection
    );
    this.#doc.addEventListener(PEV_HMR_EVENT_NAME, this.#onHmrEvent);

    // Non-invasively wrap console.error and restore cleanly in destroy()
    const targetConsole =
      (this.#win as unknown as { console?: Console }).console ?? console;
    if (targetConsole && typeof targetConsole.error === "function") {
      const original = targetConsole.error.bind(targetConsole);
      this.#originalConsoleError = targetConsole.error;
      targetConsole.error = (...args: unknown[]): void => {
        try {
          const message = args.map(formatConsoleArg).join(" ").trim() || "console.error";
          const firstError = args.find((a): a is Error => a instanceof Error);
          const runtimeEvent: RuntimeEvent = {
            kind: "console_error",
            fingerprint: computeRuntimeFingerprint("console_error", message),
            message,
            ...(firstError?.stack ? { stack: firstError.stack } : {}),
            timestamp: new Date().toISOString(),
          };
          this.#recordEvent(runtimeEvent);
          this.#callbacks.onRuntimeError?.(runtimeEvent);
        } catch {
          // Never interfere with host console.error execution
        }
        original(...args);
      };
    }
  }

  destroy(): void {
    if (!this.#started) {
      return;
    }
    this.#started = false;

    this.#win.removeEventListener("error", this.#onWindowError);
    this.#win.removeEventListener(
      "unhandledrejection",
      this.#onUnhandledRejection
    );
    this.#doc.removeEventListener(PEV_HMR_EVENT_NAME, this.#onHmrEvent);

    if (this.#originalConsoleError) {
      const targetConsole =
        (this.#win as unknown as { console?: Console }).console ?? console;
      if (targetConsole) {
        targetConsole.error = this.#originalConsoleError;
      }
      this.#originalConsoleError = null;
    }
  }

  #recordEvent(event: RuntimeEvent): void {
    this.#observedEvents.push(event);
    // Keep memory bounded while preserving recent diagnostics
    if (this.#observedEvents.length > 200) {
      this.#observedEvents.splice(0, this.#observedEvents.length - 200);
    }
  }

  /**
   * Captures a pre-edit `RuntimeBaseline` right before applying a patch so
   * pre-existing errors and pre-existing layout anomalies are excluded from diffs.
   */
  captureBaseline(input: CaptureBaselineInput): RuntimeBaseline {
    const fingerprints = new Set<string>();
    for (const ev of this.#observedEvents) {
      fingerprints.add(ev.fingerprint);
    }

    // Include any pre-existing layout anomalies so they are NOT falsely flagged post-edit
    const existingLayoutAnomalies = detectSuspectedLayoutAnomalies(
      input.targetElement,
      this.#doc
    );
    for (const anomaly of existingLayoutAnomalies) {
      fingerprints.add(anomaly.fingerprint);
    }

    if (input.targetElement) {
      const rect = readElementRect(input.targetElement);
      if (rect) {
        this.#baselineRects.set(input.changeId, rect);
      }
    }

    this.#activeChangeId = input.changeId;
    this.#activeExpectedFiles = [...input.expectedFiles];
    this.#crossedFullReload = false;

    return {
      changeId: input.changeId,
      tabId: this.#tabId,
      documentId: this.#documentId,
      pageGeneration: this.#pageGeneration,
      capturedAt: new Date().toISOString(),
      expectedFiles: [...input.expectedFiles],
      viewport: {
        width: this.#win.innerWidth ?? 0,
        height: this.#win.innerHeight ?? 0,
      },
      existingFingerprints: Array.from(fingerprints),
    };
  }

  /**
   * Constructs a `RuntimeObservation` snapshot combining observed runtime/compile
   * errors and fresh suspected layout anomalies for the active change.
   */
  buildObservation(options: BuildObservationOptions): RuntimeObservation {
    const changeKey = options.changeId ?? this.#activeChangeId ?? undefined;
    const baselineRect = changeKey ? this.#baselineRects.get(changeKey) ?? null : null;

    const layoutAnomalies = detectSuspectedLayoutAnomalies(
      options.targetElement,
      this.#doc,
      baselineRect
    );

    const events: RuntimeEvent[] = [
      ...this.#observedEvents,
      ...layoutAnomalies,
      ...(options.extraEvents ?? []),
    ];

    return {
      tabId: this.#tabId,
      documentId: this.#documentId,
      pageGeneration: this.#pageGeneration,
      observedAt: new Date().toISOString(),
      updateApplied: options.updateApplied,
      ...(options.appliedFiles !== undefined
        ? { appliedFiles: [...options.appliedFiles] }
        : {}),
      crossedFullReload: options.crossedFullReload ?? this.#crossedFullReload,
      ...(options.pageUnstable !== undefined
        ? { pageUnstable: options.pageUnstable }
        : {}),
      ...(options.timedOut !== undefined ? { timedOut: options.timedOut } : {}),
      events,
    };
  }
}
