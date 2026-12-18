import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  ChangeVerifier,
  NodeFileSystemPort,
  auditWorkspaceChanges,
} from "@pev/core";
import type { WriteAuditReport } from "@pev/protocol";
import { loadFeatureMap } from "./context-router.js";
import type { McpAuditRequest } from "./mcp-handler.js";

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
  verifier: ChangeVerifier;
  activeBaseline: ReadonlyMap<string, string>;
  now: () => string;
}

/**
 * Strictly read-only post-hoc write audit comparing session baseline (when `changeId`
 * references an external verification session) or startup workspace baseline against
 * current disk contents. Enforces strict path containment on all inputs.
 */
export async function auditWorkspaceForDaemon(
  input: McpAuditRequest,
  deps: AuditCoordinatorDeps
): Promise<WriteAuditReport> {
  const normalizedAllowed = input.allowedFiles.map((file) =>
    deps.fs.normalizeProjectPath(file)
  );
  const { activeBaseline } = deps;

  const targetFiles = new Set<string>();
  if (input.files !== undefined) {
    for (const file of input.files) {
      targetFiles.add(deps.fs.normalizeProjectPath(file));
    }
  } else {
    for (const file of activeBaseline.keys()) {
      targetFiles.add(file);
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

  for (const file of Array.from(targetFiles).sort()) {
    beforeFiles[file] = activeBaseline.get(file);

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

  const report = auditWorkspaceChanges({
    allowedFiles: normalizedAllowed,
    beforeFiles,
    afterFiles,
    ...(loadedFeatureMap ? { featureMap: loadedFeatureMap.config } : {}),
    now: deps.now,
  });

  if (input.changeId) {
    deps.verifier.recordWriteAudit(input.changeId, report);
  }

  return report;
}
