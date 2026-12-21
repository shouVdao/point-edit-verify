import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  ChangeVerifier,
  NodeFileSystemPort,
  normalizeWorktreeRoot,
  sha256,
  type SessionInvalidationState,
} from "@pev/core";
import type {
  BrowserBaselineHandshakeInfo,
  ExternalBrowserBaselineStatus,
  ExternalVerificationSession,
  FrontendFileStateIssue,
  IngestedExternalEvidence,
  ObservationDeliveryFailure,
  ObservationRejectionRecord,
  ObservationSequence,
  PendingExternalVerificationSession,
  RuntimeBaseline,
  RuntimeObservation,
  VerifiableInvariantRef,
  VerificationDimensionKind,
  VerificationEvidence,
  VerificationOrigin,
  VerificationPlan,
  WriteAuditReport,
} from "@pev/protocol";
import { isProtectedInternalPath } from "./edit-coordinator.js";
import type { WorkspaceBaselineSnapshotRef } from "./workspace-baseline-store.js";

export const DEFAULT_EXTERNAL_VERIFY_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_MAX_EXTERNAL_VERIFY_SESSIONS = 64;
export const DEFAULT_MAX_FAST_PATH_SESSIONS = 256;
export const DEFAULT_MAX_EXPIRED_SESSION_TOMBSTONES = 512;

const MAX_DRIFT_HISTORY_PER_SESSION = 64;
const DISK_DRIFT_REASON_PREFIX = "[disk_drift]";
const MAX_BASELINE_FINGERPRINTS = 512;
const MAX_BASELINE_FINGERPRINT_LENGTH = 512;

export type VerificationSessionConflictCode =
  | "SESSION_EXPIRED"
  | "TAB_MISMATCH"
  | "TAB_UNBOUND"
  | "BASELINE_NOT_READY";

/**
 * Thrown when a browser client attempts to write a baseline or observation to an
 * expired, unbound multi-tab, or wrong-tab external verification session.
 */
export class VerificationSessionConflictError extends Error {
  readonly code: VerificationSessionConflictCode;

  constructor(code: VerificationSessionConflictCode, message: string) {
    super(message);
    this.name = "VerificationSessionConflictError";
    this.code = code;
  }
}

export interface SessionDriftRecord {
  detectedAt: string;
  driftedFiles: string[];
  reason: string;
  /** True when explicitly triggered via `invalidateOnDrift`; false when auto-detected from disk hash drift. */
  explicit: boolean;
  supersededVersion: string;
}

export interface ExpiredSessionTombstone {
  changeId: string;
  origin: VerificationOrigin;
  baselineVersion?: string;
  expiresAt: string;
  evictedAt: string;
  reason: "ttl_expired" | "capacity_evicted";
}

export interface VerificationSessionRecord {
  readonly changeId: string;
  readonly origin: VerificationOrigin;
  session?: ExternalVerificationSession;
  plan?: VerificationPlan;
  /** Handshake state of real browser RuntimeBaseline capture for external sessions (v0.3 M1.2-6). */
  browserBaselineStatus?: ExternalBrowserBaselineStatus;
  /** Shared immutable workspace baseline snapshot reference (released atomically on dispose/prune). */
  baselineRef?: WorkspaceBaselineSnapshotRef;
  observation?: RuntimeObservation;
  /** Cryptographic SHA-256 hashes bound from browser `observation.appliedFileHashes` (never guessed from live disk). */
  observedFileHashes?: Record<string, string>;
  /** Watched files observed with `updateApplied: true` that omitted `appliedFileHashes` (v0.3 S2). */
  unprovenObservedFiles?: string[];
  /** Active unrecovered permanent browser observation delivery failure reported by bound tab (v0.3 S5). */
  deliveryFailure?: ObservationDeliveryFailure;
  /** Latest non-accepted observation rejection recorded on this session, cleared on newer accepted observation (v0.3 P1-B). */
  lastObservationRejection?: ObservationRejectionRecord;
  /** Historical + active ingested external evidence synced with ChangeVerifier. */
  externalEvidence: IngestedExternalEvidence[];
  invariants: VerifiableInvariantRef[];
  writeAudit?: WriteAuditReport;
  hmrTimer?: ReturnType<typeof setTimeout>;
  baselineVersion?: string;
  expiresAtMs?: number;
  readonly createdAtMs: number;
  updatedAtMs: number;
  activeDrift?: SessionDriftRecord;
  driftHistory: SessionDriftRecord[];
}

export interface CreateVerificationSessionInput {
  changeId: string;
  origin: VerificationOrigin;
  session?: ExternalVerificationSession;
  plan?: VerificationPlan;
  baselineRef?: WorkspaceBaselineSnapshotRef;
  runtimeBaseline?: RuntimeBaseline;
  browserBaselineStatus?: ExternalBrowserBaselineStatus;
  invariants?: readonly VerifiableInvariantRef[];
  baselineVersion?: string;
  expiresAtMs?: number;
}

export interface InvalidateOnDriftInput {
  driftedFiles?: readonly string[];
  reason?: string;
  explicit?: boolean;
  dimensions?: readonly VerificationDimensionKind[];
}

export interface VerificationSessionStoreOptions {
  projectRoot: string;
  fs: NodeFileSystemPort;
  verifier: ChangeVerifier;
  maxExternalSessions?: number;
  maxFastPathSessions?: number;
  maxExpiredTombstones?: number;
  now?: () => string;
  nowMs?: () => number;
}

export interface VerificationSessionStoreStats {
  totalActiveSessions: number;
  externalSessionCount: number;
  fastPathSessionCount: number;
  activeTimerCount: number;
  tombstoneCount: number;
}

export interface EvaluateSessionVerificationInput {
  changeId: string;
  connectedTabIds: string[];
  /** Internal flag used during observation ingestion before updating per-file observed hashes. */
  skipUnconfirmedFrontendCheck?: boolean;
}

export interface TrySetObservationResult {
  record: VerificationSessionRecord;
  accepted: boolean;
  reason?:
    | "stale_sequence"
    | "duplicate_sequence"
    | "stale_generation"
    | "legacy_conflict_with_failure"
    | "legacy_cannot_override_sequenced"
    | "legacy_document_mismatch"
    | "legacy_stale_timestamp"
    | "unrelated_file_ignored";
}

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;

type ContainedFileHashProbe =
  | { status: "ok"; sha256: string }
  | { status: "deleted" }
  | { status: "unreadable"; reason: string };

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

function isFrontendUiRelativePath(normalizedPath: string): boolean {
  if (
    /(?:^|\/)(?:test|tests|__tests__|server|backend|api|contracts|scripts)\//i.test(
      normalizedPath
    ) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalizedPath)
  ) {
    return false;
  }
  return /\.(?:tsx|jsx|vue|css|scss|sass|less|html)$/i.test(normalizedPath);
}

function resolveObservedAppliedFileToRelative(
  rawPath: string,
  projectRoot: string
): string | null {
  const withoutQuery = (rawPath.split(/[?#]/, 1)[0] ?? rawPath)
    .replaceAll("\\", "/")
    .trim();
  if (withoutQuery.length === 0) {
    return null;
  }
  let absCandidate: string | null = null;
  if (withoutQuery.startsWith("/@fs/")) {
    let rest = withoutQuery.slice("/@fs/".length);
    if (/^\/[A-Za-z]:\//.test(rest)) {
      rest = rest.slice(1);
    } else if (!/^[A-Za-z]:\//.test(rest) && !rest.startsWith("/")) {
      rest = `/${rest}`;
    }
    absCandidate = rest.replace(
      /^([A-Za-z]):\//,
      (_m, d: string) => `${d.toLowerCase()}:/`
    );
  } else if (/^[A-Za-z]:\//.test(withoutQuery)) {
    absCandidate = withoutQuery.replace(
      /^([A-Za-z]):\//,
      (_m, d: string) => `${d.toLowerCase()}:/`
    );
  }
  if (absCandidate !== null) {
    const normalizedRoot = normalizeWorktreeRoot(projectRoot);
    if (absCandidate.startsWith(`${normalizedRoot}/`)) {
      return absCandidate.slice(normalizedRoot.length + 1);
    }
    return null;
  }
  if (withoutQuery.startsWith("/")) {
    const normalizedRoot = normalizeWorktreeRoot(projectRoot);
    if (
      normalizedRoot.startsWith("/") &&
      withoutQuery.startsWith(`${normalizedRoot}/`)
    ) {
      return withoutQuery.slice(normalizedRoot.length + 1);
    }
  }
  const rel = withoutQuery.replace(/^\.\//, "").replace(/^\/+/, "");
  return rel.length > 0 ? rel : null;
}

/**
 * Strictly read-only, lexical + lstat(no-symlink) + realpath contained live SHA-256
 * probe explicitly distinguishing live regular files, deletions/renames, and
 * unreadable/symlink/out-of-root anomalies (v0.3 S2).
 */
function probeContainedFileHashSync(
  projectRoot: string,
  fs: NodeFileSystemPort,
  rawFile: string
): ContainedFileHashProbe {
  try {
    const normalized = fs.normalizeProjectPath(rawFile);
    if (isProtectedInternalPath(normalized)) {
      return {
        status: "unreadable",
        reason: `Protected internal path "${normalized}" cannot be verified as live source.`,
      };
    }
    const absPath = path.resolve(projectRoot, normalized);
    let lstatInfo: ReturnType<typeof lstatSync>;
    try {
      lstatInfo = lstatSync(absPath);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { status: "deleted" };
      }
      return {
        status: "unreadable",
        reason: `Unable to stat "${normalized}" (${code ?? "read_error"}).`,
      };
    }
    if (lstatInfo.isSymbolicLink()) {
      return {
        status: "unreadable",
        reason: `Watched file "${normalized}" is a symbolic link and cannot be trusted.`,
      };
    }
    if (!lstatInfo.isFile()) {
      return {
        status: "unreadable",
        reason: `Watched path "${normalized}" is not a regular file.`,
      };
    }
    const realRoot =
      typeof realpathSync.native === "function"
        ? realpathSync.native(projectRoot)
        : realpathSync(projectRoot);
    const realTarget =
      typeof realpathSync.native === "function"
        ? realpathSync.native(absPath)
        : realpathSync(absPath);
    const rel = path.relative(realRoot, realTarget);
    if (
      rel === "" ||
      rel === "." ||
      rel === ".." ||
      rel.startsWith(`..${path.sep}`) ||
      rel.startsWith("../") ||
      path.isAbsolute(rel)
    ) {
      return {
        status: "unreadable",
        reason: `Watched file "${normalized}" resolved outside project root.`,
      };
    }
    return { status: "ok", sha256: sha256(readFileSync(realTarget, "utf8")) };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "deleted" };
    }
    return {
      status: "unreadable",
      reason: `Unable to read "${rawFile}" (${code ?? "read_error"}).`,
    };
  }
}

function cloneDeliveryFailure(
  failure: ObservationDeliveryFailure
): ObservationDeliveryFailure {
  return {
    ...(failure.verificationId !== undefined
      ? { verificationId: failure.verificationId }
      : {}),
    kind: failure.kind,
    sequence: { ...failure.sequence },
    attempts: failure.attempts,
    reason: failure.reason,
    failedAt: failure.failedAt,
  };
}

function parseIsoMsSafe(iso: string | undefined): number | null {
  if (!iso) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function dedupSortedStrings(items: Iterable<string>): string[] {
  return Array.from(new Set(items)).sort();
}

/**
 * Centralized lifecycle store owning every per-changeId / per-verificationId state
 * (`session`, `plan`, `baselineRef`, `observation`, `externalEvidence`, `invariants`,
 * `writeAudit`, `hmrTimer`, `baselineVersion`, drift state) with atomic
 * `create / get / update / invalidateOnDrift / pruneExpired / disposeAll` operations
 * and zero-leak disposal across ChangeVerifier and WorkspaceBaselineStore (v0.3 M1.2-3).
 */
export class VerificationSessionStore {
  private readonly projectRoot: string;
  private readonly canonicalProjectRoot: string;
  private readonly fs: NodeFileSystemPort;
  private readonly verifier: ChangeVerifier;
  private readonly maxExternalSessions: number;
  private readonly maxFastPathSessions: number;
  private readonly maxExpiredTombstones: number;
  private readonly now: () => string;
  private readonly nowMs: () => number;

  private readonly records = new Map<string, VerificationSessionRecord>();
  private readonly expiredTombstones = new Map<
    string,
    ExpiredSessionTombstone
  >();

  constructor(options: VerificationSessionStoreOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    let canonicalRoot = this.projectRoot;
    try {
      canonicalRoot =
        typeof realpathSync.native === "function"
          ? realpathSync.native(this.projectRoot)
          : realpathSync(this.projectRoot);
    } catch {
      canonicalRoot = this.projectRoot;
    }
    this.canonicalProjectRoot = canonicalRoot;
    this.fs = options.fs;
    this.verifier = options.verifier;
    this.maxExternalSessions =
      options.maxExternalSessions !== undefined &&
      Number.isInteger(options.maxExternalSessions) &&
      options.maxExternalSessions > 0
        ? options.maxExternalSessions
        : DEFAULT_MAX_EXTERNAL_VERIFY_SESSIONS;
    this.maxFastPathSessions =
      options.maxFastPathSessions !== undefined &&
      Number.isInteger(options.maxFastPathSessions) &&
      options.maxFastPathSessions > 0
        ? options.maxFastPathSessions
        : DEFAULT_MAX_FAST_PATH_SESSIONS;
    this.maxExpiredTombstones =
      options.maxExpiredTombstones !== undefined &&
      Number.isInteger(options.maxExpiredTombstones) &&
      options.maxExpiredTombstones > 0
        ? options.maxExpiredTombstones
        : DEFAULT_MAX_EXPIRED_SESSION_TOMBSTONES;
    this.now = options.now ?? (() => new Date().toISOString());
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /**
   * Atomically creates and registers a unified verification session record.
   * Prunes expired sessions and enforces bounded capacity before insertion.
   */
  create(input: CreateVerificationSessionInput): VerificationSessionRecord {
    if (input.origin === "external_agent") {
      this.pruneExpired();
      this.enforceExternalCapacity();
    } else {
      this.enforceFastPathCapacity();
    }

    // If re-creating the same changeId, dispose any prior record cleanly first
    if (this.records.has(input.changeId)) {
      this.dispose(input.changeId);
    }
    this.expiredTombstones.delete(input.changeId);

    const nowMs = this.nowMs();
    const record: VerificationSessionRecord = {
      changeId: input.changeId,
      origin: input.origin,
      ...(input.session !== undefined
        ? { session: structuredClone(input.session) }
        : {}),
      ...(input.plan !== undefined ? { plan: structuredClone(input.plan) } : {}),
      ...(input.browserBaselineStatus !== undefined
        ? { browserBaselineStatus: input.browserBaselineStatus }
        : {}),
      ...(input.baselineRef !== undefined
        ? { baselineRef: input.baselineRef }
        : {}),
      externalEvidence: [],
      invariants: input.invariants ? structuredClone([...input.invariants]) : [],
      ...(input.baselineVersion !== undefined
        ? { baselineVersion: input.baselineVersion }
        : input.plan?.baselineVersion !== undefined
          ? { baselineVersion: input.plan.baselineVersion }
          : {}),
      ...(input.expiresAtMs !== undefined
        ? { expiresAtMs: input.expiresAtMs }
        : {}),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      driftHistory: [],
    };

    if (input.plan) {
      this.verifier.setVerificationPlan(input.plan);
    }
    if (input.invariants && input.invariants.length > 0) {
      this.verifier.registerInvariants(input.changeId, input.invariants);
    }
    if (input.runtimeBaseline) {
      this.verifier.captureBaseline(input.runtimeBaseline);
    }

    this.records.set(input.changeId, record);
    return record;
  }

  get(changeId: string): VerificationSessionRecord | undefined {
    return this.records.get(changeId);
  }

  getOrCreateFastPath(changeId: string): VerificationSessionRecord {
    const existing = this.records.get(changeId);
    if (existing) {
      return existing;
    }
    return this.create({
      changeId,
      origin: "pev_fast_path",
    });
  }

  getTombstone(changeId: string): ExpiredSessionTombstone | undefined {
    return this.expiredTombstones.get(changeId);
  }

  isExpired(changeId: string, nowMs: number = this.nowMs()): boolean {
    const record = this.records.get(changeId);
    if (!record) {
      return this.expiredTombstones.has(changeId);
    }
    return record.expiresAtMs !== undefined && nowMs >= record.expiresAtMs;
  }

  /**
   * Atomically updates an existing session record and refreshes `updatedAtMs`.
   */
  update(
    changeId: string,
    updater: (record: VerificationSessionRecord) => void
  ): VerificationSessionRecord | undefined {
    const record = this.records.get(changeId);
    if (!record) {
      return undefined;
    }
    updater(record);
    record.updatedAtMs = this.nowMs();
    return record;
  }

  setRuntimeBaseline(baseline: RuntimeBaseline): VerificationSessionRecord {
    const tombstone = this.expiredTombstones.get(baseline.changeId);
    if (tombstone) {
      throw new VerificationSessionConflictError(
        "SESSION_EXPIRED",
        `External verification session "${baseline.changeId}" has expired and cannot accept a new browser baseline.`
      );
    }

    const existing = this.records.get(baseline.changeId);
    if (existing && existing.origin === "external_agent") {
      if (
        existing.expiresAtMs !== undefined &&
        this.nowMs() >= existing.expiresAtMs
      ) {
        throw new VerificationSessionConflictError(
          "SESSION_EXPIRED",
          `External verification session "${baseline.changeId}" has expired and cannot accept a new browser baseline.`
        );
      }

      const boundTabId = existing.session?.tabId;
      if (!boundTabId || existing.browserBaselineStatus === "not_applicable") {
        throw new VerificationSessionConflictError(
          "TAB_UNBOUND",
          `External verification session "${baseline.changeId}" has no bound target tabId; cannot claim baseline from tab "${baseline.tabId}".`
        );
      }
      if (baseline.tabId !== boundTabId) {
        throw new VerificationSessionConflictError(
          "TAB_MISMATCH",
          `Baseline tabId "${baseline.tabId}" does not match bound target tab "${boundTabId}" for external verification session "${baseline.changeId}".`
        );
      }

      // Write-once guard for external sessions: once authentic pre-edit browser baseline is
      // captured, duplicate/late baseline uploads MUST NOT overwrite existingFingerprints
      // (which could otherwise launder post-edit runtime errors into pre-existing noise).
      if (existing.browserBaselineStatus === "ready") {
        return existing;
      }
      const sanitizedFingerprints: string[] = [];
      const seenFingerprints = new Set<string>();
      for (const rawFp of baseline.existingFingerprints) {
        if (sanitizedFingerprints.length >= MAX_BASELINE_FINGERPRINTS) {
          break;
        }
        const trimmed = rawFp.trim().slice(0, MAX_BASELINE_FINGERPRINT_LENGTH);
        if (trimmed.length > 0 && !seenFingerprints.has(trimmed)) {
          seenFingerprints.add(trimmed);
          sanitizedFingerprints.push(trimmed);
        }
      }

      const safeWidth =
        Number.isFinite(baseline.viewport.width) && baseline.viewport.width >= 0
          ? baseline.viewport.width
          : 0;
      const safeHeight =
        Number.isFinite(baseline.viewport.height) && baseline.viewport.height >= 0
          ? baseline.viewport.height
          : 0;

      // Authoritative expectedFiles ALWAYS come from the daemon's external session watchedFiles,
      // never from an untrusted browser payload.
      const authoritativeExpectedFiles = existing.session
        ? [...existing.session.watchedFiles]
        : [...baseline.expectedFiles];

      const sanitizedBaseline: RuntimeBaseline = {
        changeId: baseline.changeId,
        tabId: boundTabId,
        documentId: baseline.documentId,
        pageGeneration: baseline.pageGeneration,
        capturedAt: baseline.capturedAt,
        expectedFiles: authoritativeExpectedFiles,
        viewport: { width: safeWidth, height: safeHeight },
        existingFingerprints: sanitizedFingerprints,
      };

      this.verifier.captureBaseline(sanitizedBaseline);
      existing.browserBaselineStatus = "ready";
      if (existing.session) {
        existing.session.browserBaselineStatus = "ready";
        existing.session.browserBaselineReady = true;
      }
      existing.updatedAtMs = this.nowMs();
      return existing;
    }

    const record = this.getOrCreateFastPath(baseline.changeId);
    this.verifier.captureBaseline(baseline);
    record.updatedAtMs = this.nowMs();
    return record;
  }

  /**
   * Lists non-expired external verification sessions strictly bound to `tabId` so the
   * browser Overlay can capture authentic viewport + pre-edit fingerprints and report
   * HMR observations over the existing same-origin Cookie+CSRF heartbeat channel.
   * Never leaks sessions belonging to other tabs, unbound multi-tab sessions, or secrets.
   */
  getPendingExternalSessionsForTab(
    tabId: string
  ): PendingExternalVerificationSession[] {
    this.pruneExpired();
    const nowMs = this.nowMs();
    const matched: Array<{
      createdAtMs: number;
      item: PendingExternalVerificationSession;
    }> = [];

    for (const record of this.records.values()) {
      if (record.origin !== "external_agent" || !record.session) {
        continue;
      }
      if (record.expiresAtMs !== undefined && nowMs >= record.expiresAtMs) {
        continue;
      }
      if (record.browserBaselineStatus === "not_applicable") {
        continue;
      }
      if (record.session.tabId !== tabId) {
        continue;
      }

      matched.push({
        createdAtMs: record.createdAtMs,
        item: {
          verificationId: record.session.verificationId,
          watchedFiles: [...record.session.watchedFiles],
          tabId: record.session.tabId,
          baselineStatus: record.browserBaselineStatus ?? "pending_browser",
          createdAt: record.plan?.createdAt ?? record.session.baselineCapturedAt,
          expiresAt: record.session.expiresAt,
        },
      });
    }

    matched.sort((a, b) => a.createdAtMs - b.createdAtMs);
    // The store's maxExternalSessions bound already caps this list; never silently
    // truncate newer active sessions with a smaller heartbeat-only limit.
    return matched.map((entry) => entry.item);
  }

  setObservation(
    changeId: string,
    observation: RuntimeObservation
  ): VerificationSessionRecord {
    return this.trySetObservation(changeId, observation).record;
  }

  /**
   * Attempts to record a runtime observation with monotonic sequence enforcement (S1),
   * unrelated-file protection (S3/S4), and per-file hash preservation (S2).
   */
  private normalizeObservationRootAliases(
    observation: RuntimeObservation
  ): RuntimeObservation {
    const logicalRoot = normalizeWorktreeRoot(this.projectRoot);
    const canonicalRoot = normalizeWorktreeRoot(this.canonicalProjectRoot);
    if (logicalRoot === canonicalRoot) {
      return observation;
    }
    const isWindowsDrive = /^[a-z]:\//.test(canonicalRoot);
    const canonicalPrefix = `${canonicalRoot}/`;
    const fsCanonicalPrefix = isWindowsDrive
      ? `/@fs/${canonicalRoot}/`
      : `/@fs${canonicalRoot}/`;
    const fsLogicalPrefix = isWindowsDrive
      ? `/@fs/${logicalRoot}`
      : `/@fs${logicalRoot}`;
    const rewritePath = (raw: string): string => {
      const normalized = raw
        .replaceAll("\\", "/")
        .replace(/^([A-Za-z]):\//, (_m, d: string) => `${d.toLowerCase()}:/`);
      const cmpSource = isWindowsDrive ? normalized.toLowerCase() : normalized;
      const cmpPrefix = isWindowsDrive
        ? canonicalPrefix.toLowerCase()
        : canonicalPrefix;
      const cmpFsPrefix = isWindowsDrive
        ? fsCanonicalPrefix.toLowerCase()
        : fsCanonicalPrefix;
      if (cmpSource.startsWith(cmpPrefix)) {
        return `${logicalRoot}${normalized.slice(canonicalRoot.length)}`;
      }
      if (cmpSource.startsWith(cmpFsPrefix)) {
        return `${fsLogicalPrefix}${normalized.slice(fsCanonicalPrefix.length - 1)}`;
      }
      return raw;
    };
    const cloned = structuredClone(observation);
    if (cloned.appliedFiles) {
      cloned.appliedFiles = cloned.appliedFiles.map(rewritePath);
    }
    if (cloned.appliedFileHashes) {
      const remapped: Record<string, string> = {};
      for (const [k, v] of Object.entries(cloned.appliedFileHashes)) {
        remapped[rewritePath(k)] = v;
      }
      cloned.appliedFileHashes = remapped;
    }
    if (cloned.events) {
      for (const ev of cloned.events) {
        if (ev.sourceFile) {
          ev.sourceFile = rewritePath(ev.sourceFile);
        }
      }
    }
    return cloned;
  }

  trySetObservation(
    changeId: string,
    rawObservation: RuntimeObservation
  ): TrySetObservationResult {
    const observation = this.normalizeObservationRootAliases(rawObservation);
    const tombstone = this.expiredTombstones.get(changeId);
    if (tombstone) {
      throw new VerificationSessionConflictError(
        "SESSION_EXPIRED",
        `External verification session "${changeId}" has expired and cannot accept new observations.`
      );
    }

    const existing = this.records.get(changeId);
    if (existing && existing.origin === "external_agent") {
      if (
        existing.expiresAtMs !== undefined &&
        this.nowMs() >= existing.expiresAtMs
      ) {
        throw new VerificationSessionConflictError(
          "SESSION_EXPIRED",
          `External verification session "${changeId}" has expired and cannot accept new observations.`
        );
      }

      const boundTabId = existing.session?.tabId;
      if (!boundTabId) {
        throw new VerificationSessionConflictError(
          "TAB_UNBOUND",
          `External verification session "${changeId}" has no bound target tabId; observation from tab "${observation.tabId}" rejected.`
        );
      }
      if (observation.tabId !== boundTabId) {
        throw new VerificationSessionConflictError(
          "TAB_MISMATCH",
          `Observation tabId "${observation.tabId}" does not match bound target tab "${boundTabId}" for external verification session "${changeId}".`
        );
      }
      // No placeholder or post-edit baseline may back an observation. The browser
      // must complete the real viewport + pre-edit fingerprint handshake first.
      if (
        existing.browserBaselineStatus !== undefined &&
        existing.browserBaselineStatus !== "ready"
      ) {
        throw new VerificationSessionConflictError(
          "BASELINE_NOT_READY",
          `External verification session "${changeId}" has not completed its real browser baseline handshake.`
        );
      }
    }

    const record = this.getOrCreateFastPath(changeId);
    const prev = record.observation;

    const rejectObservation = (
      reason: NonNullable<TrySetObservationResult["reason"]>
    ): TrySetObservationResult => {
      record.lastObservationRejection = {
        reason,
        rejectedAt: this.now(),
        ...(observation.sequence
          ? { sequence: { ...observation.sequence } }
          : {}),
      };
      return { record, accepted: false, reason };
    };

    if (prev) {
      // S3/S4: Do not let a mismatched observation for an unrelated file overwrite
      // an already-recorded matched/failed/inconclusive observation on an external session.
      if (record.origin === "external_agent") {
        const incomingRaw = this.evaluateRawObservation(record, observation);
        const prevRaw = this.evaluateRawObservation(record, prev);
        if (
          incomingRaw.fileAttribution === "mismatched" &&
          prevRaw.fileAttribution !== "mismatched"
        ) {
          return rejectObservation("unrelated_file_ignored");
        }
      }

      // S1: Enforce monotonic causal ordering (documentGeneration, updateRound, eventSeq)
      if (prev.sequence && observation.sequence) {
        const cmp = compareObservationSequence(
          observation.sequence,
          prev.sequence
        );
        if (cmp < 0) {
          return rejectObservation("stale_sequence");
        }
        if (cmp === 0) {
          return rejectObservation("duplicate_sequence");
        }
      } else if (prev.sequence && !observation.sequence) {
        // Once a session has accepted a sequenced observation, an unsequenced legacy
        // payload can NEVER overwrite sequenced evidence or erase the sequence watermark.
        if (observation.pageGeneration < prev.sequence.documentGeneration) {
          return rejectObservation("stale_generation");
        }
        return rejectObservation("legacy_cannot_override_sequenced");
      } else if (!prev.sequence && observation.sequence) {
        if (observation.sequence.documentGeneration < prev.pageGeneration) {
          return rejectObservation("stale_generation");
        }
      } else {
        // Both legacy (unsequenced) observations
        if (observation.pageGeneration < prev.pageGeneration) {
          return rejectObservation("stale_generation");
        }
        if (observation.pageGeneration === prev.pageGeneration) {
          if (observation.documentId !== prev.documentId) {
            return rejectObservation("legacy_document_mismatch");
          }
          const prevRaw = this.evaluateRawObservation(record, prev);
          const incomingRaw = this.evaluateRawObservation(record, observation);
          if (
            prevRaw.status === "regression_detected" &&
            incomingRaw.status !== "regression_detected"
          ) {
            return rejectObservation("legacy_conflict_with_failure");
          }
          if (
            prevRaw.status === "regression_detected" &&
            incomingRaw.status === "regression_detected"
          ) {
            const prevTs = parseIsoMsSafe(prev.observedAt);
            const incomingTs = parseIsoMsSafe(observation.observedAt);
            if (prevTs !== null && incomingTs !== null && incomingTs < prevTs) {
              return rejectObservation("legacy_stale_timestamp");
            }
          }
        }
      }
    }

    delete record.lastObservationRejection;
    record.observation = structuredClone(observation);
    record.updatedAtMs = this.nowMs();
    return { record, accepted: true };
  }

  /**
   * Evaluates a single incoming observation in isolation (ignoring prior session drift,
   * unconfirmed-file state, or prior delivery failures) so observation ingestion can
   * determine whether the incoming round itself succeeded or reported a regression.
   */
  evaluateRawIncomingObservation(
    changeId: string,
    rawObservation: RuntimeObservation
  ): VerificationEvidence {
    const observation = this.normalizeObservationRootAliases(rawObservation);
    const record = this.getOrCreateFastPath(changeId);
    return this.evaluateRawObservation(record, observation);
  }

  /**
   * Records permanent observation delivery failures reported over the authenticated
   * browser heartbeat channel (v0.3 S5), strictly enforcing bound-tab ownership.
   */
  recordDeliveryFailures(
    tabId: string,
    failures: readonly ObservationDeliveryFailure[] | undefined
  ): number {
    if (!failures || failures.length === 0) {
      return 0;
    }
    const nowMs = this.nowMs();
    let recorded = 0;

    for (const failure of failures) {
      const changeId = failure.verificationId;
      if (!changeId) {
        continue;
      }
      if (this.expiredTombstones.has(changeId)) {
        continue;
      }
      const record = this.records.get(changeId);
      if (!record || record.origin !== "external_agent") {
        continue;
      }
      if (record.expiresAtMs !== undefined && nowMs >= record.expiresAtMs) {
        continue;
      }
      // Strict multi-tab isolation: only the bound tab may report delivery failures.
      if (record.session?.tabId !== tabId) {
        continue;
      }
      // Ignore failures strictly older than an already-accepted sequenced observation.
      if (
        record.observation?.sequence &&
        compareObservationSequence(failure.sequence, record.observation.sequence) < 0
      ) {
        continue;
      }
      // Keep the highest-sequence delivery failure for this session.
      if (
        record.deliveryFailure &&
        compareObservationSequence(
          failure.sequence,
          record.deliveryFailure.sequence
        ) < 0
      ) {
        continue;
      }
      record.deliveryFailure = cloneDeliveryFailure(failure);
      record.updatedAtMs = nowMs;
      recorded += 1;
    }

    return recorded;
  }

  /**
   * Clears an active S5 delivery failure once a strictly newer sequenced observation
   * (confirmed regression or version-bound live-matching pass) supersedes it.
   */
  clearSupersededDeliveryFailure(
    changeId: string,
    sequence: ObservationSequence | undefined
  ): boolean {
    const record = this.records.get(changeId);
    if (!record || !record.deliveryFailure || !sequence) {
      return false;
    }
    if (
      compareObservationSequence(sequence, record.deliveryFailure.sequence) > 0
    ) {
      delete record.deliveryFailure;
      record.updatedAtMs = this.nowMs();
      return true;
    }
    return false;
  }

  private evaluateRawObservation(
    record: VerificationSessionRecord,
    observation: RuntimeObservation
  ): VerificationEvidence {
    const targetTabId = record.session?.tabId ?? observation.tabId;
    return this.verifier.evaluate({
      changeId: record.changeId,
      connectedTabIds: [targetTabId],
      projectRoot: this.projectRoot,
      targetTabId,
      observation,
      origin: record.origin,
      now: this.now,
    });
  }

  deleteObservation(changeId: string): void {
    const record = this.records.get(changeId);
    if (record) {
      delete record.observation;
      delete record.observedFileHashes;
      delete record.unprovenObservedFiles;
      delete record.deliveryFailure;
      record.updatedAtMs = this.nowMs();
    }
  }

  /**
   * Records cryptographic per-file hashes bound by the incoming browser observation
   * (`observation.appliedFileHashes`) after raw checks passed (v0.3 S2).
   *
   * SECURITY / ANTI-FALSE-PASS INVARIANT:
   * - NEVER reads current live disk bytes as a stand-in for what the observation saw!
   * - If `appliedFileHashes` carries an older v1 hash after v2 was written to disk,
   *   storing v1 causes `reconcileExternalSessionState` to immediately flag disk drift
   *   (`superseded` / `inconclusive`).
   * - If `appliedFileHashes` omits a matched watched file, that file is recorded in
   *   `unprovenObservedFiles` (`missing_version_binding` -> `inconclusive`), never `passed`.
   */
  snapshotObservedFrontendHashes(
    changeId: string,
    rawObservation: RuntimeObservation,
    evidence: VerificationEvidence
  ): void {
    const observation = this.normalizeObservationRootAliases(rawObservation);
    const record = this.records.get(changeId);
    if (
      !record ||
      record.origin !== "external_agent" ||
      !record.session ||
      evidence.status !== "checks_passed"
    ) {
      return;
    }

    const watchedSet = new Set(record.session.watchedFiles);
    const observedTargets = new Set<string>();
    if (Array.isArray(observation.appliedFiles)) {
      for (const rawApplied of observation.appliedFiles) {
        if (rawApplied.trim() === "*") {
          continue;
        }
        const rel = resolveObservedAppliedFileToRelative(
          rawApplied,
          this.projectRoot
        );
        if (rel && watchedSet.has(rel)) {
          observedTargets.add(rel);
        }
      }
    }
    if (observedTargets.size === 0) {
      return;
    }

    const boundHashes = new Map<string, string>();
    if (observation.appliedFileHashes) {
      for (const [rawKey, rawHash] of Object.entries(
        observation.appliedFileHashes
      )) {
        if (typeof rawHash !== "string" || !SHA256_HEX_PATTERN.test(rawHash)) {
          continue;
        }
        const rel = resolveObservedAppliedFileToRelative(
          rawKey,
          this.projectRoot
        );
        if (rel && watchedSet.has(rel)) {
          boundHashes.set(rel, rawHash.toLowerCase());
        }
      }
    }

    const newlyConfirmed: Record<string, string> = {};
    const liveMatchingConfirmed = new Set<string>();
    const unprovenSet = new Set<string>(record.unprovenObservedFiles ?? []);

    for (const relFile of observedTargets) {
      const boundHash = boundHashes.get(relFile);
      if (boundHash !== undefined) {
        newlyConfirmed[relFile] = boundHash;
        unprovenSet.delete(relFile);
        const liveProbe = probeContainedFileHashSync(
          this.projectRoot,
          this.fs,
          relFile
        );
        if (liveProbe.status === "ok" && liveProbe.sha256 === boundHash) {
          liveMatchingConfirmed.add(relFile);
        }
      } else {
        unprovenSet.add(relFile);
      }
    }

    if (unprovenSet.size > 0) {
      record.unprovenObservedFiles = Array.from(unprovenSet).sort();
    } else {
      delete record.unprovenObservedFiles;
    }

    if (Object.keys(newlyConfirmed).length > 0) {
      record.observedFileHashes = {
        ...(record.observedFileHashes ?? {}),
        ...newlyConfirmed,
      };
      record.updatedAtMs = this.nowMs();

      // Clear explicit drift ONLY for observed frontend files whose bound observation hash
      // actually matches live disk and that do not still have superseded external evidence.
      if (record.activeDrift?.explicit && liveMatchingConfirmed.size > 0) {
        const remaining = record.activeDrift.driftedFiles.filter((file) => {
          if (!liveMatchingConfirmed.has(file)) {
            return true;
          }
          const stillHasSupersededExternal = this.verifier
            .getExternalEvidence(changeId)
            .some(
              (ev) =>
                ev.lifecycleStatus === "superseded" &&
                file in ev.provenance.fileHashes
            );
          return stillHasSupersededExternal;
        });
        if (remaining.length === 0) {
          delete record.activeDrift;
        } else {
          record.activeDrift.driftedFiles = remaining;
        }
      }
    }

    // Clear active S5 deliveryFailure ONLY when a strictly newer sequenced observation
    // proved live-matching hashes for every matched file in this batch.
    if (
      record.deliveryFailure &&
      observation.sequence &&
      compareObservationSequence(
        observation.sequence,
        record.deliveryFailure.sequence
      ) > 0 &&
      liveMatchingConfirmed.size === observedTargets.size &&
      unprovenSet.size === 0
    ) {
      delete record.deliveryFailure;
      record.updatedAtMs = this.nowMs();
    }
  }

  registerInvariants(
    changeId: string,
    invariants: readonly VerifiableInvariantRef[]
  ): void {
    const record = this.getOrCreateFastPath(changeId);
    this.verifier.registerInvariants(changeId, invariants);
    record.invariants = structuredClone([
      ...this.verifier.getRegisteredInvariants(changeId),
    ]);
    record.updatedAtMs = this.nowMs();
  }

  recordExternalEvidence(evidence: IngestedExternalEvidence): void {
    const record = this.getOrCreateFastPath(evidence.changeId);
    this.verifier.recordExternalEvidence(evidence);
    record.externalEvidence = structuredClone([
      ...this.verifier.getExternalEvidence(evidence.changeId),
    ]);

    // When fresh verified evidence arrives for explicitly drifted files, narrow or clear explicit drift
    if (
      evidence.attributionStatus === "verified_match" &&
      record.activeDrift?.explicit
    ) {
      if (record.activeDrift.driftedFiles.length === 0) {
        delete record.activeDrift;
      } else {
        const verifiedFiles = new Set(Object.keys(evidence.provenance.fileHashes));
        const remaining = record.activeDrift.driftedFiles.filter(
          (file) => !verifiedFiles.has(file)
        );
        if (remaining.length === 0) {
          delete record.activeDrift;
        } else {
          record.activeDrift.driftedFiles = remaining;
        }
      }
    }

    record.updatedAtMs = this.nowMs();
  }

  recordWriteAudit(changeId: string, report: WriteAuditReport): void {
    const record = this.getOrCreateFastPath(changeId);
    this.verifier.recordWriteAudit(changeId, report);
    record.writeAudit = structuredClone(report);
    record.updatedAtMs = this.nowMs();
  }

  setHmrTimer(changeId: string, timer: ReturnType<typeof setTimeout>): void {
    const record = this.getOrCreateFastPath(changeId);
    if (record.hmrTimer) {
      clearTimeout(record.hmrTimer);
    }
    record.hmrTimer = timer;
    record.updatedAtMs = this.nowMs();
  }

  cancelHmrTimer(changeId: string): boolean {
    const record = this.records.get(changeId);
    if (!record || !record.hmrTimer) {
      return false;
    }
    clearTimeout(record.hmrTimer);
    delete record.hmrTimer;
    record.updatedAtMs = this.nowMs();
    return true;
  }

  /**
   * Marks prior passing evidence for `changeId` as `superseded` upon workspace drift
   * while preserving historical records so stale passing verdicts can never be reused.
   */
  invalidateOnDrift(
    changeId: string,
    input: InvalidateOnDriftInput
  ): SessionDriftRecord | null {
    const record = this.records.get(changeId);
    if (!record) {
      return null;
    }

    const explicit = input.explicit ?? true;
    const normalizedDrifted = dedupSortedStrings(
      (input.driftedFiles ?? []).map((file) => {
        try {
          return this.fs.normalizeProjectPath(file);
        } catch {
          return file.replaceAll("\\", "/").trim();
        }
      })
    );
    const detectedAt = this.now();
    const baseVer =
      record.plan?.baselineVersion ?? record.baselineVersion ?? changeId;
    const supersededVersion =
      normalizedDrifted.length > 0
        ? `superseded:${baseVer}:modified(${normalizedDrifted.join(",")})`
        : `superseded:${baseVer}:drift`;
    const reason =
      input.reason ??
      (normalizedDrifted.length > 0
        ? `Workspace drift detected on file(s): ${normalizedDrifted.join(", ")}.`
        : "Workspace drift invalidated prior verification evidence.");

    this.verifier.supersedeExternalEvidence(changeId, {
      reason,
      at: detectedAt,
      ...(normalizedDrifted.length > 0
        ? { driftedFiles: normalizedDrifted }
        : {}),
      ...(input.dimensions !== undefined
        ? { dimensions: input.dimensions }
        : {}),
    });
    record.externalEvidence = structuredClone([
      ...this.verifier.getExternalEvidence(changeId),
    ]);

    if (explicit && record.observedFileHashes) {
      if (normalizedDrifted.length === 0) {
        delete record.observedFileHashes;
      } else {
        for (const file of normalizedDrifted) {
          delete record.observedFileHashes[file];
        }
        if (Object.keys(record.observedFileHashes).length === 0) {
          delete record.observedFileHashes;
        }
      }
    }

    const driftRecord: SessionDriftRecord = {
      detectedAt,
      driftedFiles: normalizedDrifted,
      reason,
      explicit,
      supersededVersion,
    };

    if (record.activeDrift?.explicit && !explicit) {
      // Preserve explicit drift while adding newly detected disk drift files
      record.activeDrift = {
        ...record.activeDrift,
        driftedFiles: dedupSortedStrings([
          ...record.activeDrift.driftedFiles,
          ...normalizedDrifted,
        ]),
        supersededVersion,
      };
    } else {
      record.activeDrift = driftRecord;
    }

    record.driftHistory.push(driftRecord);
    if (record.driftHistory.length > MAX_DRIFT_HISTORY_PER_SESSION) {
      record.driftHistory.splice(
        0,
        record.driftHistory.length - MAX_DRIFT_HISTORY_PER_SESSION
      );
    }
    record.updatedAtMs = this.nowMs();
    return structuredClone(driftRecord);
  }

  /**
   * Evaluates verification evidence for `changeId`, reconciling live disk drift,
   * superseded evidence records, and expired/pruned tombstones cleanly.
   */
  evaluateVerification(
    input: EvaluateSessionVerificationInput
  ): VerificationEvidence {
    const { changeId, connectedTabIds } = input;
    const record = this.records.get(changeId);
    const tombstone = !record ? this.expiredTombstones.get(changeId) : undefined;

    if (tombstone) {
      const expiredVersion = `expired:${tombstone.baselineVersion ?? changeId}`;
      const sessionInvalidation: SessionInvalidationState = {
        status: "expired",
        reason: `External verification session "${changeId}" expired and was pruned (${expiredVersion}); prior passing evidence cannot be reused.`,
      };
      return this.verifier.evaluate({
        changeId,
        connectedTabIds,
        projectRoot: this.projectRoot,
        origin: tombstone.origin,
        activeBaselineVersion: expiredVersion,
        sessionInvalidation,
        now: this.now,
      });
    }

    const origin: VerificationOrigin = record?.origin ?? "pev_fast_path";
    const targetTabId = record?.session?.tabId;
    const observation = record?.observation;

    let activeBaselineVersion: string | undefined;
    let sessionInvalidation: SessionInvalidationState | undefined;
    let driftedFiles: string[] | undefined;
    let unconfirmedModifiedFiles: string[] | undefined;
    let staleObservedFiles: string[] | undefined;
    let frontendFileStateIssues: FrontendFileStateIssue[] | undefined;
    let deliveryFailure: ObservationDeliveryFailure | undefined;
    let hasConfirmedVersionEvidence = false;

    if (record && record.origin === "external_agent") {
      const reconciled = this.reconcileExternalSessionState(record);
      activeBaselineVersion = reconciled.activeBaselineVersion;
      sessionInvalidation = reconciled.sessionInvalidation;
      if (reconciled.driftedFiles.length > 0) {
        driftedFiles = reconciled.driftedFiles;
      }
      if (
        !input.skipUnconfirmedFrontendCheck &&
        reconciled.unconfirmedModifiedFiles.length > 0
      ) {
        unconfirmedModifiedFiles = reconciled.unconfirmedModifiedFiles;
      }
      if (
        !input.skipUnconfirmedFrontendCheck &&
        reconciled.staleObservedFiles.length > 0
      ) {
        staleObservedFiles = reconciled.staleObservedFiles;
      }
      if (
        !input.skipUnconfirmedFrontendCheck &&
        reconciled.frontendFileStateIssues.length > 0
      ) {
        frontendFileStateIssues = reconciled.frontendFileStateIssues;
      }
      if (
        !input.skipUnconfirmedFrontendCheck &&
        reconciled.deliveryFailure !== undefined
      ) {
        deliveryFailure = reconciled.deliveryFailure;
      }
      hasConfirmedVersionEvidence = reconciled.hasConfirmedVersionEvidence;
    } else if (record?.activeDrift) {
      activeBaselineVersion = record.activeDrift.supersededVersion;
      driftedFiles =
        record.activeDrift.driftedFiles.length > 0
          ? [...record.activeDrift.driftedFiles]
          : undefined;
      sessionInvalidation = {
        status: "superseded",
        reason: record.activeDrift.reason,
        ...(driftedFiles ? { driftedFiles } : {}),
      };
    }

    const evidence = this.verifier.evaluate({
      changeId,
      connectedTabIds,
      projectRoot: this.projectRoot,
      ...(targetTabId !== undefined ? { targetTabId } : {}),
      ...(observation !== undefined ? { observation } : {}),
      origin,
      ...(activeBaselineVersion !== undefined
        ? { activeBaselineVersion }
        : {}),
      ...(sessionInvalidation !== undefined ? { sessionInvalidation } : {}),
      ...(driftedFiles !== undefined ? { driftedFiles } : {}),
      ...(unconfirmedModifiedFiles !== undefined
        ? { unconfirmedModifiedFiles }
        : {}),
      ...(staleObservedFiles !== undefined ? { staleObservedFiles } : {}),
      ...(frontendFileStateIssues !== undefined
        ? { frontendFileStateIssues }
        : {}),
      ...(deliveryFailure !== undefined ? { deliveryFailure } : {}),
      hasConfirmedVersionEvidence,
      now: this.now,
    });

    const lastObservationRejection: ObservationRejectionRecord | undefined =
      record?.lastObservationRejection
        ? {
            reason: record.lastObservationRejection.reason,
            rejectedAt: record.lastObservationRejection.rejectedAt,
            ...(record.lastObservationRejection.sequence
              ? { sequence: { ...record.lastObservationRejection.sequence } }
              : {}),
          }
        : undefined;

    if (
      record &&
      record.origin === "external_agent" &&
      record.browserBaselineStatus !== undefined
    ) {
      const rtBaseline = this.verifier.getBaseline(changeId);
      const isReady = record.browserBaselineStatus === "ready";
      const browserBaseline: BrowserBaselineHandshakeInfo = {
        status: record.browserBaselineStatus,
        ready: isReady,
        ...(isReady && rtBaseline
          ? {
              capturedAt: rtBaseline.capturedAt,
              viewport: { ...rtBaseline.viewport },
              existingFingerprintCount: rtBaseline.existingFingerprints.length,
            }
          : {}),
      };
      return {
        ...evidence,
        browserBaseline,
        ...(lastObservationRejection !== undefined
          ? { lastObservationRejection }
          : {}),
      };
    }

    if (lastObservationRejection !== undefined) {
      return {
        ...evidence,
        lastObservationRejection,
      };
    }

    return evidence;
  }

  /**
   * Atomically prunes all TTL-expired sessions, freeing timers, baseline snapshot refs,
   * and ChangeVerifier entries while leaving only a compact bounded tombstone.
   */
  pruneExpired(nowMs: number = this.nowMs()): string[] {
    const pruned: string[] = [];
    for (const [changeId, record] of this.records.entries()) {
      if (record.expiresAtMs !== undefined && nowMs >= record.expiresAtMs) {
        this.dispose(changeId, { recordTombstoneReason: "ttl_expired" });
        pruned.push(changeId);
      }
    }
    return pruned;
  }

  /**
   * Atomically disposes a single session and releases EVERY associated resource:
   * HMR timer, shared baseline snapshot reference, and all ChangeVerifier maps.
   */
  dispose(
    changeId: string,
    options: { recordTombstoneReason?: "ttl_expired" | "capacity_evicted" } = {}
  ): boolean {
    const record = this.records.get(changeId);
    if (!record) {
      return this.verifier.disposeChange(changeId);
    }

    if (record.hmrTimer) {
      clearTimeout(record.hmrTimer);
      delete record.hmrTimer;
    }

    if (record.baselineRef) {
      record.baselineRef.release();
      delete record.baselineRef;
    }

    this.verifier.disposeChange(changeId);
    this.records.delete(changeId);

    if (
      options.recordTombstoneReason &&
      record.origin === "external_agent"
    ) {
      this.recordTombstone({
        changeId,
        origin: record.origin,
        ...(record.plan?.baselineVersion !== undefined
          ? { baselineVersion: record.plan.baselineVersion }
          : record.baselineVersion !== undefined
            ? { baselineVersion: record.baselineVersion }
            : {}),
        expiresAt:
          record.session?.expiresAt ??
          (record.expiresAtMs !== undefined
            ? new Date(record.expiresAtMs).toISOString()
            : this.now()),
        evictedAt: this.now(),
        reason: options.recordTombstoneReason,
      });
    }

    return true;
  }

  /**
   * Atomically disposes ALL active sessions, cancels EVERY pending timer, releases
   * EVERY baseline snapshot handle, clears ChangeVerifier, and clears tombstones.
   */
  disposeAll(): void {
    for (const changeId of Array.from(this.records.keys())) {
      this.dispose(changeId);
    }
    this.verifier.clear();
    this.expiredTombstones.clear();
  }

  getStats(): VerificationSessionStoreStats {
    let externalSessionCount = 0;
    let fastPathSessionCount = 0;
    let activeTimerCount = 0;
    for (const record of this.records.values()) {
      if (record.origin === "external_agent") {
        externalSessionCount += 1;
      } else {
        fastPathSessionCount += 1;
      }
      if (record.hmrTimer) {
        activeTimerCount += 1;
      }
    }
    return {
      totalActiveSessions: this.records.size,
      externalSessionCount,
      fastPathSessionCount,
      activeTimerCount,
      tombstoneCount: this.expiredTombstones.size,
    };
  }

  private reconcileExternalSessionState(record: VerificationSessionRecord): {
    activeBaselineVersion?: string;
    sessionInvalidation?: SessionInvalidationState;
    driftedFiles: string[];
    unconfirmedModifiedFiles: string[];
    staleObservedFiles: string[];
    frontendFileStateIssues: FrontendFileStateIssue[];
    deliveryFailure?: ObservationDeliveryFailure;
    hasConfirmedVersionEvidence: boolean;
  } {
    const plan = record.plan ?? record.session?.plan;
    const baseVer = plan?.baselineVersion ?? record.baselineVersion ?? record.changeId;

    if (record.expiresAtMs !== undefined && this.nowMs() >= record.expiresAtMs) {
      return {
        activeBaselineVersion: `expired:${baseVer}`,
        sessionInvalidation: {
          status: "expired",
          reason: `External verification session "${record.changeId}" expired (expired:${baseVer}); prior passing evidence cannot be reused.`,
        },
        driftedFiles: [],
        unconfirmedModifiedFiles: [],
        staleObservedFiles: [],
        frontendFileStateIssues: [],
        ...(record.deliveryFailure
          ? { deliveryFailure: cloneDeliveryFailure(record.deliveryFailure) }
          : {}),
        hasConfirmedVersionEvidence: false,
      };
    }

    const diskDriftedFiles = new Set<string>();
    const staleObservedSet = new Set<string>();
    const frontendIssuesByKey = new Map<string, FrontendFileStateIssue>();
    const addFrontendIssue = (issue: FrontendFileStateIssue): void => {
      const key = `${issue.file}::${issue.kind}`;
      if (!frontendIssuesByKey.has(key)) {
        frontendIssuesByKey.set(key, issue);
      }
    };

    const probeCache = new Map<string, ContainedFileHashProbe>();
    const probeFile = (relFile: string): ContainedFileHashProbe => {
      const cached = probeCache.get(relFile);
      if (cached) {
        return cached;
      }
      const result = probeContainedFileHashSync(this.projectRoot, this.fs, relFile);
      probeCache.set(relFile, result);
      return result;
    };

    const verifyFileStillMatches = (
      relFile: string,
      expectedHash: string
    ): void => {
      if (diskDriftedFiles.has(relFile)) {
        return;
      }
      const probe = probeFile(relFile);
      if (probe.status !== "ok" || probe.sha256 !== expectedHash.toLowerCase()) {
        diskDriftedFiles.add(relFile);
      }
    };

    const evidences = this.verifier.getExternalEvidence(record.changeId);
    const testEvidences = evidences.filter(
      (e) =>
        e.tests.length > 0 ||
        e.provenance.source === "vitest_json" ||
        (e.attributionStatus !== "verified_match" &&
          e.contractCheck === undefined)
    );
    const latestTest = testEvidences[testEvidences.length - 1];
    if (latestTest && latestTest.attributionStatus === "verified_match") {
      for (const [file, expectedHash] of Object.entries(
        latestTest.provenance.fileHashes
      )) {
        verifyFileStillMatches(file, expectedHash);
      }
    }

    const contractEvidences = evidences.filter(
      (e) =>
        e.contractCheck !== undefined || e.provenance.source === "openapi_diff"
    );
    const latestContract = contractEvidences[contractEvidences.length - 1];
    if (
      latestContract &&
      latestContract.attributionStatus === "verified_match"
    ) {
      const contractFile = latestContract.contractCheck?.contractFile;
      if (
        contractFile &&
        contractFile in latestContract.provenance.fileHashes
      ) {
        verifyFileStillMatches(
          contractFile,
          latestContract.provenance.fileHashes[contractFile]!
        );
      } else {
        for (const [file, expectedHash] of Object.entries(
          latestContract.provenance.fileHashes
        )) {
          verifyFileStillMatches(file, expectedHash);
        }
      }
    }

    if (record.observedFileHashes) {
      for (const [file, expectedHash] of Object.entries(
        record.observedFileHashes
      )) {
        const probe = probeFile(file);
        if (probe.status === "deleted") {
          diskDriftedFiles.add(file);
          staleObservedSet.add(file);
          addFrontendIssue({
            file,
            kind: "deleted",
            reason: `Observed frontend file "${file}" was deleted or renamed on disk after browser confirmation.`,
          });
        } else if (probe.status === "unreadable") {
          diskDriftedFiles.add(file);
          staleObservedSet.add(file);
          addFrontendIssue({
            file,
            kind: "unreadable",
            reason: probe.reason,
          });
        } else if (probe.sha256 !== expectedHash.toLowerCase()) {
          diskDriftedFiles.add(file);
          staleObservedSet.add(file);
        }
      }
    }

    // S2: Flag any matched watched file observed without cryptographic `appliedFileHashes`.
    const unprovenSet = new Set<string>(record.unprovenObservedFiles ?? []);
    for (const file of unprovenSet) {
      addFrontendIssue({
        file,
        kind: "missing_version_binding",
        reason: `Observation for "${file}" omitted appliedFileHashes; cannot prove the browser observed the current file version on disk.`,
      });
    }

    // S2: Compute watched frontend files actually modified relative to session baseline
    // that have NOT yet been confirmed by a version-bound browser observation, while
    // explicitly surfacing deleted, unreadable, and uncovered-baseline watched files.
    const unconfirmedModifiedSet = new Set<string>();
    const watchedFiles = record.session?.watchedFiles ?? [];
    for (const wf of watchedFiles) {
      if (!isFrontendUiRelativePath(wf)) {
        continue;
      }
      if (record.observedFileHashes && wf in record.observedFileHashes) {
        continue;
      }
      if (unprovenSet.has(wf)) {
        continue;
      }
      if (!record.baselineRef) {
        continue;
      }
      const probe = probeFile(wf);
      const baselineHash = record.baselineRef.getFileHash(wf);
      const uncoveredReason = record.baselineRef.getUncoveredReason(wf);

      if (probe.status === "deleted") {
        if (baselineHash !== undefined || uncoveredReason !== undefined) {
          addFrontendIssue({
            file: wf,
            kind: "deleted",
            reason: `Watched frontend file "${wf}" existed or was tracked at session start but is now deleted or renamed on disk.`,
          });
        }
        continue;
      }
      if (probe.status === "unreadable") {
        addFrontendIssue({
          file: wf,
          kind: "unreadable",
          reason: probe.reason,
        });
        continue;
      }
      if (baselineHash !== undefined) {
        if (probe.sha256 !== baselineHash.toLowerCase()) {
          unconfirmedModifiedSet.add(wf);
        }
      } else if (uncoveredReason !== undefined) {
        addFrontendIssue({
          file: wf,
          kind: "uncovered_baseline",
          reason: `Watched frontend file "${wf}" was uncovered in session baseline (${uncoveredReason}) and has no version-bound browser observation; cannot assume it is unmodified.`,
        });
      } else {
        // Newly created frontend file after session baseline capture
        unconfirmedModifiedSet.add(wf);
      }
    }
    const unconfirmedModifiedFiles = Array.from(unconfirmedModifiedSet).sort();
    const staleObservedFiles = Array.from(staleObservedSet).sort();
    const frontendFileStateIssues = Array.from(frontendIssuesByKey.values()).sort(
      (a, b) =>
        a.file.localeCompare(b.file) || a.kind.localeCompare(b.kind)
    );

    const activeDeliveryFailure =
      record.deliveryFailure &&
      (!record.observation?.sequence ||
        compareObservationSequence(
          record.deliveryFailure.sequence,
          record.observation.sequence
        ) >= 0)
        ? cloneDeliveryFailure(record.deliveryFailure)
        : undefined;

    const sortedDiskDrifted = Array.from(diskDriftedFiles).sort();
    if (sortedDiskDrifted.length > 0) {
      const sameExistingDiskDrift =
        record.activeDrift !== undefined &&
        !record.activeDrift.explicit &&
        record.activeDrift.driftedFiles.length === sortedDiskDrifted.length &&
        record.activeDrift.driftedFiles.every(
          (f, idx) => f === sortedDiskDrifted[idx]
        );
      if (sameExistingDiskDrift) {
        // Still ensure any newly ingested/active evidence matching drifted files is superseded
        const newlySuperseded = this.verifier.supersedeExternalEvidence(
          record.changeId,
          {
            reason: `${DISK_DRIFT_REASON_PREFIX} Modified after verification: ${sortedDiskDrifted.join(", ")}.`,
            at: this.now(),
            driftedFiles: sortedDiskDrifted,
          }
        );
        if (newlySuperseded > 0) {
          record.externalEvidence = structuredClone([
            ...this.verifier.getExternalEvidence(record.changeId),
          ]);
        }
      } else {
        this.invalidateOnDrift(record.changeId, {
          driftedFiles: sortedDiskDrifted,
          reason: `${DISK_DRIFT_REASON_PREFIX} Modified after verification: ${sortedDiskDrifted.join(", ")}.`,
          explicit: false,
        });
      }
    } else if (!record.activeDrift?.explicit) {
      // Live disk cryptographically matches latest evidence again (e.g. file reverted to tested bytes);
      // restore ONLY latest disk-drifted evidence without reviving older historical entries.
      const reactivated = this.verifier.reactivateExternalEvidence(
        record.changeId,
        (ev) =>
          (ev === latestTest || ev === latestContract) &&
          (ev.supersededReason?.startsWith(DISK_DRIFT_REASON_PREFIX) ?? false)
      );
      if (reactivated > 0) {
        record.externalEvidence = structuredClone([
          ...this.verifier.getExternalEvidence(record.changeId),
        ]);
      }
      if (record.activeDrift && !record.activeDrift.explicit) {
        delete record.activeDrift;
      }
    }

    const combinedDrifted = dedupSortedStrings([
      ...sortedDiskDrifted,
      ...(record.activeDrift?.driftedFiles ?? []),
    ]);

    const hasConfirmedVersionEvidence =
      record.observedFileHashes !== undefined &&
      Object.keys(record.observedFileHashes).length > 0 &&
      combinedDrifted.length === 0 &&
      unconfirmedModifiedFiles.length === 0 &&
      frontendFileStateIssues.length === 0 &&
      activeDeliveryFailure === undefined;

    if (combinedDrifted.length > 0) {
      return {
        activeBaselineVersion: `superseded:${baseVer}:modified(${combinedDrifted.join(",")})`,
        driftedFiles: combinedDrifted,
        unconfirmedModifiedFiles,
        staleObservedFiles,
        frontendFileStateIssues,
        ...(activeDeliveryFailure ? { deliveryFailure: activeDeliveryFailure } : {}),
        hasConfirmedVersionEvidence,
      };
    }

    if (record.activeDrift?.explicit) {
      return {
        activeBaselineVersion: record.activeDrift.supersededVersion,
        sessionInvalidation: {
          status: "superseded",
          reason: record.activeDrift.reason,
        },
        driftedFiles: [],
        unconfirmedModifiedFiles,
        staleObservedFiles,
        frontendFileStateIssues,
        ...(activeDeliveryFailure ? { deliveryFailure: activeDeliveryFailure } : {}),
        hasConfirmedVersionEvidence,
      };
    }

    return {
      ...(plan ? { activeBaselineVersion: plan.baselineVersion } : {}),
      driftedFiles: [],
      unconfirmedModifiedFiles,
      staleObservedFiles,
      frontendFileStateIssues,
      ...(activeDeliveryFailure ? { deliveryFailure: activeDeliveryFailure } : {}),
      hasConfirmedVersionEvidence,
    };
  }

  private enforceExternalCapacity(): void {
    const externalIds: string[] = [];
    for (const [id, rec] of this.records.entries()) {
      if (rec.origin === "external_agent") {
        externalIds.push(id);
      }
    }
    let idx = 0;
    while (externalIds.length - idx >= this.maxExternalSessions) {
      const oldestId = externalIds[idx]!;
      idx += 1;
      this.dispose(oldestId, { recordTombstoneReason: "capacity_evicted" });
    }
  }

  private enforceFastPathCapacity(): void {
    const fastPathIds: string[] = [];
    for (const [id, rec] of this.records.entries()) {
      if (rec.origin === "pev_fast_path") {
        fastPathIds.push(id);
      }
    }
    let idx = 0;
    while (fastPathIds.length - idx >= this.maxFastPathSessions) {
      const oldestId = fastPathIds[idx]!;
      idx += 1;
      this.dispose(oldestId);
    }
  }

  private recordTombstone(tombstone: ExpiredSessionTombstone): void {
    this.expiredTombstones.delete(tombstone.changeId);
    this.expiredTombstones.set(tombstone.changeId, tombstone);
    while (this.expiredTombstones.size > this.maxExpiredTombstones) {
      const oldestKey = this.expiredTombstones.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.expiredTombstones.delete(oldestKey);
    }
  }
}
