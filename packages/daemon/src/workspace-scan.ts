import path from "node:path";
import type { StaticImportGraph } from "@pev/core";
import { raceSnapshotCaptureWithAbort } from "./external-verification-coordinator.js";
import type {
  WorkspaceBaselineSnapshotRef,
  WorkspaceBaselineStore,
} from "./workspace-baseline-store.js";

const IMPORT_GRAPH_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
  ".vue",
  ".json",
]);

export interface WorkspaceScanDeps {
  baselineStore: WorkspaceBaselineStore;
  importGraph: StaticImportGraph;
  /** Injected so the daemon can own the snapshot ref's release lifecycle. */
  onSnapshotCaptured: (snapshot: WorkspaceBaselineSnapshotRef) => void;
  signal?: AbortSignal;
  isGenerationActive?: () => boolean;
}

/**
 * Asynchronously scans workspace files via `WorkspaceBaselineStore` (ignoring
 * node_modules, .git, dist, .pev and symlinks) to populate the Oxc
 * StaticImportGraph and hand the shared startup baseline back to the caller.
 */
export async function scanWorkspaceIntoImportGraph(
  deps: WorkspaceScanDeps
): Promise<void> {
  const capturePromise = deps.baselineStore.captureSnapshot({
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  const snapshot = await raceSnapshotCaptureWithAbort(
    capturePromise,
    deps.signal,
    deps.isGenerationActive
  );
  deps.onSnapshotCaptured(snapshot);

  const graphFiles: Record<string, string> = {};
  for (const normalized of snapshot.keys()) {
    const ext = path.posix.extname(normalized).toLowerCase();
    if (IMPORT_GRAPH_EXTENSIONS.has(ext)) {
      const content = snapshot.getFile(normalized);
      if (content !== undefined) {
        graphFiles[normalized] = content;
      }
    }
  }

  deps.importGraph.indexFiles(graphFiles);
}
