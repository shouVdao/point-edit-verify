/**
 * Pure Node.js workspace snapshot & diff generator between starter fixture
 * and modified worker workspace (zero external `git` dependency).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

function toPosix(p) {
  return String(p ?? "").replace(/\\/g, "/");
}

function walkFiles(rootDir) {
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!existsSync(rootDir)) return map;

  const visit = (absDir, relPrefix) => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const abs = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        visit(abs, rel);
      } else if (entry.isFile()) {
        map.set(toPosix(rel), readFileSync(abs, "utf8"));
      }
    }
  };

  visit(rootDir, "");
  return map;
}

function buildFileHunk(relPath, beforeText, afterText) {
  const beforeLines = beforeText === null ? [] : beforeText.replace(/\r\n/g, "\n").split("\n");
  const afterLines = afterText === null ? [] : afterText.replace(/\r\n/g, "\n").split("\n");
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    `--- ${beforeText === null ? "/dev/null" : `a/${relPath}`}`,
    `+++ ${afterText === null ? "/dev/null" : `b/${relPath}`}`,
    `@@ -1,${beforeLines.length} +1,${afterLines.length} @@`,
  ];
  const body = [];
  if (beforeText === null) {
    for (const line of afterLines) body.push(`+${line}`);
  } else if (afterText === null) {
    for (const line of beforeLines) body.push(`-${line}`);
  } else {
    // Simple prefix/suffix trim + changed region dump for readable deterministic diffs
    let prefix = 0;
    while (
      prefix < beforeLines.length &&
      prefix < afterLines.length &&
      beforeLines[prefix] === afterLines[prefix]
    ) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < beforeLines.length - prefix &&
      suffix < afterLines.length - prefix &&
      beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const ctxStart = Math.max(0, prefix - 3);
    const beforeEnd = beforeLines.length - suffix;
    const afterEnd = afterLines.length - suffix;
    const ctxEndBefore = Math.min(beforeLines.length, beforeEnd + 3);
    header[3] = `@@ -${ctxStart + 1},${ctxEndBefore - ctxStart} +${ctxStart + 1},${afterEnd - ctxStart + (ctxEndBefore - beforeEnd)} @@`;
    for (let i = ctxStart; i < prefix; i += 1) body.push(` ${beforeLines[i]}`);
    for (let i = prefix; i < beforeEnd; i += 1) body.push(`-${beforeLines[i]}`);
    for (let i = prefix; i < afterEnd; i += 1) body.push(`+${afterLines[i]}`);
    for (let i = beforeEnd; i < ctxEndBefore; i += 1) body.push(` ${beforeLines[i]}`);
  }
  return [...header, ...body].join("\n");
}

/**
 * Generates a deterministic patch comparing `baseDir` (starter fixture) vs `workspaceDir`.
 */
export function computeWorkspaceDiff(baseDir, workspaceDir) {
  const baseFiles = walkFiles(baseDir);
  const workFiles = walkFiles(workspaceDir);
  const allPaths = [...new Set([...baseFiles.keys(), ...workFiles.keys()])].sort((a, b) =>
    a.localeCompare(b)
  );

  const addedFiles = [];
  const modifiedFiles = [];
  const deletedFiles = [];
  const hunks = [];

  for (const rel of allPaths) {
    const before = baseFiles.has(rel) ? baseFiles.get(rel) : null;
    const after = workFiles.has(rel) ? workFiles.get(rel) : null;
    if (before === after) continue;
    if (before === null) addedFiles.push(rel);
    else if (after === null) deletedFiles.push(rel);
    else modifiedFiles.push(rel);
    hunks.push(buildFileHunk(rel, before, after));
  }

  return {
    addedFiles,
    modifiedFiles,
    deletedFiles,
    changedFiles: [...addedFiles, ...modifiedFiles, ...deletedFiles],
    patchText: hunks.length > 0 ? `${hunks.join("\n\n")}\n` : "",
  };
}
