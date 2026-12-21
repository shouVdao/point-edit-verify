import type {
  ExternalBrowserBaselineStatus,
  HmrBridgeEvent,
  ObservationDeliveryFailure,
  ObservationDeliveryFailureKind,
  ObservationSequence,
  PendingExternalVerificationSession,
  RuntimeEvent,
  RuntimeObservation,
  VerificationEvidence,
} from "@pev/protocol";
import { PevApiError, type PevApiClient } from "./api-client.js";
import {
  matchesExpectedHmrFiles,
  sanitizeFileHashes,
  type PendingReloadMarker,
  type PreUpdateBaselineSnapshot,
  type RuntimeObserver,
} from "./runtime-observer.js";

export type { ObservationDeliveryFailure, ObservationDeliveryFailureKind };

const MAX_BUFFERED_HMR_EVENTS = 16;
const BUFFERED_HMR_TTL_MS = 30_000;
const POST_RELOAD_CONTEXT_TTL_MS = 30_000;
const RUNTIME_ERROR_FLUSH_DEBOUNCE_MS = 30;
const DEFAULT_MAX_DELIVERY_RETRIES = 4;
const DEFAULT_MAX_PENDING_DELIVERIES_PER_SESSION = 8;
const DEFAULT_PENDING_DELIVERY_TTL_MS = 60_000;

interface BufferedHmrEvent {
  seqId: number;
  kind: "after_update" | "compile_error";
  timestamp: string;
  timestampMs: number;
  files?: string[];
  fileHashes?: Record<string, string>;
  unverifiedFiles?: string[];
  beforeUpdateSeq: number;
  preUpdateSnapshot: PreUpdateBaselineSnapshot;
}

interface PendingObservationDelivery {
  readonly id: number;
  readonly observation: RuntimeObservation;
  readonly sequence: ObservationSequence;
  readonly preUpdateSnapshot?: PreUpdateBaselineSnapshot;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly marksReloadReplayed: boolean;
  attempts: number;
  lastError?: string;
}

interface DeliveryQueue {
  inFlight: PendingObservationDelivery | null;
  pending: PendingObservationDelivery[];
  lastConfirmedSequence?: ObservationSequence;
  permanentFailure?: ExternalSessionDeliveryFailure;
}

export interface ExternalSessionDeliveryFailure
  extends ObservationDeliveryFailure {
  readonly verificationId: string;
  readonly kind: ObservationDeliveryFailureKind;
  readonly sequence: ObservationSequence;
  readonly attempts: number;
  readonly reason: string;
  readonly failedAt: string;
}

export type ObservationRejectionCategory =
  | "stale_or_duplicate"
  | "version_mismatch"
  | "other";

export interface ExternalSessionObservationRejection {
  readonly verificationId: string;
  readonly category: ObservationRejectionCategory;
  readonly reason: string;
  readonly sequence: ObservationSequence;
  readonly rejectedAt: string;
  readonly evidenceStatus?: VerificationEvidence["status"];
}

export interface ExternalSessionDeliveryState {
  readonly verificationId: string;
  readonly pendingCount: number;
  readonly lastConfirmedSequence?: ObservationSequence;
  readonly permanentFailure?: ExternalSessionDeliveryFailure;
  readonly lastRejection?: ExternalSessionObservationRejection;
  readonly lastServerEvidence?: VerificationEvidence;
  readonly terminated?: boolean;
  readonly terminalReason?: string;
}

interface TrackedExternalSession {
  verificationId: string;
  watchedFiles: string[];
  createdAt: string;
  createdAtMs: number;
  expiresAt: string;
  baselineStatus: ExternalBrowserBaselineStatus;
  baselinePromise: Promise<boolean> | null;
  rejected: boolean;
  /** Number of matching update / full-reload rounds observed on this document. */
  confirmedUpdateRounds: number;
  /** True only when the latest causal round applied cleanly (false during compile_error). */
  lastRoundUpdateApplied: boolean;
  /** Monotonic per-session causal update round counter on the current document (S1). */
  currentUpdateRound: number;
  /** Monotonic per-round event sequence counter on the current document (S1). */
  currentEventSeq: number;
  /** Event sequence captured right before the latest matching HMR update. */
  lastRoundStartSeq: number;
  lastMatchedAppliedFiles?: string[];
  lastMatchedAppliedFileHashes?: Record<string, string>;
  lastMatchedUnverifiedFiles?: string[];
  observedCrossedFullReload: boolean;
  /** Highest buffered HMR event seqId already enqueued into deliveryQueue. */
  lastEnqueuedEventSeqId: number;
  reportedErrorFingerprints: Set<string>;
  /** Explicit in-flight + bounded FIFO pending observation queue (S5 / P1-A). */
  deliveryQueue: DeliveryQueue;
  /** Single-flight per-session delivery drain promise (prevents concurrent out-of-order POSTs). */
  drainPromise: Promise<void> | null;
  /** Normalized specific files covered by the observation that triggered `deliveryQueue.permanentFailure`. */
  permanentFailureFiles?: string[];
  permanentFailureReported: boolean;
  lastRejection?: ExternalSessionObservationRejection;
  lastServerEvidence?: VerificationEvidence;
  terminalReason?: string;
}

export interface ExternalSessionDeliveryStateChange {
  hasUnreportedFailure: boolean;
  activeFailures: ObservationDeliveryFailure[];
  activeRejections: ExternalSessionObservationRejection[];
}

export interface ExternalSessionObserverDeps {
  apiClient: PevApiClient;
  runtimeObserver: RuntimeObserver;
  /** Optional custom debounce delay (ms) for post-HMR runtime error follow-up reports. */
  runtimeErrorDebounceMs?: number;
  /** Maximum delivery attempts per queued observation before marking permanent failure (default 4). */
  maxDeliveryRetries?: number;
  /** Maximum queued unconfirmed observations per session (default 8). */
  maxPendingDeliveriesPerSession?: number;
  /** Maximum lifetime (ms) of a queued unconfirmed observation before expiry cleanup (default 60000). */
  pendingDeliveryTtlMs?: number;
  /** Optional notification hook invoked whenever a permanent delivery failure is recorded or cleared (S5). */
  onDeliveryStateChange?: (state: ExternalSessionDeliveryStateChange) => void;
}

function compareObservationSequence(
  a: ObservationSequence,
  b: ObservationSequence
): number {
  if (a.documentGeneration !== b.documentGeneration) {
    return a.documentGeneration - b.documentGeneration;
  }
  if (a.updateRound !== b.updateRound) {
    return a.updateRound - b.updateRound;
  }
  return a.eventSeq - b.eventSeq;
}

function cloneDeliveryFailure(
  failure: ExternalSessionDeliveryFailure
): ExternalSessionDeliveryFailure {
  return {
    verificationId: failure.verificationId,
    kind: failure.kind,
    sequence: { ...failure.sequence },
    attempts: failure.attempts,
    reason: failure.reason,
    failedAt: failure.failedAt,
  };
}

function cloneObservationRejection(
  rejection: ExternalSessionObservationRejection
): ExternalSessionObservationRejection {
  return {
    verificationId: rejection.verificationId,
    category: rejection.category,
    reason: rejection.reason,
    sequence: { ...rejection.sequence },
    rejectedAt: rejection.rejectedAt,
    ...(rejection.evidenceStatus !== undefined
      ? { evidenceStatus: rejection.evidenceStatus }
      : {}),
  };
}

function classifyObservationRejection(
  reason: string
): ObservationRejectionCategory {
  const lower = reason.toLowerCase();
  if (
    lower === "version_mismatch" ||
    lower === "stale_file_hash" ||
    lower === "missing_version_binding" ||
    lower === "file_hash_mismatch" ||
    /version|hash|binding|drift|superseded/.test(lower)
  ) {
    return "version_mismatch";
  }
  if (
    lower === "stale_sequence" ||
    lower === "duplicate_sequence" ||
    lower === "stale_generation" ||
    lower === "unrelated_file_ignored" ||
    lower.startsWith("legacy_")
  ) {
    return "stale_or_duplicate";
  }
  return "other";
}

function isSameDeliveryFailure(
  a: ObservationDeliveryFailure,
  b: ObservationDeliveryFailure
): boolean {
  return (
    a.verificationId === b.verificationId &&
    a.kind === b.kind &&
    a.attempts === b.attempts &&
    a.failedAt === b.failedAt &&
    a.reason === b.reason &&
    a.sequence.documentGeneration === b.sequence.documentGeneration &&
    a.sequence.updateRound === b.sequence.updateRound &&
    a.sequence.eventSeq === b.sequence.eventSeq
  );
}

function normalizeHashLookupKey(rawKey: string): {
  isAbsoluteFs: boolean;
  normalized: string;
} {
  const withoutQuery = (rawKey.split(/[?#]/, 1)[0] ?? rawKey)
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

function extractNormalizedSpecificFiles(
  files?: readonly string[]
): string[] | undefined {
  if (!files || files.length === 0) {
    return undefined;
  }
  const out = new Set<string>();
  for (const raw of files) {
    const trimmed = raw.trim();
    if (trimmed === "*") {
      return undefined;
    }
    if (trimmed.length === 0) {
      continue;
    }
    const parsed = normalizeHashLookupKey(trimmed);
    if (parsed.normalized.length > 0) {
      out.add(parsed.normalized);
    }
  }
  return out.size > 0 ? Array.from(out).sort() : undefined;
}

function doesObservationSupersedeFailure(
  verificationId: string,
  observation: RuntimeObservation,
  confirmedSequence: ObservationSequence,
  failure: ExternalSessionDeliveryFailure,
  failureFiles?: readonly string[]
): boolean {
  if (failure.verificationId !== verificationId) {
    return false;
  }
  if (compareObservationSequence(confirmedSequence, failure.sequence) <= 0) {
    return false;
  }
  if (!failureFiles || failureFiles.length === 0) {
    return true;
  }
  const confirmedFiles = extractNormalizedSpecificFiles(observation.appliedFiles);
  if (!confirmedFiles || confirmedFiles.length === 0) {
    return false;
  }
  const confirmedSet = new Set(confirmedFiles);
  return failureFiles.every((file) => confirmedSet.has(file));
}

function mergeReloadFileHashesWithDomPrecedence(
  markerHashes: Record<string, string> | undefined,
  domHashes: Record<string, string>
): Record<string, string> | undefined {
  const baseHashes = sanitizeFileHashes(markerHashes);
  const domEntries = Object.entries(domHashes);
  if (!baseHashes && domEntries.length === 0) {
    return undefined;
  }

  const merged: Record<string, string> = {};
  const domNormalizedKeys = new Set(domEntries.map(([file]) => file));

  if (baseHashes) {
    for (const [key, hash] of Object.entries(baseHashes)) {
      const parsed = normalizeHashLookupKey(key);
      if (!parsed.isAbsoluteFs && domNormalizedKeys.has(parsed.normalized)) {
        // Fresh post-reload DOM [data-pev-loc] hash supersedes pre-reload marker hash
        continue;
      }
      merged[key] = hash;
    }
  }

  for (const [file, hash] of domEntries) {
    merged[file] = hash;
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function parseIsoMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function hasSpecificFiles(files?: readonly string[]): files is string[] {
  if (!files || files.length === 0) {
    return false;
  }
  return files.some((file) => {
    const trimmed = file.trim();
    return trimmed.length > 0 && trimmed !== "*";
  });
}

function extractCompileErrorFiles(event: HmrBridgeEvent): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw?: string): void => {
    const trimmed = raw?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  if (event.files) {
    for (const f of event.files) {
      add(f);
    }
  }
  add(event.id);
  return out.length > 0 ? out : undefined;
}

function compileErrorMatchesSession(
  watchedFiles: readonly string[],
  eventFiles?: readonly string[]
): boolean {
  if (!hasSpecificFiles(eventFiles)) {
    // Unattributable compile error without a specific file: forward to Daemon so Core
    // can distinguish "page blocked" from an attributed regression.
    return true;
  }
  if (matchesExpectedHmrFiles(watchedFiles, eventFiles)) {
    return true;
  }
  // On POSIX (Linux/macOS), Vite `vite:error` reports OS absolute filesystem paths
  // (e.g. `/tmp/.../src/App.tsx` or `/private/var/.../src/App.tsx`) rather than `/@fs/`
  // or drive-letter paths. Forward leading-`/` candidates ending in `/<watchedFile>`
  // to Daemon so Core's `evaluateHmrFileAttribution` resolves them strictly against
  // `projectRoot` (never used to grant `checks_passed`).
  const expectedRelative = watchedFiles
    .map((file) =>
      file.replaceAll("\\", "/").trim().replace(/^\.\//, "").replace(/^\/+/, "")
    )
    .filter((file) => file.length > 0);
  if (expectedRelative.length === 0) {
    return false;
  }
  for (const rawFile of eventFiles) {
    const withoutQuery = (rawFile.split(/[?#]/, 1)[0] ?? rawFile)
      .replaceAll("\\", "/")
      .trim();
    if (!withoutQuery.startsWith("/")) {
      continue;
    }
    for (const expected of expectedRelative) {
      if (withoutQuery.endsWith(`/${expected}`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Browser-side coordinator for external verification sessions (v0.3 M1.2-6 + S1–S5).
 *
 * Responsibilities:
 * - Receives non-sensitive `pendingExternalSessions` from Daemon heartbeat responses
 * - Captures authentic `viewport` + pre-edit `existingFingerprints` and submits
 *   `POST /__pev/api/verify/baseline` over the existing Cookie+CSRF channel
 * - Assigns monotonic `(documentGeneration, updateRound, eventSeq)` tuples and serializes
 *   per-session deliveries so out-of-order responses cannot overwrite newer evidence (S1)
 * - Separates targeted full-reload file attribution from session re-subscription (S3)
 * - Checks explicit `compile_error` file attribution on both bound and raced paths (S4)
 * - Buffers unconfirmed frozen snapshots in a bounded retry queue with retry caps,
 *   expiry cleanup, and explicit permanent-failure marking (S5)
 * - Never mutates fast-path `activeChangeId`, never arms fast-path 5s `hmr_timeout`,
 *   and contains ZERO `node:*` imports.
 */
export class ExternalSessionObserver {
  readonly #apiClient: PevApiClient;
  readonly #runtimeObserver: RuntimeObserver;
  readonly #runtimeErrorDebounceMs: number;
  readonly #maxDeliveryRetries: number;
  readonly #maxPendingDeliveriesPerSession: number;
  readonly #pendingDeliveryTtlMs: number;
  readonly #onDeliveryStateChange:
    | ((state: ExternalSessionDeliveryStateChange) => void)
    | undefined;

  readonly #sessions = new Map<string, TrackedExternalSession>();
  readonly #recentHmrEvents: BufferedHmrEvent[] = [];
  readonly #reloadedSessionIds = new Set<string>();
  readonly #enqueuedReloadSessionIds = new Set<string>();
  readonly #pendingErrorFlushIds = new Set<string>();

  #bufferedEventSeq = 0;
  #nextDeliveryId = 0;
  #postReloadContext: {
    marker: PendingReloadMarker;
    markedAtMs: number;
    capturedAtMs: number;
  } | null = null;
  #errorFlushTimer: ReturnType<typeof setTimeout> | null = null;
  #disposed = false;

  constructor(deps: ExternalSessionObserverDeps) {
    this.#apiClient = deps.apiClient;
    this.#runtimeObserver = deps.runtimeObserver;
    this.#runtimeErrorDebounceMs =
      deps.runtimeErrorDebounceMs ?? RUNTIME_ERROR_FLUSH_DEBOUNCE_MS;
    this.#maxDeliveryRetries = Math.max(
      1,
      Math.floor(deps.maxDeliveryRetries ?? DEFAULT_MAX_DELIVERY_RETRIES)
    );
    this.#maxPendingDeliveriesPerSession = Math.max(
      1,
      Math.floor(
        deps.maxPendingDeliveriesPerSession ??
          DEFAULT_MAX_PENDING_DELIVERIES_PER_SESSION
      )
    );
    this.#pendingDeliveryTtlMs = Math.max(
      1_000,
      Math.floor(deps.pendingDeliveryTtlMs ?? DEFAULT_PENDING_DELIVERY_TTL_MS)
    );
    this.#onDeliveryStateChange = deps.onDeliveryStateChange;
  }

  getTrackedSessionIds(): string[] {
    return Array.from(this.#sessions.keys());
  }

  getActiveDeliveryFailures(): ObservationDeliveryFailure[] {
    const out: ObservationDeliveryFailure[] = [];
    for (const entry of this.#sessions.values()) {
      if (entry.deliveryQueue.permanentFailure) {
        out.push(cloneDeliveryFailure(entry.deliveryQueue.permanentFailure));
      }
    }
    return out;
  }

  getActiveObservationRejections(): ExternalSessionObservationRejection[] {
    const out: ExternalSessionObservationRejection[] = [];
    for (const entry of this.#sessions.values()) {
      if (entry.lastRejection) {
        out.push(cloneObservationRejection(entry.lastRejection));
      }
    }
    return out;
  }

  getUnreportedDeliveryFailures(): ObservationDeliveryFailure[] {
    const out: ObservationDeliveryFailure[] = [];
    for (const entry of this.#sessions.values()) {
      if (entry.deliveryQueue.permanentFailure && !entry.permanentFailureReported) {
        out.push(cloneDeliveryFailure(entry.deliveryQueue.permanentFailure));
      }
    }
    return out;
  }

  markDeliveryFailuresReported(
    failures: readonly ObservationDeliveryFailure[]
  ): void {
    for (const reported of failures) {
      if (!reported.verificationId) {
        continue;
      }
      const entry = this.#sessions.get(reported.verificationId);
      if (
        entry?.deliveryQueue.permanentFailure &&
        isSameDeliveryFailure(entry.deliveryQueue.permanentFailure, reported)
      ) {
        entry.permanentFailureReported = true;
      }
    }
  }

  getSessionDeliveryState(
    verificationId: string
  ): ExternalSessionDeliveryState | undefined {
    const entry = this.#sessions.get(verificationId);
    if (!entry) {
      return undefined;
    }
    const { deliveryQueue } = entry;
    return {
      verificationId: entry.verificationId,
      pendingCount:
        deliveryQueue.pending.length + (deliveryQueue.inFlight ? 1 : 0),
      ...(deliveryQueue.lastConfirmedSequence
        ? { lastConfirmedSequence: { ...deliveryQueue.lastConfirmedSequence } }
        : {}),
      ...(deliveryQueue.permanentFailure
        ? {
            permanentFailure: cloneDeliveryFailure(
              deliveryQueue.permanentFailure
            ),
          }
        : {}),
      ...(entry.lastRejection
        ? { lastRejection: cloneObservationRejection(entry.lastRejection) }
        : {}),
      ...(entry.lastServerEvidence
        ? { lastServerEvidence: structuredClone(entry.lastServerEvidence) }
        : {}),
      ...(entry.rejected ? { terminated: true } : {}),
      ...(entry.terminalReason !== undefined
        ? { terminalReason: entry.terminalReason }
        : {}),
    };
  }

  setPostReloadContext(marker: PendingReloadMarker | null): void {
    if (!marker) {
      this.#postReloadContext = null;
      return;
    }
    this.#postReloadContext = {
      marker,
      markedAtMs: parseIsoMs(marker.markedAt),
      capturedAtMs: Date.now(),
    };
  }

  /**
   * Reconciles active external sessions returned by `POST /__pev/api/tabs/heartbeat`,
   * completes real browser baseline handshakes, retries any queued unconfirmed
   * observations (S5), and replays raced HMR / full-reload events strictly bound to
   * each session's creation timestamp and `watchedFiles`.
   */
  async syncFromHeartbeat(
    pending: readonly PendingExternalVerificationSession[] | undefined
  ): Promise<void> {
    if (this.#disposed) {
      return;
    }

    this.#pruneStaleBuffers();

    const activeIds = new Set<string>();
    const tasks: Promise<void>[] = [];

    for (const item of pending ?? []) {
      activeIds.add(item.verificationId);
      let entry = this.#sessions.get(item.verificationId);
      if (!entry) {
        entry = {
          verificationId: item.verificationId,
          watchedFiles: [...item.watchedFiles],
          createdAt: item.createdAt,
          createdAtMs: parseIsoMs(item.createdAt),
          expiresAt: item.expiresAt,
          baselineStatus: item.baselineStatus,
          baselinePromise: null,
          rejected: false,
          confirmedUpdateRounds: 0,
          lastRoundUpdateApplied: false,
          currentUpdateRound: 0,
          currentEventSeq: 0,
          lastRoundStartSeq: 0,
          observedCrossedFullReload: false,
          lastEnqueuedEventSeqId: 0,
          reportedErrorFingerprints: new Set<string>(),
          deliveryQueue: {
            inFlight: null,
            pending: [],
          },
          drainPromise: null,
          permanentFailureReported: false,
        };
        this.#sessions.set(item.verificationId, entry);
      } else {
        entry.watchedFiles = [...item.watchedFiles];
        entry.expiresAt = item.expiresAt;
        if (item.baselineStatus === "ready") {
          entry.baselineStatus = "ready";
        }
      }

      if (entry.rejected) {
        continue;
      }

      this.#runtimeObserver.trackExternalSession(
        entry.verificationId,
        entry.watchedFiles,
        {
          baselineReady: entry.baselineStatus === "ready",
        }
      );

      tasks.push(this.#reconcileSession(entry));
    }

    let removedAnyState = false;
    for (const existingId of Array.from(this.#sessions.keys())) {
      if (!activeIds.has(existingId)) {
        const removed = this.#sessions.get(existingId);
        if (removed?.deliveryQueue.permanentFailure || removed?.lastRejection) {
          removedAnyState = true;
        }
        this.#sessions.delete(existingId);
        this.#pendingErrorFlushIds.delete(existingId);
        this.#reloadedSessionIds.delete(existingId);
        this.#enqueuedReloadSessionIds.delete(existingId);
        this.#runtimeObserver.untrackExternalSession(existingId);
      }
    }

    if (removedAnyState) {
      this.#notifyDeliveryStateChange();
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  /**
   * Processes a live Vite HMR bridge event for all tracked external sessions and
   * buffers it briefly so a racing external session created before the next heartbeat
   * is still captured with its authentic pre-update baseline snapshot.
   */
  handleHmrEvent(
    event: HmrBridgeEvent,
    preUpdateSnapshot: PreUpdateBaselineSnapshot | null
  ): { matchedTrackedSession: boolean; shouldTriggerHeartbeatSync: boolean } {
    if (this.#disposed) {
      return { matchedTrackedSession: false, shouldTriggerHeartbeatSync: false };
    }

    if (event.kind !== "after_update" && event.kind !== "compile_error") {
      return { matchedTrackedSession: false, shouldTriggerHeartbeatSync: false };
    }

    const nowMs = Date.now();
    const timestamp = event.timestamp || new Date(nowMs).toISOString();
    const timestampMs = parseIsoMs(timestamp) || nowMs;
    const eventFiles =
      event.kind === "compile_error"
        ? extractCompileErrorFiles(event)
        : event.files
          ? [...event.files]
          : undefined;
    const eventFileHashes = sanitizeFileHashes(event.fileHashes);
    const eventUnverifiedFiles =
      event.unverifiedFiles && event.unverifiedFiles.length > 0
        ? [...event.unverifiedFiles]
        : undefined;
    const snapshot =
      preUpdateSnapshot ?? this.#runtimeObserver.captureSnapshot(eventFiles);
    const beforeUpdateSeq = snapshot.eventSeq;

    this.#bufferedEventSeq += 1;
    const buffered: BufferedHmrEvent = {
      seqId: this.#bufferedEventSeq,
      kind: event.kind,
      timestamp,
      timestampMs,
      ...(eventFiles ? { files: eventFiles } : {}),
      ...(eventFileHashes ? { fileHashes: { ...eventFileHashes } } : {}),
      ...(eventUnverifiedFiles ? { unverifiedFiles: eventUnverifiedFiles } : {}),
      beforeUpdateSeq,
      preUpdateSnapshot: snapshot,
    };
    this.#recentHmrEvents.push(buffered);
    this.#pruneStaleBuffers(nowMs);

    let matchedTrackedSession = false;

    for (const entry of this.#sessions.values()) {
      if (entry.rejected) {
        continue;
      }
      if (
        event.kind === "compile_error" &&
        compileErrorMatchesSession(entry.watchedFiles, buffered.files)
      ) {
        matchedTrackedSession = true;
        entry.lastEnqueuedEventSeqId = Math.max(
          entry.lastEnqueuedEventSeqId,
          buffered.seqId
        );
        this.#enqueueCompileError(entry, buffered);
      } else if (
        event.kind === "after_update" &&
        buffered.files !== undefined &&
        matchesExpectedHmrFiles(entry.watchedFiles, buffered.files)
      ) {
        matchedTrackedSession = true;
        entry.lastEnqueuedEventSeqId = Math.max(
          entry.lastEnqueuedEventSeqId,
          buffered.seqId
        );
        this.#enqueueMatchedAfterUpdate(entry, buffered);
      }
    }

    // Trigger an immediate single-flight heartbeat whenever an HMR event arrives
    // without matching an already-tracked session so a newly opened external session
    // is discovered immediately and replays this buffered event with its pre-update baseline.
    return {
      matchedTrackedSession,
      shouldTriggerHeartbeatSync: !matchedTrackedSession,
    };
  }

  /**
   * Schedules a debounced follow-up observation when a new runtime error (e.g. from
   * debounced React Fast Refresh rendering) occurs after a matching HMR update or
   * full page reload for a tracked external session.
   */
  handleRuntimeError(event: RuntimeEvent): void {
    if (this.#disposed) {
      return;
    }
    let scheduledAny = false;
    for (const entry of this.#sessions.values()) {
      if (
        entry.rejected ||
        entry.confirmedUpdateRounds === 0 ||
        !entry.lastRoundUpdateApplied
      ) {
        continue;
      }
      if (
        !this.#runtimeObserver.hasNewRuntimeErrorForExternalSession(
          entry.verificationId,
          event
        )
      ) {
        continue;
      }
      if (entry.reportedErrorFingerprints.has(event.fingerprint)) {
        continue;
      }
      entry.reportedErrorFingerprints.add(event.fingerprint);
      this.#pendingErrorFlushIds.add(entry.verificationId);
      scheduledAny = true;
    }

    if (!scheduledAny) {
      return;
    }

    if (this.#runtimeErrorDebounceMs <= 0) {
      void this.#flushPendingRuntimeErrors();
      return;
    }

    if (this.#errorFlushTimer === null) {
      this.#errorFlushTimer = setTimeout(() => {
        this.#errorFlushTimer = null;
        void this.#flushPendingRuntimeErrors();
      }, this.#runtimeErrorDebounceMs);
    }
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#errorFlushTimer !== null) {
      clearTimeout(this.#errorFlushTimer);
      this.#errorFlushTimer = null;
    }
    for (const id of this.#sessions.keys()) {
      this.#runtimeObserver.untrackExternalSession(id);
    }
    this.#sessions.clear();
    this.#recentHmrEvents.length = 0;
    this.#reloadedSessionIds.clear();
    this.#enqueuedReloadSessionIds.clear();
    this.#pendingErrorFlushIds.clear();
    this.#postReloadContext = null;
  }

  async #reconcileSession(entry: TrackedExternalSession): Promise<void> {
    this.#pruneExpiredDeliveries(entry);

    // 1. Retry any previously queued unconfirmed observations before new work (S5).
    if (
      entry.deliveryQueue.inFlight !== null ||
      entry.deliveryQueue.pending.length > 0
    ) {
      await this.#drainPendingDeliveries(entry);
      if (this.#disposed || entry.rejected) {
        return;
      }
    }

    // 2. Check cross-full-reload match (both steady-state tracked and raced-before-heartbeat).
    if (
      this.#postReloadContext !== null &&
      !this.#reloadedSessionIds.has(entry.verificationId) &&
      !this.#enqueuedReloadSessionIds.has(entry.verificationId) &&
      this.#matchesPostReloadContext(entry, this.#postReloadContext)
    ) {
      const { marker } = this.#postReloadContext;
      const preReloadSnapshot: PreUpdateBaselineSnapshot | undefined =
        marker.preReloadViewport
          ? {
              capturedAt: marker.markedAt,
              tabId: marker.tabId,
              documentId: marker.documentId ?? this.#runtimeObserver.documentId,
              pageGeneration: marker.pageGeneration,
              viewport: marker.preReloadViewport,
              existingFingerprints: marker.preReloadFingerprints ?? [],
              eventSeq: 0,
              ...(marker.reloadFiles ? { files: marker.reloadFiles } : {}),
            }
          : undefined;

      if (marker.preReloadFingerprints) {
        this.#runtimeObserver.trackExternalSession(
          entry.verificationId,
          entry.watchedFiles,
          {
            baselineFingerprints: marker.preReloadFingerprints,
            baselineReady: entry.baselineStatus === "ready",
          }
        );
      }

      const sequence = this.#nextRoundSequence(entry);
      entry.confirmedUpdateRounds += 1;
      entry.lastRoundUpdateApplied = true;
      entry.observedCrossedFullReload = true;
      entry.lastRoundStartSeq = 0;
      if (marker.reloadFiles !== undefined) {
        entry.lastMatchedAppliedFiles = [...marker.reloadFiles];
      }
      entry.reportedErrorFingerprints.clear();

      // S2 + S3: ONLY collect/merge version hashes on targeted (non-wildcard) full reloads.
      // Freshly rendered post-reload DOM [data-pev-loc] hashes take precedence over pre-reload marker hashes.
      const isTargetedReload =
        hasSpecificFiles(marker.reloadFiles) &&
        !marker.reloadFiles.some((file) => file.trim() === "*");
      const reloadAppliedFileHashes = isTargetedReload
        ? mergeReloadFileHashesWithDomPrecedence(
            marker.reloadFileHashes,
            this.#runtimeObserver.collectDomFileHashes(marker.reloadFiles!)
          )
        : undefined;

      const observation = this.#runtimeObserver.buildExternalObservation({
        changeId: entry.verificationId,
        updateApplied: true,
        ...(marker.reloadFiles !== undefined
          ? { appliedFiles: marker.reloadFiles }
          : {}),
        ...(reloadAppliedFileHashes
          ? { appliedFileHashes: reloadAppliedFileHashes }
          : {}),
        crossedFullReload: true,
        sequence,
      });
      if (observation.appliedFileHashes) {
        entry.lastMatchedAppliedFileHashes = { ...observation.appliedFileHashes };
      } else {
        delete entry.lastMatchedAppliedFileHashes;
      }

      this.#enqueuedReloadSessionIds.add(entry.verificationId);
      this.#enqueueDelivery(entry, {
        observation,
        sequence,
        ...(preReloadSnapshot ? { preUpdateSnapshot: preReloadSnapshot } : {}),
        marksReloadReplayed: true,
      });
      await this.#drainPendingDeliveries(entry);
      return;
    }

    // 3. Check raced HMR events that arrived AFTER session creation but BEFORE this heartbeat.
    const racedEvent = this.#findLatestRacedHmrEvent(entry);
    if (racedEvent) {
      entry.lastEnqueuedEventSeqId = Math.max(
        entry.lastEnqueuedEventSeqId,
        racedEvent.seqId
      );
      if (racedEvent.kind === "compile_error") {
        this.#enqueueCompileError(entry, racedEvent);
      } else {
        this.#enqueueMatchedAfterUpdate(entry, racedEvent);
      }
      await this.#drainPendingDeliveries(entry);
      return;
    }

    // 4. Normal steady-state path: capture real browser viewport & fingerprints and upload baseline.
    if (entry.baselineStatus === "pending_browser") {
      await this.#ensureBaselineReady(entry);
    }
  }

  /**
   * S3: Active session list in PendingReloadMarker restores subscription context,
   * NOT automatic attribution. When `reloadFiles` contains specific file paths,
   * the session MUST match `reloadFiles` against `watchedFiles` even if it was
   * listed as active before the reload.
   */
  #matchesPostReloadContext(
    entry: TrackedExternalSession,
    ctx: {
      marker: PendingReloadMarker;
      markedAtMs: number;
      capturedAtMs: number;
    }
  ): boolean {
    const listed = ctx.marker.externalSessions?.some(
      (item) => item.changeId === entry.verificationId
    );

    if (hasSpecificFiles(ctx.marker.reloadFiles)) {
      if (!matchesExpectedHmrFiles(entry.watchedFiles, ctx.marker.reloadFiles)) {
        return false;
      }
      if (listed) {
        return true;
      }
      return !(
        ctx.markedAtMs > 0 &&
        entry.createdAtMs > 0 &&
        ctx.markedAtMs < entry.createdAtMs
      );
    }

    // Wildcard or unspecified full reload: forward observation for active/in-window
    // sessions so page errors are captured; Daemon/Core decides whether target files
    // have version confirmation or must remain full_reload_unattributed.
    if (listed) {
      return true;
    }
    if (
      ctx.markedAtMs > 0 &&
      entry.createdAtMs > 0 &&
      ctx.markedAtMs < entry.createdAtMs
    ) {
      return false;
    }
    return true;
  }

  #findLatestRacedHmrEvent(
    entry: TrackedExternalSession
  ): BufferedHmrEvent | null {
    let matched: BufferedHmrEvent | null = null;
    for (const ev of this.#recentHmrEvents) {
      if (ev.seqId <= entry.lastEnqueuedEventSeqId) {
        continue;
      }
      // Strictly ignore HMR events that occurred BEFORE this external session existed.
      if (entry.createdAtMs > 0 && ev.timestampMs < entry.createdAtMs) {
        continue;
      }
      if (
        (ev.kind === "compile_error" &&
          compileErrorMatchesSession(entry.watchedFiles, ev.files)) ||
        (ev.kind === "after_update" &&
          ev.files !== undefined &&
          matchesExpectedHmrFiles(entry.watchedFiles, ev.files))
      ) {
        matched = ev;
      }
    }
    return matched;
  }

  #nextRoundSequence(entry: TrackedExternalSession): ObservationSequence {
    entry.currentUpdateRound += 1;
    entry.currentEventSeq = 0;
    return {
      documentGeneration: this.#runtimeObserver.pageGeneration,
      updateRound: entry.currentUpdateRound,
      eventSeq: entry.currentEventSeq,
    };
  }

  #nextEventSequence(entry: TrackedExternalSession): ObservationSequence {
    if (entry.currentUpdateRound === 0) {
      entry.currentUpdateRound = 1;
    }
    entry.currentEventSeq += 1;
    return {
      documentGeneration: this.#runtimeObserver.pageGeneration,
      updateRound: entry.currentUpdateRound,
      eventSeq: entry.currentEventSeq,
    };
  }

  #enqueueCompileError(
    entry: TrackedExternalSession,
    buffered: BufferedHmrEvent
  ): void {
    entry.lastRoundUpdateApplied = false;
    this.#pendingErrorFlushIds.delete(entry.verificationId);
    const sequence = this.#nextRoundSequence(entry);
    const observation = this.#runtimeObserver.buildExternalObservation({
      changeId: entry.verificationId,
      updateApplied: false,
      ...(buffered.files !== undefined ? { appliedFiles: buffered.files } : {}),
      crossedFullReload: false,
      sequence,
    });
    this.#enqueueDelivery(entry, {
      observation,
      sequence,
      preUpdateSnapshot: buffered.preUpdateSnapshot,
      marksReloadReplayed: false,
    });
    void this.#drainPendingDeliveries(entry);
  }

  #enqueueMatchedAfterUpdate(
    entry: TrackedExternalSession,
    buffered: BufferedHmrEvent
  ): void {
    const isSubsequentRound = entry.confirmedUpdateRounds > 0;
    entry.confirmedUpdateRounds += 1;
    entry.lastRoundUpdateApplied = true;
    entry.lastRoundStartSeq = buffered.beforeUpdateSeq;
    if (buffered.files !== undefined) {
      entry.lastMatchedAppliedFiles = [...buffered.files];
    }
    entry.observedCrossedFullReload = false;
    entry.reportedErrorFingerprints.clear();

    const sequence = this.#nextRoundSequence(entry);
    const observation = this.#runtimeObserver.buildExternalObservation({
      changeId: entry.verificationId,
      updateApplied: true,
      ...(buffered.files !== undefined ? { appliedFiles: buffered.files } : {}),
      ...(buffered.fileHashes !== undefined
        ? { appliedFileHashes: buffered.fileHashes }
        : {}),
      ...(buffered.unverifiedFiles !== undefined
        ? { excludeDomFallbackFiles: buffered.unverifiedFiles }
        : {}),
      crossedFullReload: false,
      excludeCompileErrorsAtOrBeforeSeq: buffered.beforeUpdateSeq,
      ...(isSubsequentRound
        ? { excludeNonBaselineErrorsAtOrBeforeSeq: buffered.beforeUpdateSeq }
        : {}),
      sequence,
    });
    if (observation.appliedFileHashes) {
      entry.lastMatchedAppliedFileHashes = { ...observation.appliedFileHashes };
    } else {
      delete entry.lastMatchedAppliedFileHashes;
    }
    if (buffered.unverifiedFiles && buffered.unverifiedFiles.length > 0) {
      entry.lastMatchedUnverifiedFiles = [...buffered.unverifiedFiles];
    } else {
      delete entry.lastMatchedUnverifiedFiles;
    }
    this.#enqueueDelivery(entry, {
      observation,
      sequence,
      preUpdateSnapshot: buffered.preUpdateSnapshot,
      marksReloadReplayed: false,
    });
    void this.#drainPendingDeliveries(entry);
  }

  async #flushPendingRuntimeErrors(): Promise<void> {
    if (this.#disposed || this.#pendingErrorFlushIds.size === 0) {
      return;
    }
    const ids = Array.from(this.#pendingErrorFlushIds);
    this.#pendingErrorFlushIds.clear();

    for (const id of ids) {
      const entry = this.#sessions.get(id);
      if (
        !entry ||
        entry.rejected ||
        entry.confirmedUpdateRounds === 0 ||
        !entry.lastRoundUpdateApplied
      ) {
        continue;
      }
      const isSubsequentRound = entry.confirmedUpdateRounds > 1;
      const sequence = this.#nextEventSequence(entry);
      const observation = this.#runtimeObserver.buildExternalObservation({
        changeId: entry.verificationId,
        updateApplied: true,
        ...(entry.lastMatchedAppliedFiles !== undefined
          ? { appliedFiles: entry.lastMatchedAppliedFiles }
          : {}),
        ...(entry.lastMatchedAppliedFileHashes !== undefined
          ? { appliedFileHashes: entry.lastMatchedAppliedFileHashes }
          : {}),
        ...(entry.lastMatchedUnverifiedFiles !== undefined
          ? { excludeDomFallbackFiles: entry.lastMatchedUnverifiedFiles }
          : {}),
        crossedFullReload: entry.observedCrossedFullReload,
        excludeCompileErrorsAtOrBeforeSeq: entry.lastRoundStartSeq,
        ...(isSubsequentRound
          ? { excludeNonBaselineErrorsAtOrBeforeSeq: entry.lastRoundStartSeq }
          : {}),
        sequence,
      });
      this.#enqueueDelivery(entry, {
        observation,
        sequence,
        marksReloadReplayed: false,
      });
      await this.#drainPendingDeliveries(entry);
    }
  }

  #setPermanentFailure(
    entry: TrackedExternalSession,
    failure: Omit<ExternalSessionDeliveryFailure, "verificationId">,
    failureFiles?: readonly string[],
    notify = true
  ): void {
    entry.deliveryQueue.permanentFailure = {
      verificationId: entry.verificationId,
      kind: failure.kind,
      sequence: { ...failure.sequence },
      attempts: failure.attempts,
      reason: failure.reason,
      failedAt: failure.failedAt,
    };
    if (failureFiles && failureFiles.length > 0) {
      entry.permanentFailureFiles = [...failureFiles];
    } else {
      delete entry.permanentFailureFiles;
    }
    entry.permanentFailureReported = false;
    if (notify) {
      this.#notifyDeliveryStateChange();
    }
  }

  #notifyDeliveryStateChange(): void {
    if (!this.#onDeliveryStateChange || this.#disposed) {
      return;
    }
    const activeFailures = this.getActiveDeliveryFailures();
    const activeRejections = this.getActiveObservationRejections();
    const hasUnreportedFailure = this.getUnreportedDeliveryFailures().length > 0;
    this.#onDeliveryStateChange({
      hasUnreportedFailure,
      activeFailures,
      activeRejections,
    });
  }

  /**
   * Enforces `maxPendingDeliveriesPerSession` strictly on `deliveryQueue.pending`.
   * The active `deliveryQueue.inFlight` slot NEVER participates in capacity eviction.
   */
  #enforcePendingCapacity(
    entry: TrackedExternalSession,
    nowMs: number
  ): boolean {
    let evictedAny = false;
    while (
      entry.deliveryQueue.pending.length >
      this.#maxPendingDeliveriesPerSession
    ) {
      const dropped = entry.deliveryQueue.pending.shift()!;
      if (dropped.marksReloadReplayed) {
        this.#enqueuedReloadSessionIds.delete(entry.verificationId);
      }
      this.#setPermanentFailure(
        entry,
        {
          kind: "queue_capacity_evicted",
          sequence: dropped.sequence,
          attempts: dropped.attempts,
          reason:
            "Pending observation queue capacity exceeded; oldest unconfirmed snapshot evicted.",
          failedAt: new Date(nowMs).toISOString(),
        },
        extractNormalizedSpecificFiles(dropped.observation.appliedFiles),
        false
      );
      evictedAny = true;
    }
    return evictedAny;
  }

  #enqueueDelivery(
    entry: TrackedExternalSession,
    input: {
      observation: RuntimeObservation;
      sequence: ObservationSequence;
      preUpdateSnapshot?: PreUpdateBaselineSnapshot;
      marksReloadReplayed: boolean;
    }
  ): void {
    const nowMs = Date.now();
    this.#pruneExpiredDeliveries(entry, nowMs);

    this.#nextDeliveryId += 1;
    const delivery: PendingObservationDelivery = {
      id: this.#nextDeliveryId,
      observation: structuredClone(input.observation),
      sequence: { ...input.sequence },
      ...(input.preUpdateSnapshot
        ? { preUpdateSnapshot: structuredClone(input.preUpdateSnapshot) }
        : {}),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.#pendingDeliveryTtlMs,
      marksReloadReplayed: input.marksReloadReplayed,
      attempts: 0,
    };

    entry.deliveryQueue.pending.push(delivery);
    if (this.#enforcePendingCapacity(entry, nowMs)) {
      this.#notifyDeliveryStateChange();
    }
  }

  #pruneExpiredDeliveries(
    entry: TrackedExternalSession,
    nowMs: number = Date.now()
  ): void {
    const remaining: PendingObservationDelivery[] = [];
    let expiredAny = false;
    for (const item of entry.deliveryQueue.pending) {
      if (nowMs >= item.expiresAtMs) {
        if (item.marksReloadReplayed) {
          this.#enqueuedReloadSessionIds.delete(entry.verificationId);
        }
        this.#setPermanentFailure(
          entry,
          {
            kind: "ttl_expired",
            sequence: item.sequence,
            attempts: item.attempts,
            reason:
              item.lastError ??
              "Pending observation expired before Daemon confirmation.",
            failedAt: new Date(nowMs).toISOString(),
          },
          extractNormalizedSpecificFiles(item.observation.appliedFiles),
          false
        );
        expiredAny = true;
      } else {
        remaining.push(item);
      }
    }
    entry.deliveryQueue.pending = remaining;
    if (expiredAny) {
      this.#notifyDeliveryStateChange();
    }
  }

  async #drainPendingDeliveries(entry: TrackedExternalSession): Promise<void> {
    if (this.#disposed || entry.rejected) {
      return;
    }
    if (entry.drainPromise !== null) {
      await entry.drainPromise;
      return;
    }

    const run = async (): Promise<void> => {
      while (
        !this.#disposed &&
        !entry.rejected &&
        (entry.deliveryQueue.inFlight !== null ||
          entry.deliveryQueue.pending.length > 0)
      ) {
        this.#pruneExpiredDeliveries(entry);
        let current = entry.deliveryQueue.inFlight;
        if (current === null) {
          const next = entry.deliveryQueue.pending.shift();
          if (!next) {
            break;
          }
          current = next;
          entry.deliveryQueue.inFlight = current;
        } else if (Date.now() >= current.expiresAtMs) {
          const expiredId = current.id;
          if (entry.deliveryQueue.inFlight?.id === expiredId) {
            entry.deliveryQueue.inFlight = null;
          }
          if (current.marksReloadReplayed) {
            this.#enqueuedReloadSessionIds.delete(entry.verificationId);
          }
          this.#setPermanentFailure(
            entry,
            {
              kind: "ttl_expired",
              sequence: current.sequence,
              attempts: current.attempts,
              reason:
                current.lastError ??
                "Pending observation expired before Daemon confirmation.",
              failedAt: new Date().toISOString(),
            },
            extractNormalizedSpecificFiles(current.observation.appliedFiles)
          );
          continue;
        }

        const currentId = current.id;
        const baselineOk = await this.#ensureBaselineReady(
          entry,
          current.preUpdateSnapshot
        );
        if (!baselineOk || this.#disposed || entry.rejected) {
          if (entry.deliveryQueue.inFlight?.id === currentId) {
            entry.deliveryQueue.inFlight = null;
          }
          if (entry.rejected) {
            entry.deliveryQueue.pending.length = 0;
          } else if (!this.#disposed) {
            current.attempts += 1;
            current.lastError = "Baseline handshake failed temporarily.";
            if (current.attempts >= this.#maxDeliveryRetries) {
              if (current.marksReloadReplayed) {
                this.#enqueuedReloadSessionIds.delete(entry.verificationId);
              }
              this.#setPermanentFailure(
                entry,
                {
                  kind: "retries_exhausted",
                  sequence: current.sequence,
                  attempts: current.attempts,
                  reason: current.lastError,
                  failedAt: new Date().toISOString(),
                },
                extractNormalizedSpecificFiles(current.observation.appliedFiles)
              );
              continue;
            }
            entry.deliveryQueue.pending.unshift(current);
            if (this.#enforcePendingCapacity(entry, Date.now())) {
              this.#notifyDeliveryStateChange();
            }
          }
          break;
        }

        current.attempts += 1;
        const result = await this.#postObservation(entry, current.observation);
        // Release in-flight slot strictly by delivery identity — never shift `pending`.
        if (entry.deliveryQueue.inFlight?.id === currentId) {
          entry.deliveryQueue.inFlight = null;
        }

        if (result.status === "accepted") {
          entry.lastServerEvidence = structuredClone(result.evidence);
          if (
            !entry.deliveryQueue.lastConfirmedSequence ||
            compareObservationSequence(
              current.sequence,
              entry.deliveryQueue.lastConfirmedSequence
            ) > 0
          ) {
            entry.deliveryQueue.lastConfirmedSequence = { ...current.sequence };
          }
          if (current.marksReloadReplayed) {
            this.#reloadedSessionIds.add(entry.verificationId);
          }
          let stateChanged = false;
          if (
            entry.lastRejection &&
            compareObservationSequence(
              current.sequence,
              entry.lastRejection.sequence
            ) > 0
          ) {
            delete entry.lastRejection;
            stateChanged = true;
          }
          if (
            entry.deliveryQueue.permanentFailure &&
            doesObservationSupersedeFailure(
              entry.verificationId,
              current.observation,
              current.sequence,
              entry.deliveryQueue.permanentFailure,
              entry.permanentFailureFiles
            )
          ) {
            delete entry.deliveryQueue.permanentFailure;
            delete entry.permanentFailureFiles;
            entry.permanentFailureReported = false;
            stateChanged = true;
          }
          if (stateChanged) {
            this.#notifyDeliveryStateChange();
          }
          continue;
        }
        if (
          result.status === "rejected_stale_or_duplicate" ||
          result.status === "rejected_version_mismatch" ||
          result.status === "rejected_other"
        ) {
          // Business-level rejection (HTTP 200 accepted: false):
          // NEVER advance lastConfirmedSequence, NEVER clear prior permanentFailure,
          // retain authoritative server evidence + rejection metadata, and end this delivery.
          if (current.marksReloadReplayed) {
            this.#enqueuedReloadSessionIds.delete(entry.verificationId);
          }
          entry.lastServerEvidence = structuredClone(result.evidence);
          entry.lastRejection = {
            verificationId: entry.verificationId,
            category:
              result.status === "rejected_version_mismatch"
                ? "version_mismatch"
                : result.status === "rejected_stale_or_duplicate"
                  ? "stale_or_duplicate"
                  : "other",
            reason: result.reason,
            sequence: { ...current.sequence },
            rejectedAt: new Date().toISOString(),
            evidenceStatus: result.evidence.status,
          };
          this.#notifyDeliveryStateChange();
          continue;
        }
        if (result.status === "rejected_terminal") {
          entry.terminalReason = result.reason;
          entry.deliveryQueue.pending.length = 0;
          this.#notifyDeliveryStateChange();
          break;
        }

        // Transient failure: mark permanent failure once retry cap is reached;
        // otherwise return frozen snapshot to head of `pending` for next heartbeat retry.
        current.lastError = result.reason;
        if (current.attempts >= this.#maxDeliveryRetries) {
          if (current.marksReloadReplayed) {
            this.#enqueuedReloadSessionIds.delete(entry.verificationId);
          }
          this.#setPermanentFailure(
            entry,
            {
              kind: "retries_exhausted",
              sequence: current.sequence,
              attempts: current.attempts,
              reason: result.reason,
              failedAt: new Date().toISOString(),
            },
            extractNormalizedSpecificFiles(current.observation.appliedFiles)
          );
          continue;
        }
        entry.deliveryQueue.pending.unshift(current);
        if (this.#enforcePendingCapacity(entry, Date.now())) {
          this.#notifyDeliveryStateChange();
        }
        break;
      }
    };

    const promise = run().finally(() => {
      if (entry.drainPromise === promise) {
        entry.drainPromise = null;
      }
    });
    entry.drainPromise = promise;
    await promise;
  }

  async #ensureBaselineReady(
    entry: TrackedExternalSession,
    preferredSnapshot?: PreUpdateBaselineSnapshot
  ): Promise<boolean> {
    if (entry.rejected || this.#disposed) {
      return false;
    }
    if (entry.baselineStatus === "ready") {
      return true;
    }
    if (entry.baselinePromise !== null) {
      return entry.baselinePromise;
    }

    const snapshot = preferredSnapshot ?? this.#runtimeObserver.captureSnapshot();
    const baseline = this.#runtimeObserver.buildBaselineFromSnapshot(
      entry.verificationId,
      entry.watchedFiles,
      snapshot
    );
    this.#runtimeObserver.trackExternalSession(
      entry.verificationId,
      entry.watchedFiles,
      {
        baselineFingerprints: baseline.existingFingerprints,
        baselineReady: false,
      }
    );

    const runBaselineUpload = async (): Promise<boolean> => {
      try {
        await this.#apiClient.reportBaseline(baseline);
        entry.baselineStatus = "ready";
        this.#runtimeObserver.trackExternalSession(
          entry.verificationId,
          entry.watchedFiles,
          {
            baselineFingerprints: baseline.existingFingerprints,
            baselineReady: true,
          }
        );
        return true;
      } catch (error: unknown) {
        if (error instanceof PevApiError && error.status === 409) {
          entry.rejected = true;
          entry.terminalReason = error.message;
          this.#runtimeObserver.untrackExternalSession(entry.verificationId);
        }
        return false;
      }
    };

    const promise = runBaselineUpload().finally(() => {
      if (entry.baselinePromise === promise) {
        entry.baselinePromise = null;
      }
    });

    entry.baselinePromise = promise;
    return promise;
  }

  async #postObservation(
    entry: TrackedExternalSession,
    observation: RuntimeObservation
  ): Promise<
    | { status: "accepted"; evidence: VerificationEvidence }
    | {
        status: "rejected_stale_or_duplicate";
        reason: string;
        evidence: VerificationEvidence;
      }
    | {
        status: "rejected_version_mismatch";
        reason: string;
        evidence: VerificationEvidence;
      }
    | {
        status: "rejected_other";
        reason: string;
        evidence: VerificationEvidence;
      }
    | { status: "rejected_terminal"; reason: string }
    | { status: "transient_error"; reason: string }
  > {
    try {
      const response = await this.#apiClient.reportObservation(
        entry.verificationId,
        observation
      );
      if (response.accepted === false) {
        const reason = response.rejectionReason ?? "observation_rejected";
        const category = classifyObservationRejection(reason);
        if (category === "version_mismatch") {
          return {
            status: "rejected_version_mismatch",
            reason,
            evidence: response.evidence,
          };
        }
        if (category === "stale_or_duplicate") {
          return {
            status: "rejected_stale_or_duplicate",
            reason,
            evidence: response.evidence,
          };
        }
        return {
          status: "rejected_other",
          reason,
          evidence: response.evidence,
        };
      }
      return { status: "accepted", evidence: response.evidence };
    } catch (error: unknown) {
      const reason =
        error instanceof Error ? error.message : String(error ?? "Transport error");
      if (error instanceof PevApiError && error.status === 409) {
        entry.rejected = true;
        entry.terminalReason = reason;
        this.#runtimeObserver.untrackExternalSession(entry.verificationId);
        return { status: "rejected_terminal", reason };
      }
      return { status: "transient_error", reason };
    }
  }

  #pruneStaleBuffers(nowMs: number = Date.now()): void {
    const cutoff = nowMs - BUFFERED_HMR_TTL_MS;
    while (
      this.#recentHmrEvents.length > 0 &&
      (this.#recentHmrEvents.length > MAX_BUFFERED_HMR_EVENTS ||
        this.#recentHmrEvents[0]!.timestampMs < cutoff)
    ) {
      this.#recentHmrEvents.shift();
    }
    if (
      this.#postReloadContext !== null &&
      nowMs - this.#postReloadContext.capturedAtMs > POST_RELOAD_CONTEXT_TTL_MS
    ) {
      this.#postReloadContext = null;
    }
  }
}
