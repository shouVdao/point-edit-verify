import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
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
export const DEFAULT_BASELINE_IO_CONCURRENCY = 16;
export const MAX_REPORTED_UNCOVERED_FILES = 200;

export interface WorkspaceBaselineStoreOptions {
  projectRoot: string;
  fs: NodeFileSystemPort;
  /** Global total retained content bytes across all snapshots and warm cache (default: 64 MiB). */
  maxTotalBytes?: number;
  /** Maximum single file size to capture (default: 2 MiB). */
  maxFileBytes?: number;
  /** Maximum concurrent async file I/O workers per capture (default: 16). */
  ioConcurrency?: number;
  /** Optional ISO timestamp provider. */
  now?: () => string;
}

export interface CaptureBaselineSnapshotOptions {
  /** Project-relative paths prioritized first for memory budget (e.g. watchedFiles, OpenAPI specs). */
  priorityFiles?: readonly string[];
  /** When true, prevents LRU eviction while this snapshot remains unreleased (default: false). */
  pinned?: boolean;
  /** When true, captures only `priorityFiles` without walking the full workspace (default: false). */
  priorityOnly?: boolean;
}

export interface WorkspaceBaselineStoreStats {
  maxTotalBytes: number;
  retainedBytes: number;
  blobCount: number;
  referencedBlobCount: number;
  warmUnreferencedBlobCount: number;
  activeSnapshotCount: number;
  evictedSnapshotCount: number;
  totalCacheHits: number;
  totalDiskReads: number;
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
  lastUsedSeq: number;
  /** Reverse index of normalized relative paths currently mapped to this blob in `pathIndex` for O(1) eviction cleanup. */
  readonly pathKeys: Set<string>;
}

interface CachedPathMeta {
  readonly realpath: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly sha256: string;
}

interface InternalSnapshotRecord {
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly pinned: boolean;
  entries: Map<string, SharedBaselineBlob>;
  readonly uncoveredMap: Map<string, BaselineUncoveredEntry>;
  readonly ignoredDirectories: string[];
  capturedBytes: number;
  reusedFromCacheCount: number;
  readFromDiskCount: number;
  evicted: boolean;
  released: boolean;
  lastAccessedSeq: number;
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function sameFileStamp(
  meta: CachedPathMeta,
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
  worker: (item: T) => Promise<void>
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
          await worker(items[idx]!);
        }
      })()
    );
  }
  await Promise.all(workers);
}

/**
 * Shared, incremental, asynchronous workspace baseline store backed by a content-addressed
 * immutable blob pool with a strict global memory budget, LRU eviction, symlink/junction
 * containment, and explicit uncovered-file reporting (v0.3 M1.2-4).
 */
export class WorkspaceBaselineStore {
  private readonly projectRoot: string;
  private readonly fs: NodeFileSystemPort;
  private readonly maxTotalBytes: number;
  private readonly maxFileBytes: number;
  private readonly ioConcurrency: number;
  private readonly now: () => string;

  /** Content-addressed immutable blob pool: sha256 -> SharedBaselineBlob */
  private readonly blobs = new Map<string, SharedBaselineBlob>();
  /** Incremental stat stamp cache: normalized POSIX relative path -> CachedPathMeta */
  private readonly pathIndex = new Map<string, CachedPathMeta>();
  /** Live + evicted (until released) snapshots keyed by snapshotId */
  private readonly snapshots = new Map<string, InternalSnapshotRecord>();

  private retainedBytes = 0;
  private accessSeq = 0;
  private totalCacheHits = 0;
  private totalDiskReads = 0;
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
  }

  /**
   * Asynchronously captures an immutable workspace baseline snapshot, reusing unchanged
   * files from the shared content-addressed cache and strictly enforcing `maxTotalBytes`,
   * symlink/junction rejection, protected-path filtering, and uncovered-file transparency.
   */
  async captureSnapshot(
    options: CaptureBaselineSnapshotOptions = {}
  ): Promise<WorkspaceBaselineSnapshotRef> {
    const snapshotId = `snap_${randomBytes(6).toString("hex")}`;
    const createdAt = this.now();
    const pinned = options.pinned === true;
    const priorityOnly = options.priorityOnly === true;

    const projectRealpath = await realpath(this.projectRoot);
    const capturedEntries = new Map<string, SharedBaselineBlob>();
    const uncoveredMap = new Map<string, BaselineUncoveredEntry>();
    const ignoredDirs = new Set<string>();
    const seenPaths = new Set<string>();

    let capturedBytes = 0;
    let reusedFromCacheCount = 0;
    let readFromDiskCount = 0;

    const recordUncovered = (
      relPath: string,
      reason: BaselineSkipReason,
      sizeBytes?: number
    ): void => {
      if (!uncoveredMap.has(relPath)) {
        uncoveredMap.set(relPath, {
          path: relPath,
          reason,
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        });
      }
    };

    const captureSingleFile = async (rawPath: string): Promise<void> => {
      let normalized: string;
      try {
        normalized = this.fs.normalizeProjectPath(rawPath);
      } catch {
        return;
      }

      if (seenPaths.has(normalized)) {
        return;
      }
      seenPaths.add(normalized);

      if (isProtectedInternalPath(normalized)) {
        recordUncovered(normalized, "protected_path");
        return;
      }

      const absPath = path.resolve(this.projectRoot, normalized);
      let lstatInfo: Stats;
      try {
        lstatInfo = await lstat(absPath);
      } catch (error) {
        if (isMissingPathError(error)) {
          return;
        }
        recordUncovered(normalized, "read_error");
        return;
      }

      if (lstatInfo.isSymbolicLink()) {
        recordUncovered(normalized, "symlink_skipped");
        return;
      }
      if (!lstatInfo.isFile()) {
        return;
      }

      let targetRealpath: string;
      try {
        targetRealpath = await realpath(absPath);
      } catch (error) {
        if (isMissingPathError(error)) {
          return;
        }
        recordUncovered(normalized, "read_error");
        return;
      }

      if (!isContainedRealpath(projectRealpath, targetRealpath)) {
        recordUncovered(normalized, "symlink_skipped");
        return;
      }

      if (lstatInfo.size > this.maxFileBytes) {
        recordUncovered(normalized, "file_too_large", lstatInfo.size);
        return;
      }

      // Fast incremental cache hit: verify realpath + dev/ino/size/mtimeMs/ctimeMs
      const cachedMeta = this.pathIndex.get(normalized);
      if (cachedMeta && sameFileStamp(cachedMeta, targetRealpath, lstatInfo)) {
        const existingBlob = this.blobs.get(cachedMeta.sha256);
        if (existingBlob) {
          existingBlob.refCount += 1;
          existingBlob.lastUsedSeq = ++this.accessSeq;
          capturedEntries.set(normalized, existingBlob);
          capturedBytes += existingBlob.byteLength;
          reusedFromCacheCount += 1;
          this.totalCacheHits += 1;
          return;
        }
      }

      // Cache miss: async read from verified realpath and re-stat after read
      let buf: Buffer;
      let afterStat: Stats;
      try {
        buf = await readFile(targetRealpath);
        afterStat = await stat(targetRealpath);
      } catch (error) {
        if (isMissingPathError(error)) {
          return;
        }
        recordUncovered(normalized, "read_error");
        return;
      }

      if (buf.byteLength > this.maxFileBytes) {
        recordUncovered(normalized, "file_too_large", buf.byteLength);
        return;
      }

      if (buf.includes(0)) {
        recordUncovered(normalized, "binary_file", buf.byteLength);
        return;
      }

      const content = buf.toString("utf8");
      const hash = sha256(content);
      const byteLength = buf.byteLength;

      // Synchronous atomic commit section (no awaits inside -> safe under concurrent captures)
      let blob = this.blobs.get(hash);
      if (blob) {
        blob.refCount += 1;
        blob.lastUsedSeq = ++this.accessSeq;
      } else {
        if (!this.ensureBudgetFor(byteLength)) {
          recordUncovered(normalized, "budget_exceeded", byteLength);
          return;
        }
        blob = {
          sha256: hash,
          content,
          byteLength,
          refCount: 1,
          lastUsedSeq: ++this.accessSeq,
          pathKeys: new Set<string>(),
        };
        this.blobs.set(hash, blob);
        this.retainedBytes += byteLength;
      }

      const prevMeta = this.pathIndex.get(normalized);
      if (prevMeta && prevMeta.sha256 !== hash) {
        this.blobs.get(prevMeta.sha256)?.pathKeys.delete(normalized);
      }
      blob.pathKeys.add(normalized);
      this.pathIndex.set(normalized, {
        realpath: targetRealpath,
        dev: afterStat.dev,
        ino: afterStat.ino,
        size: afterStat.size,
        mtimeMs: afterStat.mtimeMs,
        ctimeMs: afterStat.ctimeMs,
        sha256: hash,
      });

      capturedEntries.set(normalized, blob);
      capturedBytes += byteLength;
      readFromDiskCount += 1;
      this.totalDiskReads += 1;
    };

    try {
      // 1. Capture priorityFiles FIRST so watchedFiles & contracts get first claim on budget
      const priorityList = options.priorityFiles ?? [];
      for (const file of priorityList) {
        await captureSingleFile(file);
      }

      // 2. Async walk remaining workspace files with strict symlink/junction/ignored-dir guards
      if (!priorityOnly) {
        const discoveredFiles: string[] = [];

        const walkDir = async (
          currentAbsDir: string,
          relPrefix: string
        ): Promise<void> => {
          let entries;
          try {
            entries = await readdir(currentAbsDir, { withFileTypes: true });
          } catch {
            if (relPrefix.length > 0) {
              recordUncovered(relPrefix, "read_error");
            }
            return;
          }

          // Deterministic traversal order
          entries.sort((a, b) => a.name.localeCompare(b.name));

          for (const entry of entries) {
            const relPath =
              relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
            const absPath = path.join(currentAbsDir, entry.name);

            if (entry.isSymbolicLink()) {
              recordUncovered(relPath, "symlink_skipped");
              continue;
            }

            if (entry.isDirectory()) {
              if (IGNORED_SCAN_DIRS.has(entry.name)) {
                ignoredDirs.add(entry.name);
                continue;
              }
              let dirRealpath: string;
              try {
                dirRealpath = await realpath(absPath);
              } catch {
                recordUncovered(relPath, "read_error");
                continue;
              }
              if (!isContainedRealpath(projectRealpath, dirRealpath)) {
                recordUncovered(relPath, "symlink_skipped");
                continue;
              }
              await walkDir(absPath, relPath);
            } else if (entry.isFile()) {
              discoveredFiles.push(relPath);
            }
          }
        };

        await walkDir(this.projectRoot, "");
        discoveredFiles.sort();

        await runWithConcurrency(
          discoveredFiles,
          this.ioConcurrency,
          captureSingleFile
        );
      }
    } catch (error) {
      // Atomic rollback of reserved blob refCounts if capture throws mid-flight
      for (const blob of capturedEntries.values()) {
        this.decrementBlobRef(blob);
      }
      capturedEntries.clear();
      throw error;
    }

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
      evicted: false,
      released: false,
      lastAccessedSeq: ++this.accessSeq,
    };

    this.snapshots.set(snapshotId, record);
    return this.createSnapshotHandle(record);
  }

  /** Removes all unreferenced warm blobs from memory immediately. */
  pruneWarmBlobs(): number {
    let removed = 0;
    for (const [hash, blob] of this.blobs.entries()) {
      if (blob.refCount <= 0) {
        this.deleteBlobEntry(hash, blob);
        removed += 1;
      }
    }
    return removed;
  }

  /** Atomically clears all snapshots, blobs, and path index entries, resetting retainedBytes to 0. */
  clear(): void {
    for (const record of this.snapshots.values()) {
      record.entries.clear();
      record.released = true;
    }
    this.snapshots.clear();
    this.blobs.clear();
    this.pathIndex.clear();
    this.retainedBytes = 0;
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
      retainedBytes: this.retainedBytes,
      blobCount: this.blobs.size,
      referencedBlobCount,
      warmUnreferencedBlobCount,
      activeSnapshotCount,
      evictedSnapshotCount,
      totalCacheHits: this.totalCacheHits,
      totalDiskReads: this.totalDiskReads,
      totalEvictedSnapshots: this.totalEvictedSnapshots,
      totalEvictedBlobs: this.totalEvictedBlobs,
    };
  }

  /**
   * Ensures at least `neededBytes` can be allocated without exceeding `maxTotalBytes`.
   * Eviction order:
   *   1. Unreferenced warm blobs (LRU by lastUsedSeq);
   *   2. Oldest non-pinned, non-evicted snapshots (LRU by lastAccessedSeq).
   * Never evicts in-flight captures or pinned snapshots; returns false immediately if
   * `neededBytes > maxTotalBytes` to prevent thrashing existing snapshots.
   */
  private ensureBudgetFor(neededBytes: number): boolean {
    if (neededBytes > this.maxTotalBytes) {
      return false;
    }
    if (this.retainedBytes + neededBytes <= this.maxTotalBytes) {
      return true;
    }

    // Step 1: Evict unreferenced warm blobs in LRU order
    if (this.retainedBytes + neededBytes > this.maxTotalBytes) {
      const warmBlobs: SharedBaselineBlob[] = [];
      for (const blob of this.blobs.values()) {
        if (blob.refCount <= 0) {
          warmBlobs.push(blob);
        }
      }
      warmBlobs.sort((a, b) => a.lastUsedSeq - b.lastUsedSeq);
      for (const blob of warmBlobs) {
        if (this.retainedBytes + neededBytes <= this.maxTotalBytes) {
          break;
        }
        this.deleteBlobEntry(blob.sha256, blob);
      }
    }

    // Step 2: Evict oldest non-pinned, non-evicted snapshots in LRU order
    while (this.retainedBytes + neededBytes > this.maxTotalBytes) {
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

    return this.retainedBytes + neededBytes <= this.maxTotalBytes;
  }

  private evictSnapshotRecord(record: InternalSnapshotRecord): void {
    if (record.evicted) {
      return;
    }
    record.evicted = true;
    this.totalEvictedSnapshots += 1;
    for (const [relPath, blob] of record.entries.entries()) {
      record.uncoveredMap.set(relPath, {
        path: relPath,
        reason: "evicted",
        sizeBytes: blob.byteLength,
      });
      this.decrementBlobRef(blob);
      if (blob.refCount <= 0) {
        this.deleteBlobEntry(blob.sha256, blob);
      }
    }
    record.entries.clear();
  }

  private releaseSnapshotRecord(record: InternalSnapshotRecord): void {
    if (record.released) {
      return;
    }
    record.released = true;
    for (const blob of record.entries.values()) {
      this.decrementBlobRef(blob);
    }
    record.entries.clear();
    this.snapshots.delete(record.snapshotId);
  }

  private decrementBlobRef(blob: SharedBaselineBlob): void {
    if (blob.refCount > 0) {
      blob.refCount -= 1;
    }
  }

  private deleteBlobEntry(hash: string, blob: SharedBaselineBlob): void {
    if (!this.blobs.delete(hash)) {
      return;
    }
    this.retainedBytes = Math.max(0, this.retainedBytes - blob.byteLength);
    this.totalEvictedBlobs += 1;
    for (const relPath of blob.pathKeys) {
      const meta = this.pathIndex.get(relPath);
      if (meta && meta.sha256 === hash) {
        this.pathIndex.delete(relPath);
      }
    }
    blob.pathKeys.clear();
  }

  private buildCoverage(
    record: InternalSnapshotRecord
  ): WorkspaceBaselineCoverage {
    const allUncovered = Array.from(record.uncoveredMap.values()).sort((a, b) =>
      a.path.localeCompare(b.path)
    );
    const boundedUncovered = allUncovered
      .slice(0, MAX_REPORTED_UNCOVERED_FILES)
      .map((entry) => ({ ...entry }));
    return {
      snapshotId: record.snapshotId,
      capturedFileCount: record.evicted ? 0 : record.entries.size,
      capturedBytes: record.evicted ? 0 : record.capturedBytes,
      reusedFromCacheCount: record.reusedFromCacheCount,
      readFromDiskCount: record.readFromDiskCount,
      globalMemoryBudgetBytes: this.maxTotalBytes,
      globalRetainedBytes: this.retainedBytes,
      complete: !record.evicted && allUncovered.length === 0,
      uncoveredFiles: boundedUncovered,
      totalUncoveredCount: allUncovered.length,
      ignoredDirectories: [...record.ignoredDirectories],
    };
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
        return record.uncoveredMap.get(relativePath)?.reason;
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
