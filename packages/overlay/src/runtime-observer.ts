import type {
  HmrBridgeEvent,
  ObservationSequence,
  RectSnapshot,
  RuntimeBaseline,
  RuntimeDiagnosticKind,
  RuntimeEvent,
  RuntimeObservation,
  ViewportSnapshot,
} from "@pev/protocol";
import { PEV_LOC_ATTR, decodePevLoc } from "@pev/core/loc";

export const PEV_HMR_EVENT_NAME = "pev:hmr-event";
export const PEV_PENDING_RELOAD_STORAGE_KEY = "pev:pending-reload";

export interface PendingReloadExternalSessionEntry {
  changeId: string;
  expectedFiles: string[];
  baselineReady: boolean;
}

export interface PendingReloadMarker {
  changeId: string;
  tabId: string;
  documentId?: string;
  pageGeneration: number;
  expectedFiles: string[];
  markedAt: string;
  /** Non-sensitive pre-reload viewport captured right before full reload. */
  preReloadViewport?: ViewportSnapshot;
  /** Non-sensitive pre-reload diagnostic fingerprints captured right before full reload. */
  preReloadFingerprints?: string[];
  /** Optional files reported by Vite `before_full_reload`. */
  reloadFiles?: string[];
  /** Optional non-sensitive SHA-256 file hashes reported by Vite `before_full_reload`. */
  reloadFileHashes?: Record<string, string>;
  /** Active external verification sessions tracked on this tab before full reload. */
  externalSessions?: PendingReloadExternalSessionEntry[];
}

export interface PreUpdateBaselineSnapshot {
  capturedAt: string;
  tabId: string;
  documentId: string;
  pageGeneration: number;
  viewport: ViewportSnapshot;
  existingFingerprints: string[];
  eventSeq: number;
  files?: string[];
}

export interface BuildExternalObservationOptions extends BuildObservationOptions {
  /** Exclude compile_error events recorded at or before this event sequence (resolved by a clean after_update). */
  excludeCompileErrorsAtOrBeforeSeq?: number;
  /**
   * For subsequent edit rounds in the same external session, exclude earlier-round
   * post-baseline errors recorded at or before this sequence while still forwarding
   * pre-existing baseline events (so Daemon baseline diffing remains authoritative).
   */
  excludeNonBaselineErrorsAtOrBeforeSeq?: number;
  /**
   * Files whose HMR version binding failed strictly (e.g. missing/unmatched
   * update timestamp); DOM `[data-pev-loc]` fallback must skip these files so
   * stale/newer rendered hashes are never attached to an unproven update.
   */
  excludeDomFallbackFiles?: readonly string[];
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
  appliedFileHashes?: Record<string, string>;
  crossedFullReload?: boolean;
  pageUnstable?: boolean;
  timedOut?: boolean;
  sequence?: ObservationSequence;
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

/**
 * Returns true ONLY when `updatedFiles` matches `expectedFiles` by exact web-root
 * relative path (never unsafe suffix matching across different directories), or when
 * an `/@fs/` or drive-letter absolute path must be forwarded to Daemon for authoritative
 * projectRoot-relative verification. Empty `expectedFiles` returns false.
 */
export function matchesExpectedHmrFiles(
  expectedFiles: readonly string[],
  updatedFiles?: readonly string[]
): boolean {
  const expectedSet = new Set(
    expectedFiles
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

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

/**
 * Sanitizes an optional map of file path -> 64-char SHA-256 hex digest.
 * Returns a fresh lowercase-hex map, or `undefined` when no valid entries exist.
 */
export function sanitizeFileHashes(
  raw: unknown
): Record<string, string> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const trimmedKey = key.trim();
    if (
      trimmedKey.length > 0 &&
      typeof value === "string" &&
      SHA256_HEX_RE.test(value)
    ) {
      out[trimmedKey] = value.toLowerCase();
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

/**
 * Pure-browser helper that collects rendered `[data-pev-loc]` file hashes for
 * explicitly named non-wildcard `targetFiles`.
 *
 * S2 / S3 invariants:
 * - NEVER runs for wildcard `"*"` or empty `targetFiles`
 * - Uses exact normalized project-relative path matching (NEVER blind suffix matching)
 * - Omits any file when rendered DOM elements disagree on its SHA-256 hash
 */
export function collectDomLocFileHashes(
  doc: Document | null | undefined,
  targetFiles: readonly string[]
): Record<string, string> {
  if (!doc || typeof doc.querySelectorAll !== "function") {
    return {};
  }
  if (targetFiles.length === 0) {
    return {};
  }

  const targetSet = new Set<string>();
  for (const rawTarget of targetFiles) {
    const trimmed = rawTarget.trim();
    if (trimmed === "*") {
      return {};
    }
    if (trimmed.length === 0) {
      continue;
    }
    const parsed = normalizeBrowserHmrPath(trimmed);
    if (
      !parsed.isAbsoluteFs &&
      parsed.normalized.length > 0 &&
      !parsed.normalized.split("/").includes("..")
    ) {
      targetSet.add(parsed.normalized);
    }
  }
  if (targetSet.size === 0) {
    return {};
  }

  const hashByFile = new Map<string, string | null>();
  const elements = doc.querySelectorAll(`[${PEV_LOC_ATTR}]`);
  for (let i = 0; i < elements.length; i += 1) {
    const element = elements[i]!;
    const rawAttr = element.getAttribute(PEV_LOC_ATTR);
    if (!rawAttr) {
      continue;
    }
    const payload = decodePevLoc(rawAttr);
    if (!payload || !SHA256_HEX_RE.test(payload.h)) {
      continue;
    }
    const parsedFile = normalizeBrowserHmrPath(payload.f);
    if (
      parsedFile.isAbsoluteFs ||
      parsedFile.normalized.length === 0 ||
      parsedFile.normalized.split("/").includes("..") ||
      !targetSet.has(parsedFile.normalized)
    ) {
      continue;
    }
    const normalizedHash = payload.h.toLowerCase();
    const existing = hashByFile.get(parsedFile.normalized);
    if (existing === undefined) {
      hashByFile.set(parsedFile.normalized, normalizedHash);
    } else if (existing !== null && existing !== normalizedHash) {
      // Mixed hashes for the same file in rendered DOM: omit so we never lie.
      hashByFile.set(parsedFile.normalized, null);
    }
  }

  const out: Record<string, string> = {};
  for (const [file, hash] of hashByFile.entries()) {
    if (hash !== null) {
      out[file] = hash;
    }
  }
  return out;
}

function isHmrBridgeEvent(value: unknown): value is HmrBridgeEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.kind !== "string" ||
    typeof record.timestamp !== "string" ||
    (record.kind !== "before_update" &&
      record.kind !== "after_update" &&
      record.kind !== "compile_error" &&
      record.kind !== "before_full_reload" &&
      record.kind !== "ws_disconnect" &&
      record.kind !== "ws_connect")
  ) {
    return false;
  }
  if (record.fileHashes !== undefined) {
    if (
      typeof record.fileHashes !== "object" ||
      record.fileHashes === null ||
      Array.isArray(record.fileHashes)
    ) {
      return false;
    }
    for (const [key, val] of Object.entries(
      record.fileHashes as Record<string, unknown>
    )) {
      if (
        key.trim().length === 0 ||
        typeof val !== "string" ||
        !SHA256_HEX_RE.test(val)
      ) {
        return false;
      }
    }
  }
  if (record.unverifiedFiles !== undefined) {
    if (
      !Array.isArray(record.unverifiedFiles) ||
      !record.unverifiedFiles.every((entry) => typeof entry === "string")
    ) {
      return false;
    }
  }
  return true;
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
    const parsedViewport =
      typeof rec.preReloadViewport === "object" &&
      rec.preReloadViewport !== null &&
      typeof (rec.preReloadViewport as Record<string, unknown>).width === "number" &&
      typeof (rec.preReloadViewport as Record<string, unknown>).height === "number"
        ? {
            width: (rec.preReloadViewport as Record<string, unknown>).width as number,
            height: (rec.preReloadViewport as Record<string, unknown>).height as number,
          }
        : undefined;

    const parsedExternalSessions: PendingReloadExternalSessionEntry[] | undefined =
      Array.isArray(rec.externalSessions)
        ? rec.externalSessions
            .filter(
              (item): item is Record<string, unknown> =>
                typeof item === "object" &&
                item !== null &&
                typeof (item as Record<string, unknown>).changeId === "string" &&
                ((item as Record<string, unknown>).changeId as string).length > 0
            )
            .map((item) => ({
              changeId: item.changeId as string,
              expectedFiles: Array.isArray(item.expectedFiles)
                ? item.expectedFiles.filter((f): f is string => typeof f === "string")
                : [],
              baselineReady: item.baselineReady === true,
            }))
        : undefined;

    const parsedReloadFileHashes = sanitizeFileHashes(rec.reloadFileHashes);

    return {
      changeId: rec.changeId,
      tabId: rec.tabId,
      ...(typeof rec.documentId === "string" && rec.documentId.length > 0
        ? { documentId: rec.documentId }
        : {}),
      pageGeneration: rec.pageGeneration,
      expectedFiles: Array.isArray(rec.expectedFiles)
        ? rec.expectedFiles.filter((f): f is string => typeof f === "string")
        : [],
      markedAt:
        typeof rec.markedAt === "string" ? rec.markedAt : new Date().toISOString(),
      ...(parsedViewport ? { preReloadViewport: parsedViewport } : {}),
      ...(Array.isArray(rec.preReloadFingerprints)
        ? {
            preReloadFingerprints: rec.preReloadFingerprints.filter(
              (fp): fp is string => typeof fp === "string"
            ),
          }
        : {}),
      ...(Array.isArray(rec.reloadFiles)
        ? {
            reloadFiles: rec.reloadFiles.filter(
              (f): f is string => typeof f === "string"
            ),
          }
        : {}),
      ...(parsedReloadFileHashes
        ? { reloadFileHashes: parsedReloadFileHashes }
        : {}),
      ...(parsedExternalSessions && parsedExternalSessions.length > 0
        ? { externalSessions: parsedExternalSessions }
        : {}),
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
    const safeReloadFileHashes = sanitizeFileHashes(marker.reloadFileHashes);
    // Only non-sensitive reload tracking metadata — NEVER stores any token!
    const safePayload: PendingReloadMarker = {
      changeId: marker.changeId,
      tabId: marker.tabId,
      ...(marker.documentId ? { documentId: marker.documentId } : {}),
      pageGeneration: marker.pageGeneration,
      expectedFiles: [...marker.expectedFiles],
      markedAt: marker.markedAt,
      ...(marker.preReloadViewport
        ? {
            preReloadViewport: {
              width: marker.preReloadViewport.width,
              height: marker.preReloadViewport.height,
            },
          }
        : {}),
      ...(marker.preReloadFingerprints
        ? { preReloadFingerprints: [...marker.preReloadFingerprints] }
        : {}),
      ...(marker.reloadFiles ? { reloadFiles: [...marker.reloadFiles] } : {}),
      ...(safeReloadFileHashes ? { reloadFileHashes: safeReloadFileHashes } : {}),
      ...(marker.externalSessions && marker.externalSessions.length > 0
        ? {
            externalSessions: marker.externalSessions.map((entry) => ({
              changeId: entry.changeId,
              expectedFiles: [...entry.expectedFiles],
              baselineReady: entry.baselineReady,
            })),
          }
        : {}),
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
  #reloadingForHmr = false;
  #pendingReloadOnStartup: PendingReloadMarker | null = null;

  #eventSeq = 0;
  #lastBeforeUpdateSeq = 0;
  #latestPreUpdateSnapshot: PreUpdateBaselineSnapshot | null = null;
  readonly #observedEvents: Array<{ seq: number; event: RuntimeEvent }> = [];
  readonly #baselineRects = new Map<string, RectSnapshot>();
  readonly #externalSessions = new Map<
    string,
    {
      expectedFiles: string[];
      baselineFingerprints: Set<string>;
      baselineReady: boolean;
    }
  >();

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
    const rawDetail = (rawEvent as CustomEvent<unknown>).detail;
    if (!isHmrBridgeEvent(rawDetail)) {
      return;
    }

    const sanitizedFileHashes = sanitizeFileHashes(rawDetail.fileHashes);
    const sanitizedUnverifiedFiles = Array.isArray(rawDetail.unverifiedFiles)
      ? rawDetail.unverifiedFiles
          .map((file) => file.trim())
          .filter((file) => file.length > 0 && file !== "*")
      : undefined;
    const detail: HmrBridgeEvent =
      rawDetail.fileHashes !== undefined ||
      rawDetail.unverifiedFiles !== undefined
        ? (() => {
            const copy: HmrBridgeEvent = { ...rawDetail };
            if (sanitizedFileHashes) {
              copy.fileHashes = sanitizedFileHashes;
            } else {
              delete copy.fileHashes;
            }
            if (sanitizedUnverifiedFiles && sanitizedUnverifiedFiles.length > 0) {
              copy.unverifiedFiles = sanitizedUnverifiedFiles;
            } else {
              delete copy.unverifiedFiles;
            }
            return copy;
          })()
        : rawDetail;

    let runtimeEvent: RuntimeEvent | undefined;

    if (detail.kind === "before_update") {
      this.#lastBeforeUpdateSeq = this.#eventSeq;
      this.#latestPreUpdateSnapshot = this.captureSnapshot(detail.files);
    } else if (detail.kind === "compile_error") {
      // Capture pre-compile baseline snapshot BEFORE recording the new compile error
      // so a racing external session never launders the compile error into pre-existing fingerprints.
      if (this.#latestPreUpdateSnapshot === null) {
        this.#latestPreUpdateSnapshot = this.captureSnapshot(detail.files);
      }
      const message = detail.errorMessage || "Vite compile error";
      const sourceFile = detail.id || detail.files?.[0];
      runtimeEvent = {
        kind: "compile_error",
        fingerprint: computeRuntimeFingerprint(
          "compile_error",
          message,
          sourceFile
        ),
        message,
        ...(detail.errorStack ? { stack: detail.errorStack } : {}),
        ...(sourceFile ? { sourceFile } : {}),
        timestamp: detail.timestamp || new Date().toISOString(),
      };
      this.#recordEvent(runtimeEvent);
    } else if (detail.kind === "before_full_reload") {
      this.#crossedFullReload = true;
      this.#reloadingForHmr = true;
      const preReloadSnapshot = this.captureSnapshot(detail.files);
      const trackedExternals: PendingReloadExternalSessionEntry[] = [];
      for (const [changeId, entry] of this.#externalSessions.entries()) {
        trackedExternals.push({
          changeId,
          expectedFiles: [...entry.expectedFiles],
          baselineReady: entry.baselineReady,
        });
      }
      if (
        this.#activeChangeId ||
        trackedExternals.length > 0 ||
        this.#started
      ) {
        writePendingReloadMarker(this.#win, {
          changeId: this.#activeChangeId ?? "",
          tabId: this.#tabId,
          documentId: this.#documentId,
          pageGeneration: this.#pageGeneration,
          expectedFiles: this.#activeChangeId ? this.#activeExpectedFiles : [],
          markedAt: detail.timestamp || new Date().toISOString(),
          preReloadViewport: preReloadSnapshot.viewport,
          preReloadFingerprints: preReloadSnapshot.existingFingerprints,
          ...(detail.files ? { reloadFiles: detail.files } : {}),
          ...(sanitizedFileHashes ? { reloadFileHashes: sanitizedFileHashes } : {}),
          ...(trackedExternals.length > 0
            ? { externalSessions: trackedExternals }
            : {}),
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
      if (pendingReload.changeId.length > 0) {
        this.#activeChangeId = pendingReload.changeId;
        this.#activeExpectedFiles = [...pendingReload.expectedFiles];
      }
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
    return matchesExpectedHmrFiles(this.#activeExpectedFiles, updatedFiles);
  }

  collectDomFileHashes(targetFiles: readonly string[]): Record<string, string> {
    return collectDomLocFileHashes(this.#doc, targetFiles);
  }

  get crossedFullReload(): boolean {
    return this.#crossedFullReload;
  }

  get isReloadingForHmr(): boolean {
    return this.#reloadingForHmr;
  }

  get currentEventSeq(): number {
    return this.#eventSeq;
  }

  get lastBeforeUpdateSeq(): number {
    return this.#lastBeforeUpdateSeq;
  }

  consumeLatestPreUpdateSnapshot(): PreUpdateBaselineSnapshot | null {
    const snap = this.#latestPreUpdateSnapshot;
    this.#latestPreUpdateSnapshot = null;
    return snap;
  }

  /**
   * Captures a non-mutating snapshot of authentic browser viewport and current
   * diagnostic fingerprints (including pre-existing layout anomalies) without
   * altering fast-path `activeChangeId`.
   */
  captureSnapshot(files?: readonly string[]): PreUpdateBaselineSnapshot {
    const fingerprints = new Set<string>();
    for (const entry of this.#observedEvents) {
      fingerprints.add(entry.event.fingerprint);
    }

    const existingLayoutAnomalies = detectSuspectedLayoutAnomalies(
      null,
      this.#doc
    );
    for (const anomaly of existingLayoutAnomalies) {
      fingerprints.add(anomaly.fingerprint);
    }

    return {
      capturedAt: new Date().toISOString(),
      tabId: this.#tabId,
      documentId: this.#documentId,
      pageGeneration: this.#pageGeneration,
      viewport: {
        width: this.#win.innerWidth ?? 0,
        height: this.#win.innerHeight ?? 0,
      },
      existingFingerprints: Array.from(fingerprints),
      eventSeq: this.#eventSeq,
      ...(files ? { files: [...files] } : {}),
    };
  }

  buildBaselineFromSnapshot(
    changeId: string,
    expectedFiles: readonly string[],
    snapshot: PreUpdateBaselineSnapshot
  ): RuntimeBaseline {
    return {
      changeId,
      tabId: snapshot.tabId,
      documentId: snapshot.documentId,
      pageGeneration: snapshot.pageGeneration,
      capturedAt: snapshot.capturedAt,
      expectedFiles: [...expectedFiles],
      viewport: {
        width: snapshot.viewport.width,
        height: snapshot.viewport.height,
      },
      existingFingerprints: [...snapshot.existingFingerprints],
    };
  }

  trackExternalSession(
    changeId: string,
    expectedFiles: readonly string[],
    options: {
      baselineFingerprints?: readonly string[];
      baselineReady?: boolean;
    } = {}
  ): void {
    const existing = this.#externalSessions.get(changeId);
    const baselineFingerprints = options.baselineFingerprints
      ? new Set(options.baselineFingerprints)
      : existing?.baselineFingerprints ?? new Set<string>();
    const baselineReady =
      options.baselineReady !== undefined
        ? options.baselineReady
        : existing?.baselineReady ?? false;
    this.#externalSessions.set(changeId, {
      expectedFiles: [...expectedFiles],
      baselineFingerprints,
      baselineReady,
    });
  }

  untrackExternalSession(changeId: string): void {
    this.#externalSessions.delete(changeId);
  }

  hasNewRuntimeErrorForExternalSession(
    changeId: string,
    event: RuntimeEvent
  ): boolean {
    const tracked = this.#externalSessions.get(changeId);
    if (!tracked) {
      return false;
    }
    return !tracked.baselineFingerprints.has(event.fingerprint);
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
    this.#eventSeq += 1;
    this.#observedEvents.push({ seq: this.#eventSeq, event });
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
    for (const entry of this.#observedEvents) {
      fingerprints.add(entry.event.fingerprint);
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
      ...this.#observedEvents.map((entry) => entry.event),
      ...layoutAnomalies,
      ...(options.extraEvents ?? []),
    ];

    const sanitizedAppliedFileHashes = sanitizeFileHashes(
      options.appliedFileHashes
    );

    return {
      tabId: this.#tabId,
      documentId: this.#documentId,
      pageGeneration: this.#pageGeneration,
      observedAt: new Date().toISOString(),
      updateApplied: options.updateApplied,
      ...(options.appliedFiles !== undefined
        ? { appliedFiles: [...options.appliedFiles] }
        : {}),
      ...(sanitizedAppliedFileHashes
        ? { appliedFileHashes: sanitizedAppliedFileHashes }
        : {}),
      crossedFullReload: options.crossedFullReload ?? this.#crossedFullReload,
      ...(options.pageUnstable !== undefined
        ? { pageUnstable: options.pageUnstable }
        : {}),
      ...(options.timedOut !== undefined ? { timedOut: options.timedOut } : {}),
      ...(options.sequence !== undefined
        ? { sequence: { ...options.sequence } }
        : {}),
      events,
    };
  }

  /**
   * Constructs a `RuntimeObservation` for an external verification session,
   * optionally excluding compile errors or earlier-round post-baseline errors
   * that were superseded by a clean subsequent HMR update while preserving
   * pre-existing baseline events for Daemon-side fingerprint diffing.
   */
  buildExternalObservation(
    options: BuildExternalObservationOptions
  ): RuntimeObservation {
    const tracked = options.changeId
      ? this.#externalSessions.get(options.changeId)
      : undefined;
    const baselineFingerprints = tracked?.baselineFingerprints;
    const excludeCompileSeq = options.excludeCompileErrorsAtOrBeforeSeq ?? 0;
    const excludePostBaselineSeq =
      options.excludeNonBaselineErrorsAtOrBeforeSeq ?? 0;

    const filteredEvents: RuntimeEvent[] = [];
    for (const entry of this.#observedEvents) {
      if (
        excludeCompileSeq > 0 &&
        entry.event.kind === "compile_error" &&
        entry.seq <= excludeCompileSeq
      ) {
        continue;
      }
      if (
        excludePostBaselineSeq > 0 &&
        entry.seq <= excludePostBaselineSeq &&
        (!baselineFingerprints ||
          !baselineFingerprints.has(entry.event.fingerprint))
      ) {
        continue;
      }
      filteredEvents.push(entry.event);
    }

    const layoutAnomalies = detectSuspectedLayoutAnomalies(null, this.#doc);
    const events: RuntimeEvent[] = [
      ...filteredEvents,
      ...layoutAnomalies,
      ...(options.extraEvents ?? []),
    ];

    const resolvedHashes: Record<string, string> = {};
    const coveredNormalizedPaths = new Set<string>();
    const explicitHashes = sanitizeFileHashes(options.appliedFileHashes);
    if (explicitHashes) {
      for (const [key, hash] of Object.entries(explicitHashes)) {
        resolvedHashes[key] = hash;
        const parsed = normalizeBrowserHmrPath(key);
        if (!parsed.isAbsoluteFs && parsed.normalized.length > 0) {
          coveredNormalizedPaths.add(parsed.normalized);
        }
      }
    }

    const excludedDomFallbackPaths = new Set<string>();
    if (options.excludeDomFallbackFiles) {
      for (const rawExcluded of options.excludeDomFallbackFiles) {
        const trimmed = rawExcluded.trim();
        if (trimmed.length === 0) {
          continue;
        }
        const parsed = normalizeBrowserHmrPath(trimmed);
        if (!parsed.isAbsoluteFs && parsed.normalized.length > 0) {
          excludedDomFallbackPaths.add(parsed.normalized);
        }
      }
    }

    // Pure-browser [data-pev-loc] fallback ONLY for explicitly named (non-wildcard)
    // files in `options.appliedFiles` when the update actually applied (NEVER wildcard "*"),
    // and NEVER for files whose HMR bridge version binding failed strictly.
    if (
      options.updateApplied &&
      options.appliedFiles &&
      options.appliedFiles.length > 0 &&
      !options.appliedFiles.some((file) => file.trim() === "*")
    ) {
      const missingExplicitFiles: string[] = [];
      for (const rawFile of options.appliedFiles) {
        const trimmed = rawFile.trim();
        if (trimmed.length === 0) {
          continue;
        }
        const parsed = normalizeBrowserHmrPath(trimmed);
        if (
          !parsed.isAbsoluteFs &&
          parsed.normalized.length > 0 &&
          !coveredNormalizedPaths.has(parsed.normalized) &&
          !excludedDomFallbackPaths.has(parsed.normalized)
        ) {
          missingExplicitFiles.push(parsed.normalized);
        }
      }
      if (missingExplicitFiles.length > 0) {
        const domHashes = collectDomLocFileHashes(
          this.#doc,
          missingExplicitFiles
        );
        for (const [file, hash] of Object.entries(domHashes)) {
          if (!coveredNormalizedPaths.has(file)) {
            resolvedHashes[file] = hash;
            coveredNormalizedPaths.add(file);
          }
        }
      }
    }

    return {
      tabId: this.#tabId,
      documentId: this.#documentId,
      pageGeneration: this.#pageGeneration,
      observedAt: new Date().toISOString(),
      updateApplied: options.updateApplied,
      ...(options.appliedFiles !== undefined
        ? { appliedFiles: [...options.appliedFiles] }
        : {}),
      ...(Object.keys(resolvedHashes).length > 0
        ? { appliedFileHashes: resolvedHashes }
        : {}),
      crossedFullReload: options.crossedFullReload ?? false,
      ...(options.pageUnstable !== undefined
        ? { pageUnstable: options.pageUnstable }
        : {}),
      ...(options.timedOut !== undefined ? { timedOut: options.timedOut } : {}),
      ...(options.sequence !== undefined
        ? { sequence: { ...options.sequence } }
        : {}),
      events,
    };
  }
}
