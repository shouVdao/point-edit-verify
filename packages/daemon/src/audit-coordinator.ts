import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  NodeFileSystemPort,
  auditWorkspaceChanges,
} from "@pev/core";
import type { BaselineSkipReason, WriteAuditReport } from "@pev/protocol";
import { loadFeatureMap } from "./context-router.js";
import type { McpAuditRequest } from "./mcp-handler.js";
import type { WorkspaceBaselineSnapshotRef } from "./workspace-baseline-store.js";

export const IGNORED_SCAN_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  ".pev",
]);

export const MAX_BASELINE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB

export async function collectProjectFiles(
  projectRoot: string
): Promise<string[]> {
  const discovered: string[] = [];

  async function walk(currentAbsDir: string, relPrefix: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(currentAbsDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const relPath =
        relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = path.join(currentAbsDir, entry.name);

      if (entry.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(entry.name)) {
          continue;
        }
        await walk(absPath, relPath);
      } else if (entry.isFile()) {
        discovered.push(relPath);
      }
    }
  }

  await walk(projectRoot, "");
  return discovered.sort();
}

export async function readTextFileForBaseline(
  absPath: string
): Promise<string | null> {
  try {
    const info = await stat(absPath);
    if (!info.isFile() || info.size > MAX_BASELINE_FILE_BYTES) {
      return null;
    }
    const content = await readFile(absPath, "utf8");
    if (content.includes("\0")) {
      return null;
    }
    return content;
  } catch {
    return null;
  }
}

export interface AuditCoordinatorDeps {
  projectRoot: string;
  skillDir: string;
  fs: NodeFileSystemPort;
  recordWriteAudit: (changeId: string, report: WriteAuditReport) => void;
  activeBaselineRef?: WorkspaceBaselineSnapshotRef | null;
  activeBaseline?: ReadonlyMap<string, string>;
  now: () => string;
}

const AUDIT_UNCOVERED_REASONS: ReadonlySet<BaselineSkipReason> = new Set([
  "budget_exceeded",
  "file_too_large",
  "read_error",
  "evicted",
]);

/**
 * Strictly read-only post-hoc write audit comparing session baseline (when `changeId`
 * references an external verification session) or startup workspace baseline against
 * current disk contents. Enforces strict path containment on all inputs and never
 * silently treats uncovered/evicted baseline files as unmodified.
 */
export async function auditWorkspaceForDaemon(
  input: McpAuditRequest,
  deps: AuditCoordinatorDeps
): Promise<WriteAuditReport> {
  const normalizedAllowed = input.allowedFiles.map((file) =>
    deps.fs.normalizeProjectPath(file)
  );
  const baselineRef = deps.activeBaselineRef ?? null;
  const fallbackMap = deps.activeBaseline;
  const explicitTargetFiles = input.files !== undefined;

  const targetFiles = new Set<string>();
  if (input.files !== undefined) {
    for (const file of input.files) {
      targetFiles.add(deps.fs.normalizeProjectPath(file));
    }
  } else {
    if (baselineRef) {
      for (const file of baselineRef.keys()) {
        targetFiles.add(file);
      }
      for (const file of baselineRef.getUncoveredPaths()) {
        const reason = baselineRef.getUncoveredReason(file);
        if (reason && AUDIT_UNCOVERED_REASONS.has(reason)) {
          targetFiles.add(file);
        }
      }
    } else if (fallbackMap) {
      for (const file of fallbackMap.keys()) {
        targetFiles.add(file);
      }
    }
    for (const file of normalizedAllowed) {
      targetFiles.add(file);
    }
    const currentDiskFiles = await collectProjectFiles(deps.projectRoot);
    for (const file of currentDiskFiles) {
      targetFiles.add(deps.fs.normalizeProjectPath(file));
    }
  }

  const beforeFiles: Record<string, string | undefined> = {};
  const afterFiles: Record<string, string | undefined> = {};
  const uncoveredBaselineFiles: string[] = [];

  for (const file of Array.from(targetFiles).sort()) {
    const uncoveredReason = baselineRef?.getUncoveredReason(file);
    const treatAsUncovered =
      uncoveredReason !== undefined &&
      (AUDIT_UNCOVERED_REASONS.has(uncoveredReason) ||
        (explicitTargetFiles && uncoveredReason === "symlink_skipped"));

    if (treatAsUncovered) {
      uncoveredBaselineFiles.push(file);
      continue;
    }

    beforeFiles[file] = baselineRef
      ? baselineRef.getFile(file)
      : fallbackMap?.get(file);

    const absPath = path.resolve(deps.projectRoot, file);
    if (await deps.fs.exists(file)) {
      const diskText = await readTextFileForBaseline(absPath);
      afterFiles[file] = diskText ?? undefined;
    } else {
      afterFiles[file] = undefined;
    }
  }

  const loadedFeatureMap = await loadFeatureMap(
    deps.projectRoot,
    deps.skillDir
  );

  const rawReport = auditWorkspaceChanges({
    allowedFiles: normalizedAllowed,
    beforeFiles,
    afterFiles,
    ...(loadedFeatureMap ? { featureMap: loadedFeatureMap.config } : {}),
    now: deps.now,
  });

  const report: WriteAuditReport =
    uncoveredBaselineFiles.length > 0
      ? {
          ...rawReport,
          uncoveredBaselineFiles,
          disclaimer: `${rawReport.disclaimer} Note: baseline coverage was incomplete for ${uncoveredBaselineFiles.length} file(s); uncaptured files are NOT treated as unmodified.`,
        }
      : rawReport;

  if (input.changeId) {
    deps.recordWriteAudit(input.changeId, report);
  }

  return report;
}
