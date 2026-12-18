import type {
  ExternalBrowserBaselineStatus,
  HmrBridgeEvent,
  PendingExternalVerificationSession,
  RuntimeEvent,
} from "@pev/protocol";
import { PevApiError, type PevApiClient } from "./api-client.js";
import {
  matchesExpectedHmrFiles,
  type PendingReloadMarker,
  type PreUpdateBaselineSnapshot,
  type RuntimeObserver,
} from "./runtime-observer.js";

const MAX_BUFFERED_HMR_EVENTS = 16;
const BUFFERED_HMR_TTL_MS = 30_000;
const POST_RELOAD_CONTEXT_TTL_MS = 30_000;
const RUNTIME_ERROR_FLUSH_DEBOUNCE_MS = 30;

interface BufferedHmrEvent {
  seqId: number;
  kind: "after_update" | "compile_error";
  timestamp: string;
  timestampMs: number;
  files?: string[];
  beforeUpdateSeq: number;
  preUpdateSnapshot: PreUpdateBaselineSnapshot;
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
  /** Event sequence captured right before the latest matching HMR update. */
  lastRoundStartSeq: number;
  lastMatchedAppliedFiles?: string[];
  observedCrossedFullReload: boolean;
  lastReplayedEventSeqId: number;
  reportedErrorFingerprints: Set<string>;
}

export interface ExternalSessionObserverDeps {
  apiClient: PevApiClient;
  runtimeObserver: RuntimeObserver;
  /** Optional custom debounce delay (ms) for post-HMR runtime error follow-up reports. */
  runtimeErrorDebounceMs?: number;
}

function parseIsoMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function hasSpecificReloadFiles(files?: readonly string[]): files is string[] {
  if (!files || files.length === 0) {
    return false;
  }
  return files.some((file) => {
    const trimmed = file.trim();
    return trimmed.length > 0 && trimmed !== "*";
  });
}

/**
 * Browser-side coordinator for external verification sessions (v0.3 M1.2-6).
 *
 * Responsibilities:
 * - Receives non-sensitive `pendingExternalSessions` from Daemon heartbeat responses
 * - Captures authentic `viewport` + pre-edit `existingFingerprints` and submits
 *   `POST /__pev/api/verify/baseline` over the existing Cookie+CSRF channel
 * - Handles HMR race conditions (HMR arriving before the next scheduled heartbeat)
 *   using pre-update snapshots captured on `before_update` / pre-`compile_error`
 * - Handles full-page reloads (both steady-state and race-before-heartbeat)
 * - Reports post-HMR async runtime errors (e.g. debounced React Fast Refresh errors)
 * - Never mutates fast-path `activeChangeId`, never arms fast-path 5s `hmr_timeout`,
 *   and contains ZERO `node:*` imports.
 */
export class ExternalSessionObserver {
  readonly #apiClient: PevApiClient;
  readonly #runtimeObserver: RuntimeObserver;
  readonly #runtimeErrorDebounceMs: number;

  readonly #sessions = new Map<string, TrackedExternalSession>();
  readonly #recentHmrEvents: BufferedHmrEvent[] = [];
  readonly #reloadedSessionIds = new Set<string>();
  readonly #pendingErrorFlushIds = new Set<string>();

  #bufferedEventSeq = 0;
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
  }

  getTrackedSessionIds(): string[] {
    return Array.from(this.#sessions.keys());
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
   * completes real browser baseline handshakes, and replays any raced HMR / full-reload
   * events strictly bound to each session's creation timestamp and `watchedFiles`.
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
          lastRoundStartSeq: 0,
          observedCrossedFullReload: false,
          lastReplayedEventSeqId: 0,
          reportedErrorFingerprints: new Set<string>(),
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

    for (const existingId of Array.from(this.#sessions.keys())) {
      if (!activeIds.has(existingId)) {
        this.#sessions.delete(existingId);
        this.#pendingErrorFlushIds.delete(existingId);
        this.#runtimeObserver.untrackExternalSession(existingId);
      }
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
    const snapshot =
      preUpdateSnapshot ?? this.#runtimeObserver.captureSnapshot(event.files);
    const beforeUpdateSeq = snapshot.eventSeq;

    this.#bufferedEventSeq += 1;
    const buffered: BufferedHmrEvent = {
      seqId: this.#bufferedEventSeq,
      kind: event.kind,
      timestamp,
      timestampMs,
      ...(event.files ? { files: [...event.files] } : {}),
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
      if (event.kind === "compile_error") {
        matchedTrackedSession = true;
        entry.lastReplayedEventSeqId = Math.max(
          entry.lastReplayedEventSeqId,
          buffered.seqId
        );
        void this.#reportCompileError(entry, buffered);
      } else if (
        event.kind === "after_update" &&
        event.files !== undefined &&
        matchesExpectedHmrFiles(entry.watchedFiles, event.files)
      ) {
        matchedTrackedSession = true;
        entry.lastReplayedEventSeqId = Math.max(
          entry.lastReplayedEventSeqId,
          buffered.seqId
        );
        void this.#reportMatchedAfterUpdate(entry, buffered);
      }
    }

    // Trigger an immediate single-flight heartbeat whenever an HMR event arrives
    // so a newly opened external session (created between scheduled heartbeats)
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
      if (entry.rejected || entry.confirmedUpdateRounds === 0) {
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
    this.#pendingErrorFlushIds.clear();
    this.#postReloadContext = null;
  }

  async #reconcileSession(entry: TrackedExternalSession): Promise<void> {
    // 1. Check cross-full-reload match (both steady-state tracked and raced-before-heartbeat).
    if (
      this.#postReloadContext !== null &&
      !this.#reloadedSessionIds.has(entry.verificationId) &&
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

      const baselineOk = await this.#ensureBaselineReady(
        entry,
        preReloadSnapshot
      );
      if (!baselineOk || this.#disposed || entry.rejected) {
        return;
      }

      const observation = this.#runtimeObserver.buildExternalObservation({
        changeId: entry.verificationId,
        updateApplied: true,
        crossedFullReload: true,
      });
      const accepted = await this.#postObservation(entry, observation);
      if (accepted) {
        // Mark the reload replayed only after the baseline + observation were
        // accepted, so a transient local-network error is retried next heartbeat.
        this.#reloadedSessionIds.add(entry.verificationId);
        entry.confirmedUpdateRounds += 1;
        entry.observedCrossedFullReload = true;
        entry.lastRoundStartSeq = 0;
      }
      return;
    }

    // 2. Check raced HMR events that arrived AFTER session creation but BEFORE this heartbeat.
    const racedEvent = this.#findLatestRacedHmrEvent(entry);
    if (racedEvent) {
      entry.lastReplayedEventSeqId = Math.max(
        entry.lastReplayedEventSeqId,
        racedEvent.seqId
      );
      if (racedEvent.kind === "compile_error") {
        await this.#reportCompileError(entry, racedEvent);
      } else {
        await this.#reportMatchedAfterUpdate(entry, racedEvent);
      }
      return;
    }

    // 3. Normal steady-state path: capture real browser viewport & fingerprints and upload baseline.
    if (entry.baselineStatus === "pending_browser") {
      await this.#ensureBaselineReady(entry);
    }
  }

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
    if (listed) {
      return true;
    }

    // Full-reload race (before heartbeat delivered the session): require timestamp >= session createdAt
    // and either wildcard/unspecified reload path or exact watchedFiles match.
    if (ctx.markedAtMs > 0 && entry.createdAtMs > 0 && ctx.markedAtMs < entry.createdAtMs) {
      return false;
    }
    if (hasSpecificReloadFiles(ctx.marker.reloadFiles)) {
      return matchesExpectedHmrFiles(entry.watchedFiles, ctx.marker.reloadFiles);
    }
    return true;
  }

  #findLatestRacedHmrEvent(
    entry: TrackedExternalSession
  ): BufferedHmrEvent | null {
    let matched: BufferedHmrEvent | null = null;
    for (const ev of this.#recentHmrEvents) {
      if (ev.seqId <= entry.lastReplayedEventSeqId) {
        continue;
      }
      // Strictly ignore HMR events that occurred BEFORE this external session existed.
      if (entry.createdAtMs > 0 && ev.timestampMs < entry.createdAtMs) {
        continue;
      }
      if (
        ev.kind === "compile_error" ||
        (ev.files !== undefined &&
          matchesExpectedHmrFiles(entry.watchedFiles, ev.files))
      ) {
        matched = ev;
      }
    }
    return matched;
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

  async #reportCompileError(
    entry: TrackedExternalSession,
    buffered: BufferedHmrEvent
  ): Promise<void> {
    const baselineOk = await this.#ensureBaselineReady(
      entry,
      buffered.preUpdateSnapshot
    );
    if (!baselineOk || this.#disposed || entry.rejected) {
      return;
    }
    const observation = this.#runtimeObserver.buildExternalObservation({
      changeId: entry.verificationId,
      updateApplied: false,
      crossedFullReload: false,
    });
    await this.#postObservation(entry, observation);
  }

  async #reportMatchedAfterUpdate(
    entry: TrackedExternalSession,
    buffered: BufferedHmrEvent
  ): Promise<void> {
    const baselineOk = await this.#ensureBaselineReady(
      entry,
      buffered.preUpdateSnapshot
    );
    if (!baselineOk || this.#disposed || entry.rejected) {
      return;
    }

    const isSubsequentRound = entry.confirmedUpdateRounds > 0;
    entry.confirmedUpdateRounds += 1;
    entry.lastRoundStartSeq = buffered.beforeUpdateSeq;
    if (buffered.files !== undefined) {
      entry.lastMatchedAppliedFiles = [...buffered.files];
    }
    entry.observedCrossedFullReload = false;
    entry.reportedErrorFingerprints.clear();

    const observation = this.#runtimeObserver.buildExternalObservation({
      changeId: entry.verificationId,
      updateApplied: true,
      ...(buffered.files !== undefined ? { appliedFiles: buffered.files } : {}),
      crossedFullReload: false,
      excludeCompileErrorsAtOrBeforeSeq: buffered.beforeUpdateSeq,
      ...(isSubsequentRound
        ? { excludeNonBaselineErrorsAtOrBeforeSeq: buffered.beforeUpdateSeq }
        : {}),
    });
    await this.#postObservation(entry, observation);
  }

  async #flushPendingRuntimeErrors(): Promise<void> {
    if (this.#disposed || this.#pendingErrorFlushIds.size === 0) {
      return;
    }
    const ids = Array.from(this.#pendingErrorFlushIds);
    this.#pendingErrorFlushIds.clear();

    for (const id of ids) {
      const entry = this.#sessions.get(id);
      if (!entry || entry.rejected || entry.confirmedUpdateRounds === 0) {
        continue;
      }
      const isSubsequentRound = entry.confirmedUpdateRounds > 1;
      const observation = this.#runtimeObserver.buildExternalObservation({
        changeId: entry.verificationId,
        updateApplied: true,
        ...(entry.lastMatchedAppliedFiles !== undefined
          ? { appliedFiles: entry.lastMatchedAppliedFiles }
          : {}),
        crossedFullReload: entry.observedCrossedFullReload,
        excludeCompileErrorsAtOrBeforeSeq: entry.lastRoundStartSeq,
        ...(isSubsequentRound
          ? { excludeNonBaselineErrorsAtOrBeforeSeq: entry.lastRoundStartSeq }
          : {}),
      });
      await this.#postObservation(entry, observation);
    }
  }

  async #postObservation(
    entry: TrackedExternalSession,
    observation: ReturnType<RuntimeObserver["buildExternalObservation"]>
  ): Promise<boolean> {
    try {
      await this.#apiClient.reportObservation(
        entry.verificationId,
        observation
      );
      return true;
    } catch (error: unknown) {
      if (error instanceof PevApiError && error.status === 409) {
        entry.rejected = true;
        this.#runtimeObserver.untrackExternalSession(entry.verificationId);
        // A rejected/expired session is terminal rather than retryable.
        return true;
      }
      return false;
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
