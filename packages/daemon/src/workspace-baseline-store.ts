import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { NodeFileSystemPort, sha256 } from "@pev/core";
import type {
  BaselineSkipReason,
  BaselineUncoveredEntry,
  WorkspaceBaselineCoverage,
} from "@pev/protocol";
import {
  IGNORED_SCAN_DIRS,
  MAX_BASELINE_FILE_BYTES,
} from "./audit-coordinator.js";
import { isProtectedInternalPath } from "./edit-coordinator.js";

export const DEFAULT_BASELINE_MEMORY_BUDGET_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_BASELINE_METADATA_BUDGET_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_BASELINE_IO_CONCURRENCY = 16;
export const MAX_REPORTED_UNCOVERED_FILES = 200;

/**
 * Thrown when `maxMetadataBytes` cannot even cover the minimum per-path bookkeeping
 * metadata required to track candidate/uncovered paths for a snapshot (v0.3 S6).
 */
export class BaselineMetadataBudgetError extends Error {
  readonly code = "METADATA_BUDGET_EXCEEDED" as const;
  readonly requiredMetadataBytes: number;
  readonly availableMetadataBytes: number;
  readonly maxMetadataBytes: number;
  readonly candidatePathCount: number;

  constructor(details: {
    requiredMetadataBytes: number;
    availableMetadataBytes: number;
    maxMetadataBytes: number;
    candidatePathCount: number;
  }) {
    super(
      `Insufficient baseline metadata budget: tracking ${details.candidatePathCount} candidate path(s) requires at least ${details.requiredMetadataBytes} B, but only ${details.availableMetadataBytes} B of ${details.maxMetadataBytes} B maxMetadataBytes is available.`
    );
    this.name = "BaselineMetadataBudgetError";
    this.requiredMetadataBytes = details.requiredMetadataBytes;
    this.availableMetadataBytes = details.availableMetadataBytes;
    this.maxMetadataBytes = details.maxMetadataBytes;
    this.candidatePathCount = details.candidatePathCount;
  }
}

/**
 * Thrown when an in-flight baseline snapshot capture is cancelled via AbortSignal
 * or invalidated by `WorkspaceBaselineStore.clear()` (v0.3 S7).
 */
export class BaselineCaptureAbortedError extends Error {
  readonly code = "BASELINE_CAPTURE_ABORTED" as const;

  constructor(message = "Baseline snapshot capture was aborted.") {
    super(message);
    this.name = "BaselineCaptureAbortedError";
  }
}

/**
 * Accounted-memory estimates used by the metadata budget (F6).
 *
 * A JS `Map`/object graph costs far more than the raw file bytes it references. The store
 * therefore charges deterministic per-item estimates for its own bookkeeping in a separate
 * `maxMetadataBytes` budget, alongside the deduplicated content budget `maxTotalBytes`:
 *  - TRACKED_PATH: one Map slot + key string + value reference for a captured or uncovered
 *    path inside one snapshot (measured overhead was ≈42 B/path at 10k files).
 *  - PATH_INDEX: one `CachedPathMeta` object + key in the shared incremental stat index.
 *  - BLOB_OVERHEAD: one `SharedBaselineBlob` object (content payload bytes are counted in
 *    `retainedBytes` separately).
 * These are accounting estimates, not a runtime heap measurement: V8 baseline/GC slack is
 * reported separately by the scale benchmark (heapUsed / RSS).
 */
const TRACKED_PATH_ESTIMATE_BYTES = 56;
const PATH_INDEX_ESTIMATE_BYTES = 160;
const UNCACHED_META_ESTIMATE_BYTES = 160;
const BLOB_OVERHEAD_ESTIMATE_BYTES = 128;

/**
 * Uncovered diagnostics are stored as one compact number per path (reason code in the
 * high digits, optional size in the low digits) instead of a per-path object. This keeps
 * eviction diagnostics close to the TRACKED_PATH estimate (evicted snapshots used to add
 * ~10,000 `{path,reason,sizeBytes}` objects each, ≈0.93 MiB/snapshot at 10k files).
 */
const UNCOVERED_SIZE_RADIX = 2 ** 40;
const UNCOVERED_REASON_CODES: readonly BaselineSkipReason[] = [
  "budget_exceeded",
  "file_too_large",
  "binary_file",
  "symlink_skipped",
  "protected_path",
  "ignored_directory",
  "read_error",
  "evicted",
];
const UNCOVERED_REASON_INDEX: ReadonlyMap<BaselineSkipReason, number> = new Map(
  UNCOVERED_REASON_CODES.map((reason, index) => [reason, index])
);

function encodeUncovered(
  reason: BaselineSkipReason,
  sizeBytes?: number
): number {
  const index = UNCOVERED_REASON_INDEX.get(reason);
  if (index === undefined) {
    throw new Error(`Unknown baseline skip reason: ${String(reason)}`);
  }
  const sizePart =
    sizeBytes === undefined
      ? 0
      : Math.min(Math.max(0, Math.floor(sizeBytes)), UNCOVERED_SIZE_RADIX - 2) + 1;
  return index * UNCOVERED_SIZE_RADIX + sizePart;
}

function decodeUncovered(code: number): {
  reason: BaselineSkipReason;
  sizeBytes?: number;
} {
  const index = Math.floor(code / UNCOVERED_SIZE_RADIX);
  const sizePart = code - index * UNCOVERED_SIZE_RADIX;
  const reason = UNCOVERED_REASON_CODES[index] ?? "read_error";
  return sizePart === 0
    ? { reason }
    : { reason, sizeBytes: sizePart - 1 };
}

export interface WorkspaceBaselineStoreOptions {
  projectRoot: string;
  fs: NodeFileSystemPort;
  /**
   * Global deduplicated content-budget in bytes across snapshots and warm cache
   * (default: 64 MiB). This covers `retainedBytes` only; store-owned metadata is bounded
   * separately by `maxMetadataBytes`. Actual V8 heap/RSS is reported separately and is not
   * a hard real-time memory fence.
   */
  maxTotalBytes?: number;
  /**
   * Budget for the store's estimated path/snapshot/blob bookkeeping metadata (default: 64 MiB).
   * Exceeding it evicts warm blobs / unpinned snapshots or reports budget_exceeded; it never
   * silently hides uncovered files.
   */
  maxMetadataBytes?: number;
  /** Maximum single file size to capture (default: 2 MiB). */
  maxFileBytes?: number;
  /** Maximum concurrent async file I/O workers per capture (default: 16). */
  ioConcurrency?: number;
  /** Optional ISO timestamp provider. */
  now?: () => string;
  /** Enable per-stage capture timing diagnostics (default: false; zero overhead when off). */
  collectStageTiming?: boolean;
  /** Optional callback invoked with stage timing after each capture completes. */
  onCaptureTiming?: (timing: BaselineCaptureStageTiming) => void;
}

export interface BaselineCaptureStageTiming {
  totalMs: number;
  projectRealpathMs: number;
  walkMs: number;
  walkReaddirCumulativeMs: number;
  walkDirRealpathCumulativeMs: number;
  walkSortMs: number;
  metadataReserveMs: number;
  priorityFilesMs: number;
  prepareTotalMs: number;
  /** Cumulative worker-thread / async-task time across concurrent workers (may exceed prepareTotalMs). */
  workerCumulative: {
    lstatMs: number;
    realpathMs: number;
    readAndHashMs: number;
    committedOrCacheMissReadMs: number;
    budgetExceededOrSkipReadMs: number;
    commitMs: number;
  };
  /** Cumulative time spent in `buildCoverage()` for this snapshot (populated when `.coverage` is accessed). */
  coverageMs: number;
  counters: {
    filesWalked: number;
    dirsWalked: number;
    cacheHits: number;
    negativeCacheHits: number;
    diskReadAttempts: number;
    diskReadsCommitted: number;
    budgetExceededSkippedReads: number;
    deferredFallbackReads: number;
    uncoveredCount: number;
  };
}

export interface CaptureBaselineSnapshotOptions {
  /** Project-relative paths prioritized first for memory budget (e.g. watchedFiles, OpenAPI specs). */
  priorityFiles?: readonly string[];
  /** When true, prevents LRU eviction while this snapshot remains unreleased (default: false). */
  pinned?: boolean;
  /** When true, captures only `priorityFiles` without walking the full workspace (default: false). */
  priorityOnly?: boolean;
  /** Optional abort signal to cancel an in-flight capture cleanly (e.g. during daemon stop). */
  signal?: AbortSignal;
  /** Enable stage-timing instrumentation for this capture (default: inherits store setting). */
  collectTiming?: boolean;
  /** Optional callback receiving stage timing once this capture finishes. */
  onTiming?: (timing: BaselineCaptureStageTiming) => void;
}

export interface WorkspaceBaselineStoreStats {
  maxTotalBytes: number;
  maxMetadataBytes: number;
  /** Deduplicated content bytes across live snapshots and the warm cache. */
  retainedBytes: number;
  /** Exact deduplicated content bytes currently pinned by active `pinned: true` snapshots. */
  pinnedRetainedBytes: number;
  /** Deterministic estimate of store-owned path/snapshot/bookkeeping metadata bytes. */
  metadataEstimatedBytes: number;
  /** `retainedBytes + metadataEstimatedBytes` (accounting view; budget checks also include in-flight reservations). */
  accountedBytes: number;
  blobCount: number;
  referencedBlobCount: number;
  warmUnreferencedBlobCount: number;
  /** Entries in the metadata-budget-accounted uncached file-stamp/digest cache (`budget_exceeded`/`binary_file`). */
  uncachedMetaCount: number;
  activeSnapshotCount: number;
  evictedSnapshotCount: number;
  totalCacheHits: number;
  /** Committed files whose content came from the in-memory cache (no disk read this capture). */
  totalDiskReads: number;
  /** Actual disk read attempts, including misses that later ended as budget_exceeded/binary/too_large/read_error. */
  totalDiskReadAttempts: number;
  totalEvictedSnapshots: number;
  totalEvictedBlobs: number;
}

/**
 * Immutable handle referencing a session-scoped workspace baseline snapshot backed by
 * the shared content-addressed blob pool in `WorkspaceBaselineStore`.
 */
export interface WorkspaceBaselineSnapshotRef {
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly isEvicted: boolean;
  readonly isReleased: boolean;
  readonly size: number;
  readonly coverage: WorkspaceBaselineCoverage;
  getFile(relativePath: string): string | undefined;
  getFileHash(relativePath: string): string | undefined;
  getUncoveredReason(relativePath: string): BaselineSkipReason | undefined;
  getUncoveredPaths(): string[];
  hasFile(relativePath: string): boolean;
  keys(): IterableIterator<string>;
  toReadonlyMap(): ReadonlyMap<string, string>;
  release(): void;
}

interface SharedBaselineBlob {
  readonly sha256: string;
  readonly content: string;
  readonly byteLength: number;
  refCount: number;
  /** Active `pinned: true` snapshot references (prevents eviction while > 0). */
  pinnedRefCount: number;
  lastUsedSeq: number;
  /** Reverse index of normalized relative paths currently mapped to this blob in `pathIndex` for O(1) eviction cleanup. */
  readonly pathKeys: Set<string>;
}

interface FileStampFields {
  readonly realpath: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

interface CachedPathMeta extends FileStampFields {
  readonly sha256: string;
}

interface CachedUncachedMeta extends FileStampFields {
  readonly kind: "text" | "binary";
  readonly sha256?: string;
  readonly byteLength: number;
  lastUsedSeq: number;
}

interface InternalSnapshotRecord {
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly pinned: boolean;
  entries: Map<string, SharedBaselineBlob>;
  /** Compact path -> encoded {reason,sizeBytes}; never materialize one object per path. */
  readonly uncoveredMap: Map<string, number>;
  readonly ignoredDirectories: string[];
  capturedBytes: number;
  reusedFromCacheCount: number;
  readFromDiskCount: number;
  diskReadAttempts: number;
  evicted: boolean;
  released: boolean;
  lastAccessedSeq: number;
  timing?: BaselineCaptureStageTiming;
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function sameFileStamp(
  meta: FileStampFields,
  targetRealpath: string,
  fileStat: Stats
): boolean {
  return (
    meta.realpath === targetRealpath &&
    meta.dev === fileStat.dev &&
    meta.ino === fileStat.ino &&
    meta.size === fileStat.size &&
    meta.mtimeMs === fileStat.mtimeMs &&
    meta.ctimeMs === fileStat.ctimeMs
  );
}

function sameStatPair(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

function isContainedRealpath(
  rootRealpath: string,
  targetRealpath: string
): boolean {
  const rel = path.relative(rootRealpath, targetRealpath);
  return (
    rel !== "" &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith("../") &&
    !path.isAbsolute(rel)
  );
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(
      (async () => {
        while (true) {
          const idx = cursor;
          cursor += 1;
          if (idx >= items.length) {
            break;
          }
          await worker(items[idx]!, idx);
        }
      })()
    );
  }
  await Promise.all(workers);
}

/**
 * Shared, incremental, asynchronous workspace baseline store backed by a content-addressed
 * immutable blob pool with separate content and metadata-accounting budgets, LRU eviction
 * (pinned snapshots are never evicted), symlink/junction containment, and explicit
 * uncovered-file reporting (v0.3 M1.2-4 + follow-up F3/F4/F6/F7/F8).
 */
export class WorkspaceBaselineStore {
  private readonly projectRoot: string;
  private readonly fs: NodeFileSystemPort;
  private readonly maxTotalBytes: number;
  private readonly maxMetadataBytes: number;
  private readonly maxFileBytes: number;
  private readonly ioConcurrency: number;
  private readonly now: () => string;
  private collectStageTiming: boolean;
  private readonly onCaptureTiming?: (timing: BaselineCaptureStageTiming) => void;
  private lastCaptureTiming: BaselineCaptureStageTiming | null = null;

  /** Content-addressed immutable blob pool: sha256 -> SharedBaselineBlob */
  private readonly blobs = new Map<string, SharedBaselineBlob>();
  /** Incremental stat stamp cache: normalized POSIX relative path -> CachedPathMeta */
  private readonly pathIndex = new Map<string, CachedPathMeta>();
  /**
   * Metadata-budget-accounted stamp/digest cache for previously read files that ended as
   * `budget_exceeded` or `binary_file`. Evicted BEFORE warm blobs or snapshots whenever
   * `maxMetadataBytes` is tight, and NEVER consulted before live per-file `lstat + realpath`
   * containment verification passes.
   */
  private readonly uncachedMeta = new Map<string, CachedUncachedMeta>();
  /** Live + evicted (until released) snapshots keyed by snapshotId */
  private readonly snapshots = new Map<string, InternalSnapshotRecord>();

  private retainedBytes = 0;
  /** Exact O(1) sum of `blob.byteLength` for all blobs with `pinnedRefCount > 0`. */
  private pinnedRetainedBytes = 0;
  /** Monotonic sequence incremented whenever `pinnedRetainedBytes` decreases or a snapshot releases/evicts/rolls back. */
  private pinnedReleaseSeq = 0;
  /** Exact O(1) count of blobs with `refCount <= 0` to avoid scanning `blobs` when none are warm. */
  private warmUnreferencedBlobCount = 0;
  /** Exact O(1) count of non-pinned, non-evicted, non-released snapshots. */
  private evictableSnapshotCount = 0;
  /** Deterministic estimate of store-owned path/snapshot metadata (see constants above). */
  private estimatedMetadataBytes = 0;
  /** Transient metadata reservation held by in-flight captures (included in every budget check). */
  private reservedMetadataBytes = 0;
  /** Monotonic store epoch incremented by `clear()` to fence late in-flight captures (S7). */
  private storeGeneration = 0;
  private accessSeq = 0;
  private totalCacheHits = 0;
  private totalDiskReads = 0;
  private totalDiskReadAttempts = 0;
  private totalEvictedSnapshots = 0;
  private totalEvictedBlobs = 0;

  constructor(options: WorkspaceBaselineStoreOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.fs = options.fs;
    this.maxTotalBytes =
      options.maxTotalBytes !== undefined &&
      Number.isFinite(options.maxTotalBytes) &&
      options.maxTotalBytes > 0
        ? Math.floor(options.maxTotalBytes)
        : DEFAULT_BASELINE_MEMORY_BUDGET_BYTES;
    this.maxMetadataBytes =
      options.maxMetadataBytes !== undefined &&
      Number.isFinite(options.maxMetadataBytes) &&
      options.maxMetadataBytes > 0
        ? Math.floor(options.maxMetadataBytes)
        : DEFAULT_BASELINE_METADATA_BUDGET_BYTES;
    this.maxFileBytes =
      options.maxFileBytes !== undefined &&
      Number.isFinite(options.maxFileBytes) &&
      options.maxFileBytes > 0
        ? Math.floor(options.maxFileBytes)
        : MAX_BASELINE_FILE_BYTES;
    this.ioConcurrency =
      options.ioConcurrency !== undefined &&
      Number.isInteger(options.ioConcurrency) &&
      options.ioConcurrency > 0
        ? options.ioConcurrency
        : DEFAULT_BASELINE_IO_CONCURRENCY;
    this.now = options.now ?? (() => new Date().toISOString());
    this.collectStageTiming = options.collectStageTiming === true;
    if (options.onCaptureTiming) {
      this.onCaptureTiming = options.onCaptureTiming;
    }
  }

  /** Toggles optional stage-timing diagnostics (zero overhead when false). */
  setCollectStageTiming(enabled: boolean): void {
    this.collectStageTiming = enabled;
  }

  /** Returns the stage timing breakdown of the most recent completed capture, if timing was enabled. */
  getLastCaptureTiming(): BaselineCaptureStageTiming | null {
    return this.lastCaptureTiming;
  }

  /**
   * Asynchronously captures an immutable workspace baseline snapshot, reusing unchanged
   * files from the shared content-addressed cache and strictly enforcing `maxTotalBytes`,
   * symlink/junction rejection, protected-path filtering, and uncovered-file transparency.
   *
   * I/O (stat / realpath / readFile / hash) is prepared concurrently, but every mutation of
   * the shared blob pool, path index, coverage counters and budget is committed in a single
   * deterministic order (priorityFiles first, then sorted discovered paths). Without that
   * ordering the exact set of `budget_exceeded` paths depended on I/O completion order (F7).
   */
  async captureSnapshot(
    options: CaptureBaselineSnapshotOptions = {}
  ): Promise<WorkspaceBaselineSnapshotRef> {
    type DeferredBudgetExceededCapture = {
      kind: "deferred_budget_exceeded";
      relativePath: string;
      sha256: string;
      byteLength: number;
      realpath: string;
      dev: number;
      ino: number;
      size: number;
      mtimeMs: number;
      ctimeMs: number;
      observedPinnedReleaseSeq: number;
    };

    type PreparedFileCapture =
      | { kind: "skip" }
      | {
          kind: "uncovered";
          relativePath: string;
          reason: BaselineSkipReason;
          sizeBytes?: number;
          fromNegativeCache?: boolean;
          uncachedCandidate?: Omit<CachedUncachedMeta, "lastUsedSeq">;
        }
      | DeferredBudgetExceededCapture
      | {
          kind: "ready";
          relativePath: string;
          content: string;
          hash: string;
          byteLength: number;
          realpath: string;
          dev: number;
          ino: number;
          size: number;
          mtimeMs: number;
          ctimeMs: number;
          fromCache: boolean;
          stableStatForUncachedMeta?: boolean;
          readAndHashDurationMs?: number;
        };

    const trackTiming =
      this.collectStageTiming ||
      this.onCaptureTiming !== undefined ||
      options.collectTiming === true ||
      options.onTiming !== undefined;
    const captureStartedAt = trackTiming ? performance.now() : 0;
    let projectRealpathMs = 0;
    let walkMs = 0;
    let walkReaddirCumulativeMs = 0;
    let walkDirRealpathCumulativeMs = 0;
    let walkSortMs = 0;
    let metadataReserveMs = 0;
    let priorityFilesMs = 0;
    let prepareTotalMs = 0;
    let lstatCumulativeMs = 0;
    let realpathCumulativeMs = 0;
    let readAndHashCumulativeMs = 0;
    let committedOrCacheMissReadMs = 0;
    let budgetExceededOrSkipReadMs = 0;
    let commitCumulativeMs = 0;
    let dirsWalked = 0;
    let negativeCacheHits = 0;
    let budgetExceededSkippedReads = 0;
    let deferredFallbackReads = 0;

    const snapshotId = `snap_${randomBytes(6).toString("hex")}`;
    const createdAt = this.now();
    const pinned = options.pinned === true;
    const priorityOnly = options.priorityOnly === true;
    const signal = options.signal;
    const captureGeneration = this.storeGeneration;

    const assertActiveCapture = (): void => {
      if (signal?.aborted) {
        throw new BaselineCaptureAbortedError(
          "Baseline snapshot capture aborted by caller signal."
        );
      }
      if (this.storeGeneration !== captureGeneration) {
        throw new BaselineCaptureAbortedError(
          "Baseline snapshot capture invalidated by store clear()."
        );
      }
    };

    assertActiveCapture();

    const projectRealpathStart = trackTiming ? performance.now() : 0;
    const projectRealpath = await realpath(this.projectRoot);
    if (trackTiming) {
      projectRealpathMs = performance.now() - projectRealpathStart;
    }
    assertActiveCapture();

    const capturedEntries = new Map<string, SharedBaselineBlob>();
    const uncoveredMap = new Map<string, number>();
    const ignoredDirs = new Set<string>();
    const seenPaths = new Set<string>();

    let capturedBytes = 0;
    let reusedFromCacheCount = 0;
    let readFromDiskCount = 0;
    let diskReadAttempts = 0;
    /** Candidate paths still holding a one-path metadata reservation for this capture. */
    let reservedPathsRemaining = 0;

    /**
     * Charges the per-path snapshot metadata exactly once. If this path still holds one unit
     * of the capture's up-front reservation, that reservation is converted into the real
     * charge (net-zero accounted change) instead of being double-counted.
     */
    const chargeTrackedPathMetadata = (): void => {
      this.estimatedMetadataBytes += TRACKED_PATH_ESTIMATE_BYTES;
      if (reservedPathsRemaining > 0) {
        reservedPathsRemaining -= 1;
        this.reservedMetadataBytes = Math.max(
          0,
          this.reservedMetadataBytes - TRACKED_PATH_ESTIMATE_BYTES
        );
      }
    };

    const recordUncovered = (
      relPath: string,
      reason: BaselineSkipReason,
      sizeBytes?: number
    ): void => {
      if (!uncoveredMap.has(relPath)) {
        uncoveredMap.set(relPath, encodeUncovered(reason, sizeBytes));
        chargeTrackedPathMetadata();
      }
    };

    const uncoveredResult = (
      relativePath: string,
      reason: BaselineSkipReason,
      sizeBytes?: number
    ): PreparedFileCapture => ({
      kind: "uncovered",
      relativePath,
      reason,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    });

    /**
     * Async preparation phase: ONLY performs I/O and validation, never claims budget or
     * mutates capturedEntries / uncachedMeta / pathIndex. Every candidate path has already
     * passed `this.fs.normalizeProjectPath(...)` once in step 2 of this capture.
     */
    const prepareSingleFile = async (
      normalized: string,
      bypassNegativeCache = false,
      allowAlreadySeen = false
    ): Promise<PreparedFileCapture> => {
      assertActiveCapture();

      if (!allowAlreadySeen) {
        if (seenPaths.has(normalized)) {
          return { kind: "skip" };
        }
        seenPaths.add(normalized);
      }

      if (isProtectedInternalPath(normalized)) {
        return uncoveredResult(normalized, "protected_path");
      }

      const absPath = path.resolve(this.projectRoot, normalized);
      let lstatInfo: Stats;
      const lstatStart = trackTiming ? performance.now() : 0;
      try {
        lstatInfo = await lstat(absPath);
      } catch (error) {
        if (trackTiming) {
          lstatCumulativeMs += performance.now() - lstatStart;
        }
        if (isMissingPathError(error)) {
          return { kind: "skip" };
        }
        return uncoveredResult(normalized, "read_error");
      }
      if (trackTiming) {
        lstatCumulativeMs += performance.now() - lstatStart;
      }

      if (lstatInfo.isSymbolicLink()) {
        return uncoveredResult(normalized, "symlink_skipped");
      }
      if (!lstatInfo.isFile()) {
        return { kind: "skip" };
      }

      let targetRealpath: string;
      const realpathStart = trackTiming ? performance.now() : 0;
      try {
        targetRealpath = await realpath(absPath);
      } catch (error) {
        if (trackTiming) {
          realpathCumulativeMs += performance.now() - realpathStart;
        }
        if (isMissingPathError(error)) {
          return { kind: "skip" };
        }
        return uncoveredResult(normalized, "read_error");
      }
      if (trackTiming) {
        realpathCumulativeMs += performance.now() - realpathStart;
      }

      if (!isContainedRealpath(projectRealpath, targetRealpath)) {
        return uncoveredResult(normalized, "symlink_skipped");
      }

      if (lstatInfo.size > this.maxFileBytes) {
        return uncoveredResult(normalized, "file_too_large", lstatInfo.size);
      }

      // Fast incremental cache hit: verify realpath + dev/ino/size/mtimeMs/ctimeMs
      const cachedMeta = this.pathIndex.get(normalized);
      if (cachedMeta && sameFileStamp(cachedMeta, targetRealpath, lstatInfo)) {
        const existingBlob = this.blobs.get(cachedMeta.sha256);
        if (existingBlob) {
          return {
            kind: "ready",
            relativePath: normalized,
            content: existingBlob.content,
            hash: existingBlob.sha256,
            byteLength: existingBlob.byteLength,
            realpath: targetRealpath,
            dev: lstatInfo.dev,
            ino: lstatInfo.ino,
            size: lstatInfo.size,
            mtimeMs: lstatInfo.mtimeMs,
            ctimeMs: lstatInfo.ctimeMs,
            fromCache: true,
          };
        }
      }

      // Fast uncached stamp hit (ONLY after live lstat + realpath + containment + size checks passed):
      // avoids re-reading unchanged binary files or unchanged text files that cannot fit
      // alongside active pinned blobs (and promotes to a cache hit if a matching blob exists).
      if (!bypassNegativeCache) {
        const uncached = this.uncachedMeta.get(normalized);
        if (uncached && sameFileStamp(uncached, targetRealpath, lstatInfo)) {
          if (uncached.kind === "binary") {
            return {
              kind: "uncovered",
              relativePath: normalized,
              reason: "binary_file",
              sizeBytes: uncached.byteLength,
              fromNegativeCache: true,
            };
          }
          if (uncached.kind === "text" && uncached.sha256 !== undefined) {
            const existingBlob = this.blobs.get(uncached.sha256);
            if (existingBlob) {
              return {
                kind: "ready",
                relativePath: normalized,
                content: existingBlob.content,
                hash: existingBlob.sha256,
                byteLength: existingBlob.byteLength,
                realpath: targetRealpath,
                dev: lstatInfo.dev,
                ino: lstatInfo.ino,
                size: lstatInfo.size,
                mtimeMs: lstatInfo.mtimeMs,
                ctimeMs: lstatInfo.ctimeMs,
                fromCache: true,
              };
            }
            if (this.pinnedRetainedBytes + uncached.byteLength > this.maxTotalBytes) {
              return {
                kind: "deferred_budget_exceeded",
                relativePath: normalized,
                sha256: uncached.sha256,
                byteLength: uncached.byteLength,
                realpath: targetRealpath,
                dev: lstatInfo.dev,
                ino: lstatInfo.ino,
                size: lstatInfo.size,
                mtimeMs: lstatInfo.mtimeMs,
                ctimeMs: lstatInfo.ctimeMs,
                observedPinnedReleaseSeq: this.pinnedReleaseSeq,
              };
            }
          }
        }
      }

      // Cache miss: async read from verified realpath and re-stat after read
      diskReadAttempts += 1;
      this.totalDiskReadAttempts += 1;
      const readStart = trackTiming ? performance.now() : 0;
      let buf: Buffer;
      let afterStat: Stats;
      try {
        buf = await readFile(targetRealpath);
        afterStat = await stat(targetRealpath);
      } catch (error) {
        if (trackTiming) {
          const dt = performance.now() - readStart;
          readAndHashCumulativeMs += dt;
          budgetExceededOrSkipReadMs += dt;
        }
        if (isMissingPathError(error)) {
          return { kind: "skip" };
        }
        return uncoveredResult(normalized, "read_error");
      }

      if (buf.byteLength > this.maxFileBytes) {
        if (trackTiming) {
          const dt = performance.now() - readStart;
          readAndHashCumulativeMs += dt;
          budgetExceededOrSkipReadMs += dt;
        }
        return uncoveredResult(normalized, "file_too_large", buf.byteLength);
      }

      const stableStat = sameStatPair(lstatInfo, afterStat);

      if (buf.includes(0)) {
        if (trackTiming) {
          const dt = performance.now() - readStart;
          readAndHashCumulativeMs += dt;
          budgetExceededOrSkipReadMs += dt;
        }
        return {
          kind: "uncovered",
          relativePath: normalized,
          reason: "binary_file",
          sizeBytes: buf.byteLength,
          ...(stableStat
            ? {
                uncachedCandidate: {
                  realpath: targetRealpath,
                  dev: afterStat.dev,
                  ino: afterStat.ino,
                  size: afterStat.size,
                  mtimeMs: afterStat.mtimeMs,
                  ctimeMs: afterStat.ctimeMs,
                  kind: "binary" as const,
                  byteLength: buf.byteLength,
                },
              }
            : {}),
        };
      }

      const content = buf.toString("utf8");
      const hash = sha256(content);
      const readAndHashDurationMs = trackTiming
        ? performance.now() - readStart
        : undefined;
      if (trackTiming && readAndHashDurationMs !== undefined) {
        readAndHashCumulativeMs += readAndHashDurationMs;
      }
      return {
        kind: "ready",
        relativePath: normalized,
        content,
        hash,
        byteLength: buf.byteLength,
        realpath: targetRealpath,
        dev: afterStat.dev,
        ino: afterStat.ino,
        size: afterStat.size,
        mtimeMs: afterStat.mtimeMs,
        ctimeMs: afterStat.ctimeMs,
        fromCache: false,
        stableStatForUncachedMeta: stableStat,
        ...(readAndHashDurationMs !== undefined ? { readAndHashDurationMs } : {}),
      };
    };

    /**
     * Synchronously re-verifies a `deferred_budget_exceeded` result right before committing
     * in deterministic index order:
     *  - If a matching content-addressed blob now exists (dedup), promote to a cache hit;
     *  - Else if `pinnedReleaseSeq` is unchanged and `pinnedRetainedBytes + byteLength` still
     *    exceeds `maxTotalBytes`, commit `budget_exceeded` with 0 disk reads;
     *  - Otherwise (concurrent release/rollback freed pinned budget), return `null` so the
     *    caller falls back to a real disk read with `bypassNegativeCache = true`.
     */
    const tryResolveDeferredSync = (
      prepared: DeferredBudgetExceededCapture
    ): PreparedFileCapture | null => {
      const existingBlob = this.blobs.get(prepared.sha256);
      if (existingBlob) {
        return {
          kind: "ready",
          relativePath: prepared.relativePath,
          content: existingBlob.content,
          hash: existingBlob.sha256,
          byteLength: existingBlob.byteLength,
          realpath: prepared.realpath,
          dev: prepared.dev,
          ino: prepared.ino,
          size: prepared.size,
          mtimeMs: prepared.mtimeMs,
          ctimeMs: prepared.ctimeMs,
          fromCache: true,
        };
      }
      if (
        this.pinnedReleaseSeq === prepared.observedPinnedReleaseSeq &&
        this.pinnedRetainedBytes + prepared.byteLength > this.maxTotalBytes
      ) {
        return {
          kind: "uncovered",
          relativePath: prepared.relativePath,
          reason: "budget_exceeded",
          sizeBytes: prepared.byteLength,
          fromNegativeCache: true,
        };
      }
      return null;
    };

    /**
     * Synchronous commit phase (no awaits inside -> atomic with respect to concurrent
     * captures). Budget is claimed strictly in the caller's deterministic order.
     */
    const commitPrepared = (prepared: PreparedFileCapture): void => {
      const commitStart = trackTiming ? performance.now() : 0;
      try {
        assertActiveCapture();
        if (prepared.kind === "uncovered") {
          if (prepared.fromNegativeCache) {
            if (trackTiming) {
              negativeCacheHits += 1;
              if (prepared.reason === "budget_exceeded") {
                budgetExceededSkippedReads += 1;
              }
            }
            const cached = this.uncachedMeta.get(prepared.relativePath);
            if (cached) {
              cached.lastUsedSeq = ++this.accessSeq;
            }
          } else if (prepared.uncachedCandidate) {
            this.setUncachedMeta(
              prepared.relativePath,
              prepared.uncachedCandidate
            );
          } else {
            this.deleteUncachedMeta(prepared.relativePath);
          }
          recordUncovered(
            prepared.relativePath,
            prepared.reason,
            prepared.sizeBytes
          );
          return;
        }
        if (prepared.kind !== "ready") {
          return;
        }

        const normalized = prepared.relativePath;
        const { hash, byteLength } = prepared;
        let prevMeta = this.pathIndex.get(normalized);
        const pathIndexExtra = prevMeta ? 0 : PATH_INDEX_ESTIMATE_BYTES;
        let blob = this.blobs.get(hash);
        if (blob) {
          if (pathIndexExtra > 0 && !this.ensureBudgetFor(0, pathIndexExtra)) {
            if (trackTiming && prepared.readAndHashDurationMs !== undefined) {
              budgetExceededOrSkipReadMs += prepared.readAndHashDurationMs;
            }
            if (!prepared.fromCache && prepared.stableStatForUncachedMeta) {
              this.setUncachedMeta(normalized, {
                realpath: prepared.realpath,
                dev: prepared.dev,
                ino: prepared.ino,
                size: prepared.size,
                mtimeMs: prepared.mtimeMs,
                ctimeMs: prepared.ctimeMs,
                kind: "text",
                sha256: hash,
                byteLength,
              });
            }
            recordUncovered(normalized, "budget_exceeded", byteLength);
            return;
          }
          this.incrementBlobRef(blob, pinned);
          blob.lastUsedSeq = ++this.accessSeq;
          prevMeta = this.pathIndex.get(normalized);
        } else {
          // Content must fit `maxTotalBytes`; blob-object + possibly-new pathIndex metadata must
          // fit `maxMetadataBytes` (the snapshot's own per-path metadata is already reserved).
          if (
            !this.ensureBudgetFor(
              byteLength,
              BLOB_OVERHEAD_ESTIMATE_BYTES + pathIndexExtra
            )
          ) {
            if (trackTiming && prepared.readAndHashDurationMs !== undefined) {
              budgetExceededOrSkipReadMs += prepared.readAndHashDurationMs;
            }
            if (!prepared.fromCache && prepared.stableStatForUncachedMeta) {
              this.setUncachedMeta(normalized, {
                realpath: prepared.realpath,
                dev: prepared.dev,
                ino: prepared.ino,
                size: prepared.size,
                mtimeMs: prepared.mtimeMs,
                ctimeMs: prepared.ctimeMs,
                kind: "text",
                sha256: hash,
                byteLength,
              });
            }
            recordUncovered(normalized, "budget_exceeded", byteLength);
            return;
          }
          blob = {
            sha256: hash,
            content: prepared.content,
            byteLength,
            refCount: 1,
            pinnedRefCount: pinned ? 1 : 0,
            lastUsedSeq: ++this.accessSeq,
            pathKeys: new Set<string>(),
          };
          this.blobs.set(hash, blob);
          this.retainedBytes += byteLength;
          if (pinned) {
            this.pinnedRetainedBytes += byteLength;
          }
          this.estimatedMetadataBytes += BLOB_OVERHEAD_ESTIMATE_BYTES;
          // Eviction inside ensureBudgetFor() may have dropped this path's stat meta/blob. Re-read
          // the authoritative state before charging/updating the path index.
          prevMeta = this.pathIndex.get(normalized);
        }

        // Captured cleanly: drop any stale negative-cache entry for this path.
        this.deleteUncachedMeta(normalized);

        // Warm cache hits usually re-observe the exact same CachedPathMeta that is already in
        // pathIndex. Avoid allocating a replacement object and rewriting the map in that case.
        const metaUnchanged =
          prevMeta !== undefined &&
          prevMeta.sha256 === hash &&
          prevMeta.realpath === prepared.realpath &&
          prevMeta.dev === prepared.dev &&
          prevMeta.ino === prepared.ino &&
          prevMeta.size === prepared.size &&
          prevMeta.mtimeMs === prepared.mtimeMs &&
          prevMeta.ctimeMs === prepared.ctimeMs;
        if (!metaUnchanged) {
          if (prevMeta && prevMeta.sha256 !== hash) {
            this.blobs.get(prevMeta.sha256)?.pathKeys.delete(normalized);
          }
          blob.pathKeys.add(normalized);
          if (!prevMeta) {
            this.estimatedMetadataBytes += PATH_INDEX_ESTIMATE_BYTES;
          }
          this.pathIndex.set(normalized, {
            realpath: prepared.realpath,
            dev: prepared.dev,
            ino: prepared.ino,
            size: prepared.size,
            mtimeMs: prepared.mtimeMs,
            ctimeMs: prepared.ctimeMs,
            sha256: hash,
          });
        }

        capturedEntries.set(normalized, blob);
        chargeTrackedPathMetadata();
        capturedBytes += byteLength;
        if (prepared.fromCache) {
          reusedFromCacheCount += 1;
          this.totalCacheHits += 1;
        } else {
          if (trackTiming && prepared.readAndHashDurationMs !== undefined) {
            committedOrCacheMissReadMs += prepared.readAndHashDurationMs;
          }
          readFromDiskCount += 1;
          this.totalDiskReads += 1;
        }
      } finally {
        if (trackTiming) {
          commitCumulativeMs += performance.now() - commitStart;
        }
      }
    };

    const discoveredFiles: string[] = [];
    try {
      const priorityList = options.priorityFiles ?? [];
      const pendingWalkUncovered = new Map<string, BaselineSkipReason>();
      const queueWalkUncovered = (
        relPath: string,
        reason: BaselineSkipReason
      ): void => {
        if (!pendingWalkUncovered.has(relPath)) {
          pendingWalkUncovered.set(relPath, reason);
        }
      };

      // 1. Walk first. Discovery only performs readdir/realpath and buffers directory-level
      //    uncovered diagnostics locally; it never claims budget or mutates store accounting.
      //    Knowing every candidate path before the first allocation lets us verify and reserve
      //    the minimum per-path metadata budget atomically before committing anything (S6).
      if (!priorityOnly) {
        const walkStart = trackTiming ? performance.now() : 0;
        let currentLevel: Array<{ absDir: string; relPrefix: string }> = [
          { absDir: this.projectRoot, relPrefix: "" },
        ];
        while (currentLevel.length > 0) {
          assertActiveCapture();
          const candidateSubdirs: Array<{
            childAbsDir: string;
            relPath: string;
          }> = [];
          await runWithConcurrency(
            currentLevel,
            this.ioConcurrency,
            async ({ absDir, relPrefix }) => {
              assertActiveCapture();
              dirsWalked += 1;
              let entries;
              const readdirStart = trackTiming ? performance.now() : 0;
              try {
                entries = await readdir(absDir, { withFileTypes: true });
              } catch {
                if (trackTiming) {
                  walkReaddirCumulativeMs += performance.now() - readdirStart;
                }
                if (relPrefix.length > 0) {
                  queueWalkUncovered(relPrefix, "read_error");
                }
                return;
              }
              if (trackTiming) {
                walkReaddirCumulativeMs += performance.now() - readdirStart;
              }

              entries.sort((a, b) => a.name.localeCompare(b.name));

              for (const entry of entries) {
                const relPath =
                  relPrefix.length > 0
                    ? `${relPrefix}/${entry.name}`
                    : entry.name;

                if (entry.isSymbolicLink()) {
                  queueWalkUncovered(relPath, "symlink_skipped");
                  continue;
                }

                if (entry.isDirectory()) {
                  if (IGNORED_SCAN_DIRS.has(entry.name)) {
                    ignoredDirs.add(entry.name);
                    continue;
                  }
                  candidateSubdirs.push({
                    childAbsDir: path.join(absDir, entry.name),
                    relPath,
                  });
                } else if (entry.isFile()) {
                  discoveredFiles.push(relPath);
                }
              }
            }
          );

          // Verify realpath containment for all subdirectories discovered at this BFS level
          // concurrently (instead of serially inside a single parent's readdir loop). Every
          // directory still runs live realpath + isContainedRealpath against projectRealpath.
          candidateSubdirs.sort((a, b) => a.relPath.localeCompare(b.relPath));
          const nextLevel: Array<{ absDir: string; relPrefix: string }> = [];
          await runWithConcurrency(
            candidateSubdirs,
            this.ioConcurrency,
            async ({ childAbsDir, relPath }) => {
              assertActiveCapture();
              let dirRealpath: string;
              const dirRpStart = trackTiming ? performance.now() : 0;
              try {
                dirRealpath = await realpath(childAbsDir);
              } catch {
                if (trackTiming) {
                  walkDirRealpathCumulativeMs += performance.now() - dirRpStart;
                }
                queueWalkUncovered(relPath, "read_error");
                return;
              }
              if (trackTiming) {
                walkDirRealpathCumulativeMs += performance.now() - dirRpStart;
              }
              if (!isContainedRealpath(projectRealpath, dirRealpath)) {
                queueWalkUncovered(relPath, "symlink_skipped");
                return;
              }
              nextLevel.push({
                absDir: childAbsDir,
                relPrefix: relPath,
              });
            }
          );
          nextLevel.sort((a, b) => a.relPrefix.localeCompare(b.relPrefix));
          currentLevel = nextLevel;
        }
        const sortStart = trackTiming ? performance.now() : 0;
        discoveredFiles.sort();
        if (trackTiming) {
          walkSortMs = performance.now() - sortStart;
          walkMs = performance.now() - walkStart;
        }
      }

      assertActiveCapture();

      // 2. Acquire & reserve minimum per-path snapshot metadata for every candidate path
      //    (priorityFiles + discoveredFiles + directory-level uncovered paths) BEFORE any
      //    content or uncovered diagnostic is committed (v0.3 S6).
      //    Every path passes `this.fs.normalizeProjectPath(...)` once here and the verified
      //    normalized strings are reused in steps 3–4 (avoiding duplicate lexical resolution).
      const reserveStart = trackTiming ? performance.now() : 0;
      const candidatePaths = new Set<string>();
      const normalizedPriority: string[] = [];
      for (const raw of priorityList) {
        try {
          const normalized = this.fs.normalizeProjectPath(raw);
          candidatePaths.add(normalized);
          normalizedPriority.push(normalized);
        } catch {
          // Invalid/escaping priority paths are skipped (no metadata charged).
        }
      }
      const normalizedDiscovered: Array<string | null> = new Array(
        discoveredFiles.length
      );
      const NORMALIZE_YIELD_CHUNK = 512;
      for (let i = 0; i < discoveredFiles.length; i += 1) {
        if (i > 0 && i % NORMALIZE_YIELD_CHUNK === 0) {
          // Yield periodically during large-workspace lexical normalization (before any
          // budget check or store mutation) so 10k-file captures never stall the event loop.
          await new Promise<void>((resolve) => setImmediate(resolve));
          assertActiveCapture();
        }
        const discovered = discoveredFiles[i]!;
        try {
          const normalized = this.fs.normalizeProjectPath(discovered);
          candidatePaths.add(normalized);
          normalizedDiscovered[i] = normalized;
        } catch {
          candidatePaths.add(discovered);
          normalizedDiscovered[i] = null;
        }
      }
      for (const walkPath of pendingWalkUncovered.keys()) {
        candidatePaths.add(walkPath);
      }

      const requiredMinMetadataBytes =
        candidatePaths.size * TRACKED_PATH_ESTIMATE_BYTES;
      if (
        requiredMinMetadataBytes > 0 &&
        !this.ensureBudgetFor(0, requiredMinMetadataBytes)
      ) {
        const availableMetadataBytes = Math.max(
          0,
          this.maxMetadataBytes -
            (this.estimatedMetadataBytes + this.reservedMetadataBytes)
        );
        throw new BaselineMetadataBudgetError({
          requiredMetadataBytes: requiredMinMetadataBytes,
          availableMetadataBytes,
          maxMetadataBytes: this.maxMetadataBytes,
          candidatePathCount: candidatePaths.size,
        });
      }

      reservedPathsRemaining += candidatePaths.size;
      this.reservedMetadataBytes += requiredMinMetadataBytes;

      // Commit buffered directory-level uncovered diagnostics (converting their reserved slots 1:1).
      for (const [walkPath, reason] of Array.from(
        pendingWalkUncovered.entries()
      ).sort(([a], [b]) => a.localeCompare(b))) {
        recordUncovered(walkPath, reason);
      }
      if (trackTiming) {
        metadataReserveMs = performance.now() - reserveStart;
      }

      // 3. Capture priorityFiles FIRST so watchedFiles & contracts get first claim on budget.
      //    Priority files are processed in the given order; each one commits before the next prepares.
      const priorityStart = trackTiming ? performance.now() : 0;
      for (const normalized of normalizedPriority) {
        let prepared = await prepareSingleFile(normalized, false, false);
        if (prepared.kind === "deferred_budget_exceeded") {
          const resolved = tryResolveDeferredSync(prepared);
          if (resolved !== null) {
            prepared = resolved;
          } else {
            if (trackTiming) {
              deferredFallbackReads += 1;
            }
            prepared = await prepareSingleFile(normalized, true, true);
          }
        }
        commitPrepared(prepared);
      }
      if (trackTiming) {
        priorityFilesMs = performance.now() - priorityStart;
      }

      // 4. Concurrent I/O for discovered files with a deterministic ordered commit. Out-of-order
      //    preparations wait in a bounded ready buffer (max(2×ioConcurrency, 32) entries, with
      //    backpressure from capacityWaiters); whichever worker completes a result drains every
      //    consecutive index from `nextCommitIndex` in index order. If a `deferred_budget_exceeded`
      //    entry sees a concurrent pinned release, the drain loop falls back to a real disk read
      //    for that exact index before advancing `nextCommitIndex`.
      const prepareStart = trackTiming ? performance.now() : 0;
      let nextCommitIndex = 0;
      let draining = false;
      const maxBufferedResults = Math.max(this.ioConcurrency * 2, 32);
      const preparedByIndex = new Map<number, PreparedFileCapture>();
      const capacityWaiters: Array<() => void> = [];
      const wakeCapacityWaiters = (): void => {
        while (
          capacityWaiters.length > 0 &&
          preparedByIndex.size < maxBufferedResults
        ) {
          capacityWaiters.shift()!();
        }
      };
      const drainCommitted = async (): Promise<void> => {
        if (draining) {
          return;
        }
        draining = true;
        try {
          while (preparedByIndex.has(nextCommitIndex)) {
            assertActiveCapture();
            const idx = nextCommitIndex;
            const prepared = preparedByIndex.get(idx)!;
            if (prepared.kind === "deferred_budget_exceeded") {
              const resolved = tryResolveDeferredSync(prepared);
              if (resolved !== null) {
                preparedByIndex.delete(idx);
                commitPrepared(resolved);
                nextCommitIndex += 1;
              } else {
                if (trackTiming) {
                  deferredFallbackReads += 1;
                }
                const reread = await prepareSingleFile(
                  prepared.relativePath,
                  true,
                  true
                );
                assertActiveCapture();
                preparedByIndex.delete(idx);
                commitPrepared(reread);
                nextCommitIndex += 1;
              }
            } else {
              preparedByIndex.delete(idx);
              commitPrepared(prepared);
              nextCommitIndex += 1;
            }
            wakeCapacityWaiters();
          }
        } finally {
          draining = false;
        }
      };

      let abortedDuringWorkers = false;
      const wakeAllWaiters = (): void => {
        while (capacityWaiters.length > 0) {
          capacityWaiters.shift()!();
        }
      };
      try {
        await runWithConcurrency(
          normalizedDiscovered,
          this.ioConcurrency,
          async (normalized, index) => {
            // Bounded ready buffer: never let completed-but-not-yet-committable results grow
            // without limit. The next expected index is always allowed to proceed (it may be
            // the key that unblocks the whole prefix and cannot deadlock behind later indexes).
            while (
              !abortedDuringWorkers &&
              index !== nextCommitIndex &&
              preparedByIndex.size >= maxBufferedResults
            ) {
              assertActiveCapture();
              await new Promise<void>((resolve) => {
                capacityWaiters.push(resolve);
              });
            }
            assertActiveCapture();
            const prepared: PreparedFileCapture =
              normalized === null
                ? { kind: "skip" }
                : await prepareSingleFile(normalized, false, false);
            assertActiveCapture();
            preparedByIndex.set(index, prepared);
            await drainCommitted();
          }
        );
      } catch (workerError) {
        abortedDuringWorkers = true;
        wakeAllWaiters();
        throw workerError;
      }
      assertActiveCapture();
      // Every prepared result was stored exactly once; drainCommitted() commits all of them in
      // index order. This guard catches an unexpected gap instead of silently dropping files.
      if (nextCommitIndex !== discoveredFiles.length) {
        throw new Error(
          `Baseline capture commit gap: committed ${nextCommitIndex}/${discoveredFiles.length}`
        );
      }
      if (trackTiming) {
        prepareTotalMs = performance.now() - prepareStart;
      }
    } catch (error) {
      // Atomic rollback of reserved blob refCounts if capture throws mid-flight.
      // Only mutate store accounting if we are still in the same clear() generation.
      if (this.storeGeneration === captureGeneration) {
        const hadEntries = capturedEntries.size > 0;
        for (const blob of capturedEntries.values()) {
          this.decrementBlobRef(blob, pinned);
        }
        if (hadEntries) {
          this.pinnedReleaseSeq += 1;
        }
        capturedEntries.clear();
        uncoveredMap.clear();
        this.recomputeEstimatedMetadataBytes();
      } else {
        capturedEntries.clear();
        uncoveredMap.clear();
      }
      throw error;
    } finally {
      if (reservedPathsRemaining > 0) {
        if (this.storeGeneration === captureGeneration) {
          this.reservedMetadataBytes = Math.max(
            0,
            this.reservedMetadataBytes -
              reservedPathsRemaining * TRACKED_PATH_ESTIMATE_BYTES
          );
        }
        reservedPathsRemaining = 0;
      }
    }

    assertActiveCapture();

    const timing: BaselineCaptureStageTiming | undefined = trackTiming
      ? {
          totalMs: performance.now() - captureStartedAt,
          projectRealpathMs,
          walkMs,
          walkReaddirCumulativeMs,
          walkDirRealpathCumulativeMs,
          walkSortMs,
          metadataReserveMs,
          priorityFilesMs,
          prepareTotalMs,
          workerCumulative: {
            lstatMs: lstatCumulativeMs,
            realpathMs: realpathCumulativeMs,
            readAndHashMs: readAndHashCumulativeMs,
            committedOrCacheMissReadMs,
            budgetExceededOrSkipReadMs,
            commitMs: commitCumulativeMs,
          },
          coverageMs: 0,
          counters: {
            filesWalked: discoveredFiles.length,
            dirsWalked,
            cacheHits: reusedFromCacheCount,
            negativeCacheHits,
            diskReadAttempts,
            diskReadsCommitted: readFromDiskCount,
            budgetExceededSkippedReads,
            deferredFallbackReads,
            uncoveredCount: uncoveredMap.size,
          },
        }
      : undefined;

    const record: InternalSnapshotRecord = {
      snapshotId,
      createdAt,
      pinned,
      entries: capturedEntries,
      uncoveredMap,
      ignoredDirectories: Array.from(ignoredDirs).sort(),
      capturedBytes,
      reusedFromCacheCount,
      readFromDiskCount,
      diskReadAttempts,
      evicted: false,
      released: false,
      lastAccessedSeq: ++this.accessSeq,
      ...(timing ? { timing } : {}),
    };

    this.snapshots.set(snapshotId, record);
    if (!record.pinned) {
      this.evictableSnapshotCount += 1;
    }
    if (timing) {
      this.lastCaptureTiming = timing;
      options.onTiming?.(timing);
      this.onCaptureTiming?.(timing);
    }
    return this.createSnapshotHandle(record);
  }

  /** Removes all unreferenced warm blobs and warm uncached-stamp metadata from memory immediately. */
  pruneWarmBlobs(): number {
    let removed = 0;
    for (const [hash, blob] of this.blobs.entries()) {
      if (blob.refCount <= 0) {
        this.deleteBlobEntry(hash, blob);
        removed += 1;
      }
    }
    if (this.uncachedMeta.size > 0) {
      const removedMeta = this.uncachedMeta.size;
      this.uncachedMeta.clear();
      this.estimatedMetadataBytes = Math.max(
        0,
        this.estimatedMetadataBytes - removedMeta * UNCACHED_META_ESTIMATE_BYTES
      );
    }
    return removed;
  }

  /** Atomically clears all snapshots, blobs, and path index entries, resetting retainedBytes to 0. */
  clear(): void {
    this.storeGeneration += 1;
    this.pinnedReleaseSeq += 1;
    for (const record of this.snapshots.values()) {
      record.entries.clear();
      record.uncoveredMap.clear();
      record.released = true;
    }
    this.snapshots.clear();
    this.blobs.clear();
    this.pathIndex.clear();
    this.uncachedMeta.clear();
    this.retainedBytes = 0;
    this.pinnedRetainedBytes = 0;
    this.warmUnreferencedBlobCount = 0;
    this.evictableSnapshotCount = 0;
    this.estimatedMetadataBytes = 0;
    this.reservedMetadataBytes = 0;
    this.lastCaptureTiming = null;
  }

  getStats(): WorkspaceBaselineStoreStats {
    let referencedBlobCount = 0;
    let warmUnreferencedBlobCount = 0;
    for (const blob of this.blobs.values()) {
      if (blob.refCount > 0) {
        referencedBlobCount += 1;
      } else {
        warmUnreferencedBlobCount += 1;
      }
    }
    let activeSnapshotCount = 0;
    let evictedSnapshotCount = 0;
    for (const snap of this.snapshots.values()) {
      if (snap.evicted) {
        evictedSnapshotCount += 1;
      } else if (!snap.released) {
        activeSnapshotCount += 1;
      }
    }
    return {
      maxTotalBytes: this.maxTotalBytes,
      maxMetadataBytes: this.maxMetadataBytes,
      retainedBytes: this.retainedBytes,
      pinnedRetainedBytes: this.pinnedRetainedBytes,
      metadataEstimatedBytes: this.estimatedMetadataBytes,
      accountedBytes: this.retainedBytes + this.estimatedMetadataBytes,
      blobCount: this.blobs.size,
      referencedBlobCount,
      warmUnreferencedBlobCount,
      uncachedMetaCount: this.uncachedMeta.size,
      activeSnapshotCount,
      evictedSnapshotCount,
      totalCacheHits: this.totalCacheHits,
      totalDiskReads: this.totalDiskReads,
      totalDiskReadAttempts: this.totalDiskReadAttempts,
      totalEvictedSnapshots: this.totalEvictedSnapshots,
      totalEvictedBlobs: this.totalEvictedBlobs,
    };
  }

  private canAffordMetadata(extraMetadataBytes: number): boolean {
    return (
      this.estimatedMetadataBytes +
        this.reservedMetadataBytes +
        extraMetadataBytes <=
      this.maxMetadataBytes
    );
  }

  private withinContentBudget(neededBytes: number): boolean {
    return this.retainedBytes + neededBytes <= this.maxTotalBytes;
  }

  private setUncachedMeta(
    relativePath: string,
    meta: Omit<CachedUncachedMeta, "lastUsedSeq">
  ): void {
    const existed = this.uncachedMeta.has(relativePath);
    if (!existed && !this.canAffordMetadata(UNCACHED_META_ESTIMATE_BYTES)) {
      // Never evict warm blobs or active snapshots just to record an uncached hint.
      return;
    }
    this.uncachedMeta.set(relativePath, {
      ...meta,
      lastUsedSeq: ++this.accessSeq,
    });
    if (!existed) {
      this.estimatedMetadataBytes += UNCACHED_META_ESTIMATE_BYTES;
    }
  }

  private deleteUncachedMeta(relativePath: string): void {
    if (this.uncachedMeta.delete(relativePath)) {
      this.estimatedMetadataBytes = Math.max(
        0,
        this.estimatedMetadataBytes - UNCACHED_META_ESTIMATE_BYTES
      );
    }
  }

  /** Recomputes the estimate from live structures (only used on the rare capture-error rollback path). */
  private recomputeEstimatedMetadataBytes(): void {
    let metadata =
      this.pathIndex.size * PATH_INDEX_ESTIMATE_BYTES +
      this.uncachedMeta.size * UNCACHED_META_ESTIMATE_BYTES +
      this.blobs.size * BLOB_OVERHEAD_ESTIMATE_BYTES;
    for (const snap of this.snapshots.values()) {
      metadata +=
        (snap.entries.size + snap.uncoveredMap.size) *
        TRACKED_PATH_ESTIMATE_BYTES;
    }
    this.estimatedMetadataBytes = metadata;
  }

  /**
   * Ensures `neededBytes` of NEW content can be allocated inside `maxTotalBytes` AND that
   * `extraMetadataBytes` (blob/path-index metadata charged alongside this allocation) fits
   * inside `maxMetadataBytes` together with estimated metadata and in-flight reservations.
   * Eviction order:
   *   0. Uncached file-stamp hints (`uncachedMeta`, LRU by lastUsedSeq) when metadata is tight;
   *   1. Unreferenced warm blobs (LRU by lastUsedSeq);
   *   2. Oldest non-pinned, non-evicted snapshots (LRU by lastAccessedSeq).
   * Never evicts in-flight captures or pinned snapshots; returns false immediately if
   * `neededBytes > maxTotalBytes` to prevent thrashing existing snapshots.
   */
  private ensureBudgetFor(
    neededBytes: number,
    extraMetadataBytes: number = 0
  ): boolean {
    const fits = (): boolean =>
      this.withinContentBudget(neededBytes) &&
      this.canAffordMetadata(extraMetadataBytes);
    if (neededBytes > this.maxTotalBytes) {
      return false;
    }
    if (fits()) {
      return true;
    }

    // Step 0: Evict uncached stamp/digest hints FIRST when metadata budget is tight AND content
    // can actually fit (avoid pointlessly evicting uncachedMeta when content cannot fit anyway).
    const canRelieveContent =
      this.withinContentBudget(neededBytes) ||
      (this.pinnedRetainedBytes + neededBytes <= this.maxTotalBytes &&
        (this.warmUnreferencedBlobCount > 0 || this.evictableSnapshotCount > 0));
    if (
      canRelieveContent &&
      !this.canAffordMetadata(extraMetadataBytes) &&
      this.uncachedMeta.size > 0
    ) {
      const uncachedEntries = Array.from(this.uncachedMeta.entries()).sort(
        (a, b) => a[1].lastUsedSeq - b[1].lastUsedSeq
      );
      for (const [relPath] of uncachedEntries) {
        if (this.canAffordMetadata(extraMetadataBytes)) {
          break;
        }
        this.deleteUncachedMeta(relPath);
      }
      if (fits()) {
        return true;
      }
    }

    // Step 1: Evict unreferenced warm blobs in LRU order (O(1) skip when none exist)
    if (!fits() && this.warmUnreferencedBlobCount > 0) {
      const warmBlobs: SharedBaselineBlob[] = [];
      for (const blob of this.blobs.values()) {
        if (blob.refCount <= 0) {
          warmBlobs.push(blob);
        }
      }
      warmBlobs.sort((a, b) => a.lastUsedSeq - b.lastUsedSeq);
      for (const blob of warmBlobs) {
        if (fits()) {
          break;
        }
        this.deleteBlobEntry(blob.sha256, blob);
      }
    }

    // Step 2: Evict oldest non-pinned, non-evicted snapshots in LRU order (O(1) skip when none exist)
    while (!fits() && this.evictableSnapshotCount > 0) {
      let oldest: InternalSnapshotRecord | null = null;
      for (const snap of this.snapshots.values()) {
        if (snap.pinned || snap.evicted || snap.released) {
          continue;
        }
        if (oldest === null || snap.lastAccessedSeq < oldest.lastAccessedSeq) {
          oldest = snap;
        }
      }
      if (!oldest) {
        break;
      }
      this.evictSnapshotRecord(oldest);
    }

    return fits();
  }

  private evictSnapshotRecord(record: InternalSnapshotRecord): void {
    if (record.evicted) {
      return;
    }
    record.evicted = true;
    if (!record.pinned && !record.released) {
      this.evictableSnapshotCount = Math.max(0, this.evictableSnapshotCount - 1);
    }
    this.totalEvictedSnapshots += 1;
    let addedUncoveredEntries = 0;
    for (const [relPath, blob] of record.entries.entries()) {
      if (!record.uncoveredMap.has(relPath)) {
        record.uncoveredMap.set(
          relPath,
          encodeUncovered("evicted", blob.byteLength)
        );
        addedUncoveredEntries += 1;
      }
      this.decrementBlobRef(blob, record.pinned);
      if (blob.refCount <= 0) {
        this.deleteBlobEntry(blob.sha256, blob);
      }
    }
    this.estimatedMetadataBytes = Math.max(
      0,
      this.estimatedMetadataBytes +
        (addedUncoveredEntries - record.entries.size) *
          TRACKED_PATH_ESTIMATE_BYTES
    );
    record.entries.clear();
    this.pinnedReleaseSeq += 1;
  }

  private releaseSnapshotRecord(record: InternalSnapshotRecord): void {
    if (record.released) {
      return;
    }
    record.released = true;
    if (!record.pinned && !record.evicted) {
      this.evictableSnapshotCount = Math.max(0, this.evictableSnapshotCount - 1);
    }
    let releasedPaths = record.entries.size + record.uncoveredMap.size;
    for (const blob of record.entries.values()) {
      this.decrementBlobRef(blob, record.pinned);
    }
    record.entries.clear();
    record.uncoveredMap.clear();
    releasedPaths -= record.uncoveredMap.size;
    this.estimatedMetadataBytes = Math.max(
      0,
      this.estimatedMetadataBytes -
        releasedPaths * TRACKED_PATH_ESTIMATE_BYTES
    );
    this.snapshots.delete(record.snapshotId);
    this.pinnedReleaseSeq += 1;
  }

  private incrementBlobRef(blob: SharedBaselineBlob, isPinned: boolean): void {
    if (blob.refCount <= 0) {
      this.warmUnreferencedBlobCount = Math.max(
        0,
        this.warmUnreferencedBlobCount - 1
      );
    }
    blob.refCount += 1;
    if (isPinned) {
      if (blob.pinnedRefCount === 0) {
        this.pinnedRetainedBytes += blob.byteLength;
      }
      blob.pinnedRefCount += 1;
    }
  }

  private decrementBlobRef(
    blob: SharedBaselineBlob,
    wasPinned: boolean
  ): void {
    if (blob.refCount > 0) {
      blob.refCount -= 1;
      if (blob.refCount === 0) {
        this.warmUnreferencedBlobCount += 1;
      }
    }
    if (wasPinned && blob.pinnedRefCount > 0) {
      blob.pinnedRefCount -= 1;
      if (blob.pinnedRefCount === 0) {
        this.pinnedRetainedBytes = Math.max(
          0,
          this.pinnedRetainedBytes - blob.byteLength
        );
        this.pinnedReleaseSeq += 1;
      }
    }
  }

  private deleteBlobEntry(hash: string, blob: SharedBaselineBlob): void {
    if (!this.blobs.delete(hash)) {
      return;
    }
    if (blob.refCount <= 0) {
      this.warmUnreferencedBlobCount = Math.max(
        0,
        this.warmUnreferencedBlobCount - 1
      );
    }
    if (blob.pinnedRefCount > 0) {
      this.pinnedRetainedBytes = Math.max(
        0,
        this.pinnedRetainedBytes - blob.byteLength
      );
      blob.pinnedRefCount = 0;
      this.pinnedReleaseSeq += 1;
    }
    this.retainedBytes = Math.max(0, this.retainedBytes - blob.byteLength);
    this.estimatedMetadataBytes = Math.max(
      0,
      this.estimatedMetadataBytes - BLOB_OVERHEAD_ESTIMATE_BYTES
    );
    this.totalEvictedBlobs += 1;
    for (const relPath of blob.pathKeys) {
      const meta = this.pathIndex.get(relPath);
      if (meta && meta.sha256 === hash) {
        this.pathIndex.delete(relPath);
        this.estimatedMetadataBytes = Math.max(
          0,
          this.estimatedMetadataBytes - PATH_INDEX_ESTIMATE_BYTES
        );
      }
    }
    blob.pathKeys.clear();
  }

  private buildCoverage(
    record: InternalSnapshotRecord
  ): WorkspaceBaselineCoverage {
    const coverageStart = record.timing ? performance.now() : 0;
    const sortedUncoveredPaths = Array.from(record.uncoveredMap.keys()).sort(
      (a, b) => a.localeCompare(b)
    );
    // Sorted exact count comes from the map; only the bounded reported sample is decoded into
    // fresh BaselineUncoveredEntry objects (never allocate 1,808 objects just to report 200).
    const boundedUncovered: BaselineUncoveredEntry[] = sortedUncoveredPaths
      .slice(0, MAX_REPORTED_UNCOVERED_FILES)
      .map((uncoveredPath) => {
        const decoded = decodeUncovered(
          record.uncoveredMap.get(uncoveredPath)!
        );
        return {
          path: uncoveredPath,
          reason: decoded.reason,
          ...(decoded.sizeBytes !== undefined
            ? { sizeBytes: decoded.sizeBytes }
            : {}),
        };
      });
    const coverage: WorkspaceBaselineCoverage = {
      snapshotId: record.snapshotId,
      capturedFileCount: record.evicted ? 0 : record.entries.size,
      capturedBytes: record.evicted ? 0 : record.capturedBytes,
      reusedFromCacheCount: record.reusedFromCacheCount,
      readFromDiskCount: record.readFromDiskCount,
      diskReadAttempts: record.diskReadAttempts,
      globalMemoryBudgetBytes: this.maxTotalBytes,
      globalMetadataBudgetBytes: this.maxMetadataBytes,
      globalRetainedBytes: this.retainedBytes,
      metadataEstimatedBytes: this.estimatedMetadataBytes,
      accountedMemoryBytes: this.retainedBytes + this.estimatedMetadataBytes,
      complete: !record.evicted && sortedUncoveredPaths.length === 0,
      uncoveredFiles: boundedUncovered,
      totalUncoveredCount: sortedUncoveredPaths.length,
      ignoredDirectories: [...record.ignoredDirectories],
    };
    if (record.timing) {
      record.timing.coverageMs += performance.now() - coverageStart;
    }
    return coverage;
  }

  private createSnapshotHandle(
    record: InternalSnapshotRecord
  ): WorkspaceBaselineSnapshotRef {
    const touch = (): void => {
      if (!record.evicted && !record.released) {
        record.lastAccessedSeq = ++this.accessSeq;
      }
    };

    const store = this;
    return {
      get snapshotId(): string {
        return record.snapshotId;
      },
      get createdAt(): string {
        return record.createdAt;
      },
      get isEvicted(): boolean {
        return record.evicted;
      },
      get isReleased(): boolean {
        return record.released;
      },
      get size(): number {
        return record.evicted || record.released ? 0 : record.entries.size;
      },
      get coverage(): WorkspaceBaselineCoverage {
        return store.buildCoverage(record);
      },
      getFile(relativePath: string): string | undefined {
        touch();
        if (record.evicted || record.released) {
          return undefined;
        }
        const blob = record.entries.get(relativePath);
        if (blob) {
          blob.lastUsedSeq = ++store.accessSeq;
          return blob.content;
        }
        return undefined;
      },
      getFileHash(relativePath: string): string | undefined {
        touch();
        if (record.evicted || record.released) {
          return undefined;
        }
        const blob = record.entries.get(relativePath);
        if (blob) {
          blob.lastUsedSeq = ++store.accessSeq;
          return blob.sha256;
        }
        return undefined;
      },
      getUncoveredReason(relativePath: string): BaselineSkipReason | undefined {
        if (record.evicted) {
          return "evicted";
        }
        const code = record.uncoveredMap.get(relativePath);
        return code === undefined ? undefined : decodeUncovered(code).reason;
      },
      getUncoveredPaths(): string[] {
        return Array.from(record.uncoveredMap.keys()).sort();
      },
      hasFile(relativePath: string): boolean {
        touch();
        return !record.evicted && !record.released && record.entries.has(relativePath);
      },
      keys(): IterableIterator<string> {
        touch();
        return record.entries.keys();
      },
      toReadonlyMap(): ReadonlyMap<string, string> {
        touch();
        const view = new Map<string, string>();
        if (!record.evicted && !record.released) {
          for (const [file, blob] of record.entries.entries()) {
            view.set(file, blob.content);
          }
        }
        return view;
      },
      release(): void {
        store.releaseSnapshotRecord(record);
      },
    };
  }
}
