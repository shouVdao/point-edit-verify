import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import {
  NodeFileSystemPort,
  PathEscapeError,
  normalizeAndContainPath,
  packEvidenceBundle,
  sha256,
  type PackEvidenceBundleResult,
} from "@pev/core";
import type {
  ContractCheckResult,
  ExternalEvidenceSourceKind,
  ExternalTestCaseResult,
} from "@pev/protocol";

export const MAX_EVIDENCE_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_AUTO_DISCOVER_MAX_FILES = 500;
const MAX_AUTO_DISCOVER_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB

const PACK_IGNORED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  ".pev",
]);

export class EvidenceFileReadError extends Error {
  readonly code:
    | "FILE_NOT_FOUND"
    | "NOT_A_REGULAR_FILE"
    | "FILE_TOO_LARGE"
    | "READ_FAILED";

  constructor(
    code:
      | "FILE_NOT_FOUND"
      | "NOT_A_REGULAR_FILE"
      | "FILE_TOO_LARGE"
      | "READ_FAILED",
    message: string
  ) {
    super(message);
    this.name = "EvidenceFileReadError";
    this.code = code;
  }
}

function isContainedRealPath(
  realRoot: string,
  realCandidate: string,
  allowEqual: boolean
): boolean {
  const rel = path.relative(realRoot, realCandidate);
  if (rel === "" || rel === ".") {
    return allowEqual;
  }
  const posixRel = rel.split(path.sep).join("/");
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    posixRel === ".." ||
    posixRel.startsWith("../") ||
    posixRel.startsWith("/") ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

/**
 * Checks whether a normalized project-relative POSIX path is permitted as a read-only
 * evidence/report file or bundle output target.
 *
 * Security policy:
 * - `.git` anywhere in the path is ALWAYS forbidden.
 * - Inside `.pev/`, ONLY JSON files strictly under `.pev/reports/<...>.json` are allowed;
 *   `.pev/daemon.json` (contains `mcpToken`) and `.pev/journal/...` are ALWAYS forbidden.
 */
export function assertAllowedEvidencePath(
  normalizedPath: string,
  label: string
): void {
  const segments = normalizedPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const lower = segments[i]!.toLowerCase();
    if (lower === ".git") {
      throw new PathEscapeError(
        `${label} "${normalizedPath}" targets protected ".git" metadata and is forbidden.`
      );
    }
    if (lower === ".pev") {
      const isValidPevReport =
        i === 0 &&
        segments.length >= 3 &&
        segments[1]!.toLowerCase() === "reports" &&
        normalizedPath.toLowerCase().endsWith(".json") &&
        segments
          .slice(2)
          .every(
            (seg) =>
              seg.toLowerCase() !== ".pev" && seg.toLowerCase() !== ".git"
          );
      if (!isValidPevReport) {
        throw new PathEscapeError(
          `${label} "${normalizedPath}" targets protected ".pev" internal metadata (only ".pev/reports/*.json" is permitted inside ".pev/").`
        );
      }
    }
  }
}

async function assertRealPathContainedForEvidence(
  projectRoot: string,
  absTarget: string,
  originalPath: string,
  label: string
): Promise<{ realRoot: string; exists: boolean; targetStat?: Stats }> {
  const realRoot = await realpath(projectRoot);

  // 1. Inspect target itself when present (reject direct symlinks including dangling symlinks)
  let targetStat: Stats | undefined;
  try {
    targetStat = await lstat(absTarget);
    if (targetStat.isSymbolicLink()) {
      throw new PathEscapeError(
        `${label} "${originalPath}" is a symbolic link and is forbidden.`
      );
    }
    const realTarget = await realpath(absTarget);
    if (!isContainedRealPath(realRoot, realTarget, false)) {
      throw new PathEscapeError(
        `${label} "${originalPath}" resolves outside project root "${realRoot}".`
      );
    }
  } catch (err) {
    if (err instanceof PathEscapeError) {
      throw err;
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new PathEscapeError(
        `${label} "${originalPath}" contains a symbolic link loop.`
      );
    }
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw err;
    }
  }

  // 2. Walk every existing ancestor up to projectRoot and verify realpath containment (defeats dir symlinks & Windows junctions)
  const resolvedRoot = path.resolve(projectRoot);
  let current = path.dirname(absTarget);
  while (true) {
    const isRoot = current === resolvedRoot;
    try {
      const ancLstat = await lstat(current);
      if (ancLstat.isSymbolicLink() && !isRoot) {
        const ancReal = await realpath(current);
        if (!isContainedRealPath(realRoot, ancReal, true)) {
          throw new PathEscapeError(
            `Ancestor of ${label} "${originalPath}" resolves outside project root "${realRoot}".`
          );
        }
      } else {
        const ancReal = await realpath(current);
        if (!isContainedRealPath(realRoot, ancReal, true)) {
          throw new PathEscapeError(
            `Ancestor of ${label} "${originalPath}" resolves outside project root "${realRoot}".`
          );
        }
      }
    } catch (err) {
      if (err instanceof PathEscapeError) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new PathEscapeError(
          `Ancestor of ${label} "${originalPath}" contains a symbolic link loop.`
        );
      }
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw err;
      }
    }

    if (isRoot) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return { realRoot, exists: targetStat !== undefined, ...(targetStat ? { targetStat } : {}) };
}

export interface ReadContainedEvidenceFileResult {
  normalizedPath: string;
  content: string;
  sizeBytes: number;
}

/**
 * Strictly read-only, lexical + `realpath`-contained reader for `evidenceBundleFile`
 * and `reportFile` paths. Enforces protected metadata boundaries, symlink/junction
 * rejection, regular-file verification, and maximum byte quota.
 */
export async function readContainedEvidenceFile(
  projectRoot: string,
  rawFilePath: string,
  label: "evidenceBundleFile" | "reportFile" = "evidenceBundleFile"
): Promise<ReadContainedEvidenceFileResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const normalizedPath = normalizeAndContainPath(resolvedRoot, rawFilePath);
  assertAllowedEvidencePath(normalizedPath, label);

  const absTarget = path.resolve(resolvedRoot, normalizedPath);
  const { exists, targetStat } = await assertRealPathContainedForEvidence(
    resolvedRoot,
    absTarget,
    rawFilePath,
    label
  );

  if (!exists || !targetStat) {
    throw new EvidenceFileReadError(
      "FILE_NOT_FOUND",
      `${label} "${normalizedPath}" does not exist inside project root.`
    );
  }
  if (!targetStat.isFile()) {
    throw new EvidenceFileReadError(
      "NOT_A_REGULAR_FILE",
      `${label} "${normalizedPath}" must be a regular file.`
    );
  }
  if (targetStat.size > MAX_EVIDENCE_FILE_BYTES) {
    throw new EvidenceFileReadError(
      "FILE_TOO_LARGE",
      `${label} "${normalizedPath}" exceeds maximum allowed size (${MAX_EVIDENCE_FILE_BYTES} bytes).`
    );
  }

  try {
    const content = await readFile(absTarget, "utf8");
    return {
      normalizedPath,
      content,
      sizeBytes: targetStat.size,
    };
  } catch (err) {
    throw new EvidenceFileReadError(
      "READ_FAILED",
      `Failed to read ${label} "${normalizedPath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Writes a serialized evidence bundle atomically to a strictly project-root-contained
 * output path (typically `.pev/reports/<name>.json`). Never overwrites `.pev/daemon.json`,
 * `.pev/journal/...`, `.git/...`, symlinks, or paths outside `projectRoot`.
 */
export async function writeContainedEvidenceBundleFile(
  projectRoot: string,
  rawOutPath: string,
  serializedJson: string
): Promise<string> {
  const resolvedRoot = path.resolve(projectRoot);
  const normalizedPath = normalizeAndContainPath(resolvedRoot, rawOutPath);
  assertAllowedEvidencePath(normalizedPath, "out");

  const absTarget = path.resolve(resolvedRoot, normalizedPath);
  await assertRealPathContainedForEvidence(
    resolvedRoot,
    absTarget,
    rawOutPath,
    "out"
  );

  const dir = path.dirname(absTarget);
  await mkdir(dir, { recursive: true });
  await assertRealPathContainedForEvidence(
    resolvedRoot,
    absTarget,
    rawOutPath,
    "out"
  );

  const tmpPath = path.join(
    dir,
    `.${path.basename(absTarget)}.pev-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`
  );
  try {
    await writeFile(tmpPath, serializedJson, "utf8");
    await rename(tmpPath, absTarget);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  return normalizedPath;
}

async function discoverPackableProjectFiles(
  projectRoot: string,
  excludeNormalizedPaths: ReadonlySet<string>
): Promise<string[]> {
  const discovered: string[] = [];

  async function walk(currentAbsDir: string, relPrefix: string): Promise<void> {
    if (discovered.length >= DEFAULT_AUTO_DISCOVER_MAX_FILES) {
      return;
    }
    let entries;
    try {
      entries = await readdir(currentAbsDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (discovered.length >= DEFAULT_AUTO_DISCOVER_MAX_FILES) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const relPath =
        relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = path.join(currentAbsDir, entry.name);

      if (entry.isDirectory()) {
        if (PACK_IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        await walk(absPath, relPath);
      } else if (entry.isFile()) {
        if (excludeNormalizedPaths.has(relPath)) {
          continue;
        }
        try {
          const info = await stat(absPath);
          if (!info.isFile() || info.size > MAX_AUTO_DISCOVER_FILE_BYTES) {
            continue;
          }
          discovered.push(relPath);
        } catch {
          // Skip unreadable files
        }
      }
    }
  }

  await walk(projectRoot, "");
  return discovered.sort((a, b) => a.localeCompare(b));
}

async function readStreamUtf8(
  stream: Readable,
  maxBytes: number = MAX_EVIDENCE_FILE_BYTES
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new EvidenceFileReadError(
        "FILE_TOO_LARGE",
        `stdin report stream exceeded maximum allowed size (${maxBytes} bytes).`
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface PackEvidenceBundleFromDiskOptions {
  projectRoot: string;
  /** Optional explicit list of project-relative POSIX files to bind. Auto-discovers workspace files if omitted. */
  files?: readonly string[];
  source?: ExternalEvidenceSourceKind;
  /** Optional project-relative path to a Vitest JSON report file (read-only, realpath-contained). */
  reportFile?: string;
  /** Optional readable stream (e.g. process.stdin in `vitest --reporter=json | pev report pack --stdin`). */
  stdinStream?: Readable;
  /** Optional raw Vitest JSON string or parsed object. */
  vitestJson?: string | unknown;
  tests?: ExternalTestCaseResult[];
  contractFile?: string;
  contractCheck?: ContractCheckResult;
  startedAt?: string;
  reportedAt?: string;
  /** Optional project-relative output path (e.g. `.pev/reports/bundle.json`). */
  outFile?: string;
  enforceFreshMtime?: boolean;
  mtimeToleranceMs?: number;
  now?: () => string;
}

export type PackEvidenceBundleFromDiskResult =
  | (Extract<PackEvidenceBundleResult, { ok: true }> & {
      outFile?: string;
    })
  | Extract<PackEvidenceBundleResult, { ok: false }>;

/**
 * High-level deterministic read-only evidence packer for CLI (`pev report pack`) and
 * library consumers. NEVER executes shell commands or test runners.
 *
 * When `stdinStream` is supplied (piped alongside an external test command), captures
 * `preRunFileHashes` and `startedAt` immediately at startup BEFORE stdin reaches EOF,
 * then verifies post-EOF hashes & mtimes match atomically.
 */
export async function packEvidenceBundleFromDisk(
  options: PackEvidenceBundleFromDiskOptions
): Promise<PackEvidenceBundleFromDiskResult> {
  const resolvedRoot = path.resolve(options.projectRoot);
  const fs = new NodeFileSystemPort(resolvedRoot);
  const now = options.now ?? (() => new Date().toISOString());

  const excludedFromAuto = new Set<string>();
  if (options.reportFile) {
    try {
      excludedFromAuto.add(normalizeAndContainPath(resolvedRoot, options.reportFile));
    } catch {
      // Caught during readContainedEvidenceFile below
    }
  }
  if (options.outFile) {
    try {
      excludedFromAuto.add(normalizeAndContainPath(resolvedRoot, options.outFile));
    } catch {
      // Caught during writeContainedEvidenceBundleFile below
    }
  }

  let targetFiles: string[];
  if (options.files && options.files.length > 0) {
    targetFiles = [...options.files];
  } else if (
    options.contractFile &&
    !options.reportFile &&
    !options.stdinStream &&
    options.vitestJson === undefined
  ) {
    targetFiles = [options.contractFile];
  } else {
    targetFiles = await discoverPackableProjectFiles(resolvedRoot, excludedFromAuto);
  }

  if (options.contractFile && !targetFiles.includes(options.contractFile)) {
    targetFiles.push(options.contractFile);
  }

  let effectiveVitestJson: string | unknown = options.vitestJson;
  let preRunFileHashes: Record<string, string> | undefined;
  let effectiveStartedAt = options.startedAt;

  if (options.stdinStream) {
    // Capture pre-run file hashes & start time AT PIPELINE START before test runner finishes!
    const pipelineStartIso = now();
    const pipelineStartMs = Date.parse(pipelineStartIso);
    preRunFileHashes = {};
    for (const rawFile of targetFiles) {
      let normalized: string;
      try {
        normalized = fs.normalizeProjectPath(rawFile);
      } catch (err) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          error: err instanceof Error ? err.message : String(err),
        };
      }
      try {
        const content = await fs.readFile(normalized);
        preRunFileHashes[normalized] = sha256(content);
      } catch (err) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          error: `Unable to read file "${normalized}" at pipeline start: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    const rawStdin = await readStreamUtf8(options.stdinStream);
    if (rawStdin.trim().length === 0) {
      return {
        ok: false,
        code: "MALFORMED_VITEST_JSON",
        error: "stdin was empty; expected Vitest --reporter=json output.",
      };
    }
    effectiveVitestJson = rawStdin;
    if (effectiveStartedAt === undefined) {
      // Avoid pipe startup-order races: if Vitest started slightly before the pipe reader,
      // anchor startedAt to the earlier of pipelineStartMs and vitestJson.startTime.
      let earliestMs = pipelineStartMs;
      try {
        const maybeParsed = JSON.parse(rawStdin) as { startTime?: unknown };
        if (
          typeof maybeParsed?.startTime === "number" &&
          Number.isFinite(maybeParsed.startTime) &&
          maybeParsed.startTime > 0 &&
          maybeParsed.startTime < earliestMs
        ) {
          earliestMs = maybeParsed.startTime;
        }
      } catch {
        // Malformed JSON is reported by packEvidenceBundle below
      }
      effectiveStartedAt = new Date(earliestMs).toISOString();
    }
  } else if (options.reportFile) {
    const readRes = await readContainedEvidenceFile(
      resolvedRoot,
      options.reportFile,
      "reportFile"
    );
    effectiveVitestJson = readRes.content;
  }

  const packed = await packEvidenceBundle({
    projectRoot: resolvedRoot,
    fs,
    files: targetFiles,
    ...(options.source !== undefined ? { source: options.source } : {}),
    ...(effectiveVitestJson !== undefined ? { vitestJson: effectiveVitestJson } : {}),
    ...(options.tests !== undefined ? { tests: options.tests } : {}),
    ...(options.contractFile !== undefined
      ? { contractFile: options.contractFile }
      : {}),
    ...(options.contractCheck !== undefined
      ? { contractCheck: options.contractCheck }
      : {}),
    ...(preRunFileHashes !== undefined ? { preRunFileHashes } : {}),
    ...(effectiveStartedAt !== undefined ? { startedAt: effectiveStartedAt } : {}),
    ...(options.reportedAt !== undefined ? { reportedAt: options.reportedAt } : {}),
    ...(options.enforceFreshMtime !== undefined
      ? { enforceFreshMtime: options.enforceFreshMtime }
      : {}),
    ...(options.mtimeToleranceMs !== undefined
      ? { mtimeToleranceMs: options.mtimeToleranceMs }
      : {}),
    now,
  });

  if (!packed.ok) {
    return packed;
  }

  let writtenOutFile: string | undefined;
  if (options.outFile !== undefined) {
    const serialized = `${JSON.stringify(packed.bundle, null, 2)}\n`;
    writtenOutFile = await writeContainedEvidenceBundleFile(
      resolvedRoot,
      options.outFile,
      serialized
    );
  }

  return {
    ...packed,
    ...(writtenOutFile !== undefined ? { outFile: writtenOutFile } : {}),
  };
}
