import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { L3WorktreeResult } from "@pev/protocol";

const execFileAsync = promisify(execFile);

const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SAFE_COMMIT_REF = /^[A-Za-z0-9._/-]+$/;

export interface CreateWorktreeOptions {
  runId: string;
  worktreeDir?: string;
}

export interface CreatedWorktree {
  worktreePath: string;
  branchName: string;
  baseCommit: string;
}

function assertValidRunId(runId: string): void {
  if (
    !SAFE_RUN_ID.test(runId) ||
    runId.includes("..") ||
    runId.endsWith(".lock")
  ) {
    throw new Error(
      `Invalid runId "${runId}" for Git worktree isolation (must be alphanumeric/._- and not start with "-").`
    );
  }
}

function assertValidBranchName(branchName: string): void {
  if (
    !SAFE_BRANCH_NAME.test(branchName) ||
    branchName.includes("..") ||
    branchName.includes("//") ||
    branchName.endsWith("/") ||
    branchName.endsWith(".lock")
  ) {
    throw new Error(`Invalid Git branch name "${branchName}".`);
  }
}

function assertValidCommitRef(ref: string): void {
  if (!SAFE_COMMIT_REF.test(ref) || ref.startsWith("-") || ref.includes("..")) {
    throw new Error(`Invalid Git commit ref "${ref}".`);
  }
}

function parseLineList(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replaceAll("\\", "/"));
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    shell: false,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

/**
 * L3 Git Worktree Isolator.
 * Executes external agents in an isolated Git worktree so the main workspace
 * working tree is never shared as a writable directory.
 * Always invokes Git via execFile argument arrays (never shell interpolation).
 */
export class GitWorktreeIsolator {
  async createWorktree(
    repoRoot: string,
    options: CreateWorktreeOptions
  ): Promise<CreatedWorktree> {
    assertValidRunId(options.runId);

    const resolvedRepoRoot = path.resolve(repoRoot);
    const baseCommit = (
      await runGit(resolvedRepoRoot, ["rev-parse", "HEAD"])
    ).trim();
    assertValidCommitRef(baseCommit);

    const branchName = `pev/agent-${options.runId}`;
    assertValidBranchName(branchName);

    const worktreePath = options.worktreeDir
      ? path.resolve(options.worktreeDir)
      : path.join(
          os.tmpdir(),
          "pev-worktrees",
          `${options.runId}-${randomBytes(4).toString("hex")}`
        );

    if (worktreePath === resolvedRepoRoot) {
      throw new Error(
        "Worktree path must be distinct from the main repository root."
      );
    }

    await mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(resolvedRepoRoot, [
      "worktree",
      "add",
      "-b",
      branchName,
      worktreePath,
      baseCommit,
    ]);

    return {
      worktreePath,
      branchName,
      baseCommit,
    };
  }

  async inspectIsolation(
    repoRoot: string,
    worktreePath: string,
    branchName: string,
    baseCommit: string
  ): Promise<L3WorktreeResult> {
    assertValidBranchName(branchName);
    assertValidCommitRef(baseCommit);

    const resolvedRepoRoot = path.resolve(repoRoot);
    const resolvedWorktreePath = path.resolve(worktreePath);

    const [trackedChangedOut, untrackedOut, mainHeadOut, mainStatusOut] =
      await Promise.all([
        runGit(resolvedWorktreePath, [
          "-c",
          "core.quotepath=false",
          "diff",
          "--name-only",
          "--no-renames",
          baseCommit,
        ]),
        runGit(resolvedWorktreePath, [
          "-c",
          "core.quotepath=false",
          "ls-files",
          "--others",
          "--exclude-standard",
        ]),
        runGit(resolvedRepoRoot, ["rev-parse", "HEAD"]),
        runGit(resolvedRepoRoot, [
          "-c",
          "core.quotepath=false",
          "status",
          "--porcelain",
        ]),
      ]);

    const isolatedFilesChanged = Array.from(
      new Set([
        ...parseLineList(trackedChangedOut),
        ...parseLineList(untrackedOut),
      ])
    ).sort();

    const mainHead = mainHeadOut.trim();
    const mainWorkspaceUntouched =
      resolvedWorktreePath !== resolvedRepoRoot &&
      mainHead === baseCommit &&
      mainStatusOut.trim().length === 0;

    return {
      level: "L3",
      worktreePath: resolvedWorktreePath,
      branchName,
      baseCommit,
      isolatedFilesChanged,
      mainWorkspaceUntouched,
      mergeRequiresReview: true,
    };
  }

  async removeWorktree(
    repoRoot: string,
    worktreePath: string,
    branchName?: string
  ): Promise<void> {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const resolvedWorktreePath = path.resolve(worktreePath);

    if (resolvedWorktreePath === resolvedRepoRoot) {
      throw new Error("Refusing to remove the main repository root as a worktree.");
    }

    if (branchName !== undefined) {
      assertValidBranchName(branchName);
    }

    try {
      await runGit(resolvedRepoRoot, [
        "worktree",
        "remove",
        "--force",
        resolvedWorktreePath,
      ]);
    } catch {
      await rm(resolvedWorktreePath, { recursive: true, force: true }).catch(
        () => {}
      );
      await runGit(resolvedRepoRoot, ["worktree", "prune"]).catch(() => {});
    }

    await rm(resolvedWorktreePath, { recursive: true, force: true }).catch(
      () => {}
    );
    await runGit(resolvedRepoRoot, ["worktree", "prune"]).catch(() => {});

    if (branchName !== undefined) {
      try {
        await runGit(resolvedRepoRoot, ["branch", "-D", branchName]);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes("not found")) {
          throw err;
        }
      }
    }
  }
}
