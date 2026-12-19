import { createHash, randomBytes } from "node:crypto";
import {
  PathEscapeError,
  createVerificationPlan,
  type NodeFileSystemPort,
  type StaticImportGraph,
} from "@pev/core";
import type {
  ExternalBrowserBaselineStatus,
  ExternalVerificationSession,
  VerificationEvidence,
} from "@pev/protocol";
import { resolveFeatureInvariants } from "./context-router.js";
import { isProtectedInternalPath } from "./edit-coordinator.js";
import { isRequiredInvariantRef } from "./evidence-ingestion.js";
import type { McpBeginExternalVerifyRequest } from "./mcp-handler.js";
import type { TabRegistry } from "./tab-registry.js";
import type { VerificationSessionStore } from "./verification-session-store.js";
import type {
  WorkspaceBaselineSnapshotRef,
  WorkspaceBaselineStore,
} from "./workspace-baseline-store.js";

/**
 * Thrown when an operation cannot start or complete because the daemon is stopping or stopped (v0.3 S7).
 */
export class DaemonStoppedError extends Error {
  readonly code = "DAEMON_STOPPED" as const;

  constructor(
    message = "PevDaemon is stopping or stopped and cannot accept or complete this operation."
  ) {
    super(message);
    this.name = "DaemonStoppedError";
  }
}

export async function raceSnapshotCaptureWithAbort(
  capturePromise: Promise<WorkspaceBaselineSnapshotRef>,
  signal?: AbortSignal,
  isGenerationActive?: () => boolean
): Promise<WorkspaceBaselineSnapshotRef> {
  const isInactive = (): boolean =>
    Boolean(signal?.aborted) ||
    (isGenerationActive !== undefined && !isGenerationActive());

  if (isInactive()) {
    void capturePromise.then(
      (lateRef) => {
        lateRef.release();
      },
      () => undefined
    );
    throw new DaemonStoppedError();
  }

  let ref: WorkspaceBaselineSnapshotRef;
  if (!signal) {
    ref = await capturePromise;
  } else {
    let settledByAbort = false;
    let onAbort: (() => void) | undefined;
    try {
      ref = await new Promise<WorkspaceBaselineSnapshotRef>((resolve, reject) => {
        onAbort = (): void => {
          settledByAbort = true;
          reject(new DaemonStoppedError());
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        capturePromise.then(
          (resolvedRef) => {
            if (settledByAbort) {
              resolvedRef.release();
              return;
            }
            resolve(resolvedRef);
          },
          (error) => {
            if (!settledByAbort) {
              reject(error);
            }
          }
        );
      });
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  if (isInactive()) {
    ref.release();
    throw new DaemonStoppedError();
  }
  return ref;
}

export interface ExternalVerificationCoordinatorDeps {
  projectRoot: string;
  skillDir: string;
  fs: NodeFileSystemPort;
  importGraph: StaticImportGraph;
  tabRegistry: TabRegistry;
  sessionStore: VerificationSessionStore;
  baselineStore: WorkspaceBaselineStore;
  externalVerifyTtlMs: number;
  now: () => string;
  nowMs: () => number;
  getConnectedTabIds: () => string[];
  getVerificationEvidence: (changeId: string) => VerificationEvidence;
  /** Optional daemon lifecycle abort signal (v0.3 S7). */
  signal?: AbortSignal;
  /** Optional generation predicate ensuring stale tasks never write into a stopped/restarted daemon (v0.3 S7). */
  isGenerationActive?: () => boolean;
}

/**
 * Opens a lightweight in-memory observation baseline session AND asynchronously
 * captures a shared, incremental, memory-bounded session file baseline snapshot
 * before an external Coding Agent edits `watchedFiles`. Performs ZERO disk writes
 * and ZERO shell commands.
 */
export async function beginExternalVerificationForDaemon(
  input: McpBeginExternalVerifyRequest,
  deps: ExternalVerificationCoordinatorDeps
): Promise<ExternalVerificationSession> {
  const assertActive = (): void => {
    if (
      deps.signal?.aborted ||
      (deps.isGenerationActive !== undefined && !deps.isGenerationActive())
    ) {
      throw new DaemonStoppedError();
    }
  };

  assertActive();
  deps.sessionStore.pruneExpired();

  const normalizedWatched: string[] = [];
  const seen = new Set<string>();
  for (const rawFile of input.watchedFiles) {
    const normalized = deps.fs.normalizeProjectPath(rawFile);
    if (isProtectedInternalPath(normalized)) {
      throw new PathEscapeError(
        `Path "${normalized}" targets protected internal metadata (.pev / .git) and is forbidden.`
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      normalizedWatched.push(normalized);
    }
  }

  // Asynchronously capture a shared/incremental baseline snapshot prioritizing watchedFiles
  // while enforcing global memory budget, symlink/junction containment, and uncovered transparency.
  // Active external sessions PIN their baseline snapshot: an in-budget capture of a later
  // session (or any other baseline scan) must never LRU-evict the baseline of an active
  // verification (F3), and keeping the shared snapshot alive also prevents the F4 cache
  // thrash where a changed watch list drops and re-reads thousands of still-shared blobs.
  // The snapshot is released atomically by VerificationSessionStore.dispose()/disposeAll()
  // (TTL expiry, capacity eviction, daemon.stop) or below if capturing/registering fails.
  const capturePromise = deps.baselineStore.captureSnapshot({
    priorityFiles: normalizedWatched,
    pinned: true,
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  const baselineRef = await raceSnapshotCaptureWithAbort(
    capturePromise,
    deps.signal,
    deps.isGenerationActive
  );

  let baselineAdopted = false;
  try {
    assertActive();
    const verificationId = `ext_${randomBytes(8).toString("hex")}`;
    const connectedTabIds = deps.getConnectedTabIds();
    const resolvedTabId =
      input.tabId ??
      (connectedTabIds.length === 1 ? connectedTabIds[0] : undefined);
    const trackedTab = resolvedTabId
      ? deps.tabRegistry.get(resolvedTabId)
      : undefined;
    const nowIso = deps.now();
    const expiresAtMs = deps.nowMs() + deps.externalVerifyTtlMs;
    const expiresAt = new Date(expiresAtMs).toISOString();

    // Up-front FeatureMap invariant resolution & VerificationPlan registration (v0.3 M1.1-5 / P0-4):
    // Decouples what MUST be verified from whichever reports happen to be uploaded later.
    const linkedInvariants = resolveFeatureInvariants({
      projectRoot: deps.projectRoot,
      skillDir: deps.skillDir,
      files: normalizedWatched,
      importGraph: deps.importGraph,
      includeImportGraph: true,
    });
    const requiredInvariantRefs = linkedInvariants.filter(
      isRequiredInvariantRef
    );

    const baselineDigest = createHash("sha256");
    baselineDigest.update(`${verificationId}\0${nowIso}\0`);
    for (const file of [...normalizedWatched].sort()) {
      const fileHash = baselineRef.getFileHash(file);
      if (fileHash !== undefined) {
        baselineDigest.update(`${file}\0${fileHash}\0`);
      } else {
        const uncoveredReason = baselineRef.getUncoveredReason(file);
        baselineDigest.update(
          `${file}\0${uncoveredReason ? `<uncovered:${uncoveredReason}>` : "<missing>"}\0`
        );
      }
    }
    const baselineVersion = `ext:${verificationId}:${baselineDigest.digest("hex").slice(0, 12)}`;

    const plan = createVerificationPlan({
      changeId: verificationId,
      watchedFiles: normalizedWatched,
      origin: "external_agent",
      invariants: linkedInvariants,
      hasConnectedBrowser: connectedTabIds.length > 0,
      baselineVersion,
      createdAt: nowIso,
    });

    // Never seed the verifier with a placeholder RuntimeBaseline. A real browser
    // Overlay must upload viewport + existingFingerprints via the Cookie+CSRF
    // `/api/verify/baseline` handshake before any observation can be accepted.
    // Headless backend sessions (no registered target tab) skip this handshake.
    const browserBaselineStatus: ExternalBrowserBaselineStatus = trackedTab
      ? "pending_browser"
      : "not_applicable";

    const baselineCoverage = baselineRef.coverage;
    const draftSession: ExternalVerificationSession = {
      verificationId,
      origin: "external_agent",
      watchedFiles: normalizedWatched,
      ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
      baselineCapturedAt: nowIso,
      expiresAt,
      status: "waiting_for_runtime",
      sessionBaselineFileCount: baselineRef.size,
      baselineCoverage,
      plan,
      browserBaselineStatus,
      browserBaselineReady: false,
    };

    deps.sessionStore.create({
      changeId: verificationId,
      origin: "external_agent",
      session: draftSession,
      plan,
      baselineRef,
      browserBaselineStatus,
      ...(requiredInvariantRefs.length > 0
        ? { invariants: requiredInvariantRefs }
        : {}),
      baselineVersion,
      expiresAtMs,
    });
    // From here on VerificationSessionStore owns the pinned snapshot and releases it on
    // TTL expiry, capacity eviction or daemon.stop(). Never release it in the catch below.
    baselineAdopted = true;

    const initialEvidence = deps.getVerificationEvidence(verificationId);
    const finalizedSession: ExternalVerificationSession = {
      ...draftSession,
      status: initialEvidence.status,
    };
    deps.sessionStore.update(verificationId, (rec) => {
      rec.session = structuredClone(finalizedSession);
    });

    return structuredClone(finalizedSession);
  } catch (error) {
    if (!baselineAdopted) {
      baselineRef.release();
    }
    throw error;
  }
}
