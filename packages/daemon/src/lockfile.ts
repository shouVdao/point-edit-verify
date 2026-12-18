import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { sha256 } from "@pev/core";
import type { DaemonRegistration } from "@pev/protocol";
import { timingSafeEqualString } from "./security.js";

export const PEV_DIR_NAME = ".pev" as const;
export const DAEMON_LOCKFILE_NAME = "daemon.json" as const;

export type DaemonLockfileErrorCode =
  | "ALREADY_RUNNING"
  | "LOCKFILE_WRITE_FAILED";

export class DaemonLockfileError extends Error {
  readonly code: DaemonLockfileErrorCode;
  readonly existingRegistration?: DaemonRegistration;

  constructor(
    code: DaemonLockfileErrorCode,
    message: string,
    existingRegistration?: DaemonRegistration
  ) {
    super(message);
    this.name = "DaemonLockfileError";
    this.code = code;
    if (existingRegistration !== undefined) {
      this.existingRegistration = existingRegistration;
    }
  }
}

export function getPevDirPath(projectRoot: string): string {
  return path.join(path.resolve(projectRoot), PEV_DIR_NAME);
}

export function getDaemonLockfilePath(projectRoot: string): string {
  return path.join(getPevDirPath(projectRoot), DAEMON_LOCKFILE_NAME);
}

/**
 * Computes a stable, filesystem-safe project identifier derived from the resolved projectRoot.
 */
export function computeProjectId(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  const normalized =
    process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return `proj_${sha256(normalized).slice(0, 16)}`;
}

/**
 * Checks whether a process with the given positive PID is alive.
 * `EPERM` means the process exists under different privileges; `ESRCH` means dead.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isValidPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65_535
  );
}

/**
 * Validates raw parsed JSON against the `DaemonRegistration` protocol contract.
 */
export function parseDaemonRegistration(raw: unknown): DaemonRegistration | null {
  if (!isRecord(raw)) {
    return null;
  }

  const { projectId, projectRoot, pid, startedAt, nonce, port, mcpToken } = raw;
  if (
    !isNonEmptyString(projectId) ||
    !isNonEmptyString(projectRoot) ||
    !isPositiveInteger(pid) ||
    !isNonEmptyString(startedAt) ||
    !isNonEmptyString(nonce) ||
    !isValidPort(port) ||
    !isNonEmptyString(mcpToken)
  ) {
    return null;
  }

  if (/[\r\n]/.test(mcpToken)) {
    return null;
  }

  return {
    projectId,
    projectRoot,
    pid,
    startedAt,
    nonce,
    port,
    mcpToken,
  };
}

/**
 * Reads and validates `.pev/daemon.json` for a project root, returning `null`
 * if missing or malformed.
 */
export async function readDaemonLockfile(
  projectRoot: string
): Promise<DaemonRegistration | null> {
  const lockfilePath = getDaemonLockfilePath(projectRoot);
  try {
    const rawText = await readFile(lockfilePath, "utf8");
    return parseDaemonRegistration(JSON.parse(rawText));
  } catch {
    return null;
  }
}

async function resolveGitInfoExcludePath(
  projectRoot: string
): Promise<string | null> {
  const resolvedRoot = path.resolve(projectRoot);
  const gitEntryPath = path.join(resolvedRoot, ".git");

  let gitStat;
  try {
    gitStat = await stat(gitEntryPath);
  } catch {
    return null;
  }

  if (gitStat.isDirectory()) {
    return path.join(gitEntryPath, "info", "exclude");
  }

  if (gitStat.isFile()) {
    try {
      const content = await readFile(gitEntryPath, "utf8");
      const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(content);
      if (!match || !match[1]) {
        return null;
      }
      const gitDir = path.resolve(resolvedRoot, match[1]);
      // In Git worktrees, info/exclude may live in the common dir.
      try {
        const commondirText = (
          await readFile(path.join(gitDir, "commondir"), "utf8")
        ).trim();
        if (commondirText.length > 0) {
          const commonDir = path.resolve(gitDir, commondirText);
          return path.join(commonDir, "info", "exclude");
        }
      } catch {
        // Not a worktree with commondir; use gitDir directly.
      }
      return path.join(gitDir, "info", "exclude");
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Idempotently appends `.pev/` to `.git/info/exclude` if `.git` exists in
 * `projectRoot` and `.pev/` is not already excluded.
 * Returns `true` if `.git/info/exclude` was updated, `false` otherwise.
 */
export async function ensureGitInfoExclude(
  projectRoot: string
): Promise<boolean> {
  const excludePath = await resolveGitInfoExcludePath(projectRoot);
  if (!excludePath) {
    return false;
  }

  await mkdir(path.dirname(excludePath), { recursive: true });

  let existing = "";
  try {
    existing = await readFile(excludePath, "utf8");
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw error;
    }
  }

  const lines = existing.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === ".pev/" || trimmed === ".pev" || trimmed === "/.pev/" || trimmed === "/.pev") {
      return false;
    }
  }

  const prefix =
    existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
  const nextContent = `${existing}${prefix}.pev/\n`;
  await writeFile(excludePath, nextContent, "utf8");
  return true;
}

export interface AcquireLockfileOptions {
  isProcessAliveImpl?: (pid: number) => boolean;
}

/**
 * Acquires `.pev/daemon.json` with mode `0o600` inside `.pev/` (mode `0o700`).
 * Refuses to overwrite if another live Daemon PID owns the lockfile; replaces stale/dead PIDs.
 * Also idempotently ensures `.pev/` is listed in `.git/info/exclude`.
 */
export async function acquireDaemonLockfile(
  registration: DaemonRegistration,
  options: AcquireLockfileOptions = {}
): Promise<string> {
  const checkAlive = options.isProcessAliveImpl ?? isProcessAlive;
  const projectRoot = path.resolve(registration.projectRoot);
  const pevDir = getPevDirPath(projectRoot);
  const lockfilePath = getDaemonLockfilePath(projectRoot);

  const existing = await readDaemonLockfile(projectRoot);
  if (
    existing &&
    !timingSafeEqualString(existing.nonce, registration.nonce) &&
    checkAlive(existing.pid)
  ) {
    throw new DaemonLockfileError(
      "ALREADY_RUNNING",
      `Refusing to start Point. Edit. Verify. Daemon: another live daemon (PID ${existing.pid}, port ${existing.port}) already owns "${lockfilePath}".`,
      existing
    );
  }

  try {
    await mkdir(pevDir, { recursive: true, mode: 0o700 });
    await chmod(pevDir, 0o700).catch(() => {});

    const tmpPath = path.join(
      pevDir,
      `.${DAEMON_LOCKFILE_NAME}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`
    );

    const payload = `${JSON.stringify(registration, null, 2)}\n`;
    try {
      await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      await chmod(tmpPath, 0o600).catch(() => {});
      await rename(tmpPath, lockfilePath);
      await chmod(lockfilePath, 0o600).catch(() => {});
    } catch (error: unknown) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
  } catch (error: unknown) {
    if (error instanceof DaemonLockfileError) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new DaemonLockfileError(
      "LOCKFILE_WRITE_FAILED",
      `Failed to write daemon lockfile "${lockfilePath}": ${reason}`
    );
  }

  // Best-effort git exclude update so non-git workspaces or read-only .git never block startup.
  await ensureGitInfoExclude(projectRoot).catch(() => false);

  return lockfilePath;
}

/**
 * Removes `.pev/daemon.json` ONLY if the file's `nonce` still matches `expectedNonce`.
 * Returns `true` if removed, `false` if absent or owned by a different Daemon instance.
 */
export async function releaseDaemonLockfile(
  projectRoot: string,
  expectedNonce: string
): Promise<boolean> {
  const lockfilePath = getDaemonLockfilePath(projectRoot);
  const current = await readDaemonLockfile(projectRoot);
  if (!current) {
    return false;
  }

  if (!timingSafeEqualString(current.nonce, expectedNonce)) {
    return false;
  }

  try {
    await rm(lockfilePath, { force: true });
    return true;
  } catch {
    return false;
  }
}
