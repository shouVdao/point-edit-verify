import {
  execFile,
  type ChildProcess,
  type ExecFileException,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GitWorktreeIsolator,
  normalizeAndContainPath,
} from "@pev/core";
import type {
  AgentBackend,
  AgentCapabilities,
  AgentRequest,
  AgentRun,
  L3WorktreeResult,
} from "@pev/protocol";

export interface WorktreeBackendOptions {
  repoRoot: string;
  command: string;
  buildArgs: (request: AgentRequest, worktreePath: string) => string[];
  isolationGatePassed: boolean;
  env?: Record<string, string>;
  worktreeBaseDir?: string;
  backendId?: string;
  supportsToolRestrictions?: boolean;
  supportedVersionRange?: string;
}

export interface CredentialDetectionResult {
  detected: boolean;
  argIndex?: number;
  reason?: string;
}

const CREDENTIAL_FLAG_PATTERNS: readonly RegExp[] = [
  /^(?:[a-z0-9]+[-_])*api[-_]?key$/,
  /^token$/,
  /^(?:auth|access|mcp|bearer|refresh|session|id|api|github|gh|pat|oauth|jwt|private|personal)[-_]?token$/,
  /^(?:[a-z0-9]+[-_])*secret(?:[-_]?key)?$/,
  /^(?:[a-z0-9]+[-_])*(?:password|passwd|passphrase)$/,
  /^(?:authorization|auth[-_]?header|bearer|credentials?)$/,
];

const CREDENTIAL_VALUE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+\S+/i,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/i,
  /(?:^|[^A-Za-z0-9_-])sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{6,}/,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /^(?:[A-Z0-9_]*_)?(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|MCP_TOKEN|SECRET_KEY|CLIENT_SECRET|PASSWORD)=.+$/i,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/i,
];

function isCredentialFlagName(flagName: string): boolean {
  return CREDENTIAL_FLAG_PATTERNS.some((pattern) => pattern.test(flagName));
}

function containsCredentialValue(value: string): boolean {
  return CREDENTIAL_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Inspects CLI argv entries and rejects any flag or value that appears to pass
 * raw credentials, API keys, or bearer tokens via command-line arguments.
 */
export function detectCredentialInArgv(
  args: readonly string[]
): CredentialDetectionResult {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }

    if (arg.startsWith("-")) {
      const withoutDashes = arg.replace(/^-+/, "");
      const eqIndex = withoutDashes.indexOf("=");
      const flagName = (
        eqIndex >= 0 ? withoutDashes.slice(0, eqIndex) : withoutDashes
      ).toLowerCase();

      if (flagName.length > 0 && isCredentialFlagName(flagName)) {
        return {
          detected: true,
          argIndex: index,
          reason: `Refused to spawn agent: CLI argument at index ${index} uses a credential flag ("--${flagName}"). Credentials must never be passed via CLI argv.`,
        };
      }

      if (eqIndex >= 0) {
        const inlineValue = withoutDashes.slice(eqIndex + 1);
        if (containsCredentialValue(inlineValue)) {
          return {
            detected: true,
            argIndex: index,
            reason: `Refused to spawn agent: CLI argument at index ${index} contains an inline credential or token value. Credentials must never be passed via CLI argv.`,
          };
        }
      }
    }

    if (containsCredentialValue(arg)) {
      return {
        detected: true,
        argIndex: index,
        reason: `Refused to spawn agent: CLI argument at index ${index} appears to contain a raw credential or token. Credentials must never be passed via CLI argv.`,
      };
    }
  }

  return { detected: false };
}

function sanitizeIdentifier(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned.length > 0 ? cleaned : "run";
}

function runGit(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        shell: false,
        windowsHide: true,
        maxBuffer: 10 * 1024 * 1024,
        ...(signal !== undefined ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || error.message;
          reject(new Error(`git ${args[0] ?? ""} failed: ${detail}`));
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

interface ManagedWorktreeRun {
  runId: string;
  worktreePath: string;
  branchName: string;
  baseCommit?: string;
  worktreeCreated: boolean;
  child?: ChildProcess;
  cancelled: boolean;
  finished: boolean;
  abortController: AbortController;
  terminateChild: () => void;
  done: Promise<{ exitCode: number; summary?: string }>;
}

const DEFAULT_BACKEND_ID = "pev-worktree";
const GATE_CLOSED_SUMMARY =
  "Spawn mode is disabled: Decision Gate 2 (L3 worktree isolation gate) has not passed. Use Pull mode via 'pev mcp' instead.";
const SIGKILL_ESCALATION_MS = 1_500;

/**
 * Optional L3 Git Worktree-isolated AgentBackend (Decision Gate 2).
 *
 * Security & architecture invariants:
 * - Spawn is strictly gated behind `isolationGatePassed === true`.
 * - Rejects any CLI argv containing credentials or tokens before creating worktrees or spawning.
 * - Executes git and agent binaries strictly via `execFile` argument arrays (`shell: false`).
 * - Isolates all agent file writes into a dedicated Git worktree so the main workspace remains untouched.
 */
export class WorktreeIsolatedAgentBackend implements AgentBackend {
  private readonly repoRoot: string;
  private readonly command: string;
  private readonly buildArgs: (
    request: AgentRequest,
    worktreePath: string
  ) => string[];
  private readonly isolationGatePassed: boolean;
  private readonly env?: Record<string, string>;
  private readonly worktreeBaseDir: string;
  private readonly backendId: string;
  private readonly supportsToolRestrictions: boolean;
  private readonly supportedVersionRange?: string;
  private readonly isolator = new GitWorktreeIsolator();
  private readonly runs = new Map<string, ManagedWorktreeRun>();

  constructor(options: WorktreeBackendOptions) {
    if (
      typeof options.repoRoot !== "string" ||
      options.repoRoot.trim().length === 0
    ) {
      throw new Error("WorktreeIsolatedAgentBackend requires a non-empty repoRoot.");
    }
    if (
      typeof options.command !== "string" ||
      options.command.trim().length === 0 ||
      options.command.includes("\0")
    ) {
      throw new Error("WorktreeIsolatedAgentBackend requires a valid command.");
    }

    this.repoRoot = path.resolve(options.repoRoot);
    this.command = options.command;
    this.buildArgs = options.buildArgs;
    this.isolationGatePassed = options.isolationGatePassed === true;
    if (options.env !== undefined) {
      this.env = { ...options.env };
    }
    this.worktreeBaseDir = path.resolve(
      options.worktreeBaseDir ?? path.join(os.tmpdir(), "pev-worktrees")
    );
    this.backendId = options.backendId ?? DEFAULT_BACKEND_ID;
    this.supportsToolRestrictions = options.supportsToolRestrictions ?? false;
    if (options.supportedVersionRange !== undefined) {
      this.supportedVersionRange = options.supportedVersionRange;
    }
  }

  capabilities(): AgentCapabilities {
    return {
      backendId: this.backendId,
      supportsSpawn: this.isolationGatePassed,
      supportsToolRestrictions: this.supportsToolRestrictions,
      ...(this.supportedVersionRange !== undefined
        ? { supportedVersionRange: this.supportedVersionRange }
        : {}),
    };
  }

  getWorktreePath(runId: string): string | undefined {
    return this.runs.get(runId)?.worktreePath;
  }

  start(request: AgentRequest, signal: AbortSignal): AgentRun {
    const safeReq = sanitizeIdentifier(request.requestId);
    const runId = `wt-${safeReq}-${randomUUID().slice(0, 8)}`;

    if (!this.isolationGatePassed) {
      return {
        runId,
        done: Promise.resolve({
          exitCode: 1,
          summary: GATE_CLOSED_SUMMARY,
        }),
      };
    }

    let worktreePath: string;
    try {
      const containedRelative = normalizeAndContainPath(
        this.worktreeBaseDir,
        runId
      );
      worktreePath = path.resolve(this.worktreeBaseDir, containedRelative);
    } catch {
      return {
        runId,
        done: Promise.resolve({
          exitCode: 1,
          summary:
            "Refused to spawn agent: computed worktree path escapes worktreeBaseDir.",
        }),
      };
    }

    if (worktreePath === this.repoRoot) {
      return {
        runId,
        done: Promise.resolve({
          exitCode: 1,
          summary:
            "Refused to spawn agent: computed worktree path must be distinct from repoRoot.",
        }),
      };
    }

    let args: string[];
    try {
      args = this.buildArgs(request, worktreePath);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        runId,
        done: Promise.resolve({
          exitCode: 1,
          summary: `Failed to construct agent CLI arguments: ${detail}`,
        }),
      };
    }

    if (!Array.isArray(args) || args.some((item) => typeof item !== "string")) {
      return {
        runId,
        done: Promise.resolve({
          exitCode: 1,
          summary: "Refused to spawn agent: buildArgs must return an array of strings.",
        }),
      };
    }

    const credentialCheck = detectCredentialInArgv(args);
    if (credentialCheck.detected) {
      return {
        runId,
        done: Promise.resolve({
          exitCode: 1,
          summary:
            credentialCheck.reason ??
            "Refused to spawn agent: credentials must never be passed via CLI argv.",
        }),
      };
    }

    if (signal.aborted) {
      return {
        runId,
        done: Promise.resolve({
          exitCode: 130,
          summary: "Agent run was aborted before execution started.",
        }),
      };
    }

    const branchName = `pev-agent/${runId}`;
    const abortController = new AbortController();

    const managed: ManagedWorktreeRun = {
      runId,
      worktreePath,
      branchName,
      worktreeCreated: false,
      cancelled: false,
      finished: false,
      abortController,
      terminateChild: () => {},
      done: Promise.resolve({ exitCode: 0 }),
    };

    const terminateActiveChild = (): void => {
      const child = managed.child;
      if (!child || child.killed || child.exitCode !== null) {
        return;
      }

      try {
        child.kill("SIGTERM");
      } catch {
        // Process may already have exited.
      }

      const escalationTimer = setTimeout(() => {
        if (child.exitCode === null && !child.killed) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore if already exited.
          }
        }
      }, SIGKILL_ESCALATION_MS);
      escalationTimer.unref?.();

      child.once("exit", () => {
        clearTimeout(escalationTimer);
      });
    };

    managed.terminateChild = terminateActiveChild;

    const onExternalAbort = (): void => {
      managed.cancelled = true;
      managed.abortController.abort();
      terminateActiveChild();
    };
    signal.addEventListener("abort", onExternalAbort, { once: true });

    managed.done = (async (): Promise<{ exitCode: number; summary?: string }> => {
      try {
        const revParse = await runGit(
          this.repoRoot,
          ["rev-parse", "HEAD"],
          managed.abortController.signal
        );
        const baseCommit = revParse.stdout.trim();
        managed.baseCommit = baseCommit;

        if (managed.cancelled || signal.aborted) {
          return {
            exitCode: 130,
            summary: "Agent run was cancelled before worktree creation.",
          };
        }

        await mkdir(this.worktreeBaseDir, { recursive: true });
        await runGit(
          this.repoRoot,
          ["worktree", "add", "-b", branchName, worktreePath, baseCommit],
          managed.abortController.signal
        );
        managed.worktreeCreated = true;

        if (managed.cancelled || signal.aborted) {
          return {
            exitCode: 130,
            summary: "Agent run was cancelled before process spawn.",
          };
        }

        const mergedEnv: NodeJS.ProcessEnv = this.env
          ? { ...process.env, ...this.env }
          : { ...process.env };

        return await new Promise<{ exitCode: number; summary?: string }>(
          (resolve) => {
            const child = execFile(
              this.command,
              [...args],
              {
                cwd: worktreePath,
                env: mergedEnv,
                shell: false,
                windowsHide: true,
                maxBuffer: 10 * 1024 * 1024,
              },
              (error: ExecFileException | null, stdout: string, stderr: string) => {
                if (managed.cancelled || signal.aborted) {
                  resolve({
                    exitCode:
                      typeof child.exitCode === "number" ? child.exitCode : 130,
                    summary: "Agent run was cancelled.",
                  });
                  return;
                }

                if (!error) {
                  const trimmed = stdout.trim();
                  resolve({
                    exitCode: 0,
                    summary:
                      trimmed.length > 0
                        ? trimmed
                        : "Agent completed in isolated worktree. Review diff before merging.",
                  });
                  return;
                }

                const exitCode =
                  typeof error.code === "number"
                    ? error.code
                    : typeof child.exitCode === "number"
                      ? child.exitCode
                      : 1;
                const detail = (stderr || stdout || error.message).trim();
                resolve({
                  exitCode,
                  summary: detail || "Agent process exited with an error.",
                });
              }
            );

            managed.child = child;

            if (managed.cancelled || signal.aborted) {
              terminateActiveChild();
            }
          }
        );
      } catch (error: unknown) {
        if (managed.cancelled || signal.aborted) {
          return {
            exitCode: 130,
            summary: "Agent run was cancelled.",
          };
        }
        const detail = error instanceof Error ? error.message : String(error);
        return {
          exitCode: 1,
          summary: detail,
        };
      } finally {
        managed.finished = true;
        signal.removeEventListener("abort", onExternalAbort);
      }
    })();

    this.runs.set(runId, managed);

    return {
      runId,
      done: managed.done,
    };
  }

  async cancel(runId: string): Promise<void> {
    const managed = this.runs.get(runId);
    if (!managed) {
      return;
    }

    managed.cancelled = true;
    managed.abortController.abort();
    managed.terminateChild();

    await managed.done.then(
      () => undefined,
      () => undefined
    );
  }

  /**
   * Inspects the isolated worktree and main workspace via `@pev/core`'s
   * `GitWorktreeIsolator.inspectIsolation` to produce an L3WorktreeResult covering
   * committed, staged, unstaged, and untracked changes (with `core.quotepath=false`
   * for Unicode filenames) while verifying that the main workspace remains untouched.
   */
  async inspectRun(runId: string): Promise<L3WorktreeResult | null> {
    const managed = this.runs.get(runId);
    if (!managed || !managed.worktreeCreated || !managed.baseCommit) {
      return null;
    }

    return this.isolator.inspectIsolation(
      this.repoRoot,
      managed.worktreePath,
      managed.branchName,
      managed.baseCommit
    );
  }

  /**
   * Cancels any active process for `runId`, removes its isolated Git worktree,
   * prunes Git worktree metadata, and deletes its temporary branch.
   */
  async cleanupRun(runId: string): Promise<void> {
    const managed = this.runs.get(runId);
    if (!managed) {
      return;
    }

    if (!managed.finished) {
      await this.cancel(runId);
    }

    if (!managed.worktreeCreated) {
      this.runs.delete(runId);
      return;
    }

    let removedByGit = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await runGit(this.repoRoot, [
          "worktree",
          "remove",
          "--force",
          managed.worktreePath,
        ]);
        removedByGit = true;
        break;
      } catch {
        if (attempt < 2) {
          await sleep(50);
        }
      }
    }

    if (!removedByGit) {
      try {
        await rm(managed.worktreePath, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      } catch {
        // Best-effort filesystem cleanup.
      }

      try {
        await runGit(this.repoRoot, ["worktree", "prune"]);
      } catch {
        // Best-effort metadata prune.
      }
    }

    try {
      await runGit(this.repoRoot, ["branch", "-D", managed.branchName]);
    } catch {
      // Branch may never have been created or already deleted.
    }

    this.runs.delete(runId);
  }
}
