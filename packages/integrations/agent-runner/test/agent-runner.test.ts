import { execFile } from "node:child_process";
import {
  access,
  appendFile,
  cp,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { AgentRequest } from "@pev/protocol";
import {
  PULL_ONLY_SUMMARY,
  PullOnlyAgentBackend,
  WORKSPACE_ISOLATION_REVIEW_NOTE,
  WorktreeIsolatedAgentBackend,
  detectCredentialInArgv,
  validatePermissionClaim,
} from "../src/index.js";

const tempDirs: string[] = [];
let seedRepoPromise: Promise<string> | null = null;
let seedRepoDir: string | null = null;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getSeedGitRepo(): Promise<string> {
  if (!seedRepoPromise) {
    seedRepoPromise = (async () => {
      const container = await mkdtemp(path.join(os.tmpdir(), "pev-wt-seed-"));
      seedRepoDir = container;
      const repoRoot = path.join(container, "repo");
      await mkdir(path.join(repoRoot, "src"), { recursive: true });
      await runGit(repoRoot, ["init"]);
      await appendFile(
        path.join(repoRoot, ".git", "config"),
        [
          "",
          "[user]",
          "\tname = Point. Edit. Verify. Test",
          "\temail = test@pev.local",
          "[core]",
          "\tautocrlf = false",
          "[commit]",
          "\tgpgsign = false",
          "",
        ].join("\n"),
        "utf8"
      );
      await writeFile(
        path.join(repoRoot, "src", "App.tsx"),
        'export function App() {\n  return <button className="p-2">Original</button>;\n}\n',
        "utf8"
      );
      await runGit(repoRoot, ["add", "."]);
      await runGit(repoRoot, ["commit", "-m", "Initial commit"]);
      return repoRoot;
    })();
  }
  return seedRepoPromise;
}

function runGit(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      { cwd, shell: false, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`git ${args.join(" ")} failed: ${stderr || error.message}`));
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

async function createTempGitRepo(): Promise<{
  repoRoot: string;
  worktreeBaseDir: string;
}> {
  const seedRepo = await getSeedGitRepo();
  const container = await makeTempDir("pev-wt-test-");
  const repoRoot = path.join(container, "repo");
  const worktreeBaseDir = path.join(container, "worktrees");
  await cp(seedRepo, repoRoot, { recursive: true });
  return { repoRoot, worktreeBaseDir };
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await access(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for marker file: ${filePath}`);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

afterAll(async () => {
  if (seedRepoDir) {
    await rm(seedRepoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    seedRepoDir = null;
    seedRepoPromise = null;
  }
});

describe("@pev/agent-runner/permissions", () => {
  it("enforces Section 6 honesty rules across all three permission layers", () => {
    // 1. write_audit must NEVER claim pre-execution enforcement
    const dishonestAudit = validatePermissionClaim({
      layer: "write_audit",
      enforcesBeforeExecution: true,
      verifiedByNegativeTest: true,
      description: "Audit modified files",
    });
    expect(dishonestAudit.valid).toBe(false);
    expect(dishonestAudit.reason).toContain("post-hoc");

    const honestAudit = validatePermissionClaim({
      layer: "write_audit",
      enforcesBeforeExecution: false,
      verifiedByNegativeTest: false,
      description: "Flag out-of-scope edits after execution",
    });
    expect(honestAudit.valid).toBe(true);

    // 2. backend_constraint claiming pre-execution enforcement MUST be verified by negative test
    const unverifiedConstraint = validatePermissionClaim({
      layer: "backend_constraint",
      enforcesBeforeExecution: true,
      verifiedByNegativeTest: false,
      description: "CLI restricted tools flag",
    });
    expect(unverifiedConstraint.valid).toBe(false);
    expect(unverifiedConstraint.reason).toContain("verifiedByNegativeTest");

    const verifiedConstraint = validatePermissionClaim({
      layer: "backend_constraint",
      enforcesBeforeExecution: true,
      verifiedByNegativeTest: true,
      description: "CLI read-only tool whitelist verified against v1.2",
    });
    expect(verifiedConstraint.valid).toBe(true);

    const advisoryConstraint = validatePermissionClaim({
      layer: "backend_constraint",
      enforcesBeforeExecution: false,
      verifiedByNegativeTest: false,
      description: "Best-effort CLI prompt guidance",
    });
    expect(advisoryConstraint.valid).toBe(true);

    // 3. workspace_isolation always reminds that output requires human diff review before merge
    const isolationClaim = validatePermissionClaim({
      layer: "workspace_isolation",
      enforcesBeforeExecution: true,
      verifiedByNegativeTest: true,
      description: "Isolated Git worktree per agent run",
    });
    expect(isolationClaim.valid).toBe(true);
    expect(isolationClaim.reason).toBe(WORKSPACE_ISOLATION_REVIEW_NOTE);
    expect(isolationClaim.reason?.toLowerCase()).toContain("human diff review");

    // Empty description rejected
    const emptyDesc = validatePermissionClaim({
      layer: "write_audit",
      enforcesBeforeExecution: false,
      verifiedByNegativeTest: false,
      description: "   ",
    });
    expect(emptyDesc.valid).toBe(false);
  });
});

describe("@pev/agent-runner/pull-backend", () => {
  it("reports Pull-only capabilities, returns guidance on start(), and safely no-ops cancel()", async () => {
    const backend = new PullOnlyAgentBackend();
    expect(backend.capabilities()).toEqual({
      backendId: "pev-pull-only",
      supportsSpawn: false,
      supportsToolRestrictions: false,
    });

    const controller = new AbortController();
    const run = backend.start(
      {
        requestId: "req-1",
        prompt: "Refactor navbar",
        anchorIds: ["src/App.tsx::nav#0"],
        workDir: "/tmp/project",
      },
      controller.signal
    );

    expect(run.runId).toContain("req-1");
    expect(await run.done).toEqual({
      exitCode: 1,
      summary: PULL_ONLY_SUMMARY,
    });

    await expect(backend.cancel(run.runId)).resolves.toBeUndefined();
    await expect(backend.cancel("unknown-run")).resolves.toBeUndefined();
  });
});

describe("@pev/agent-runner/worktree-backend", () => {
  it("detects raw credentials and credential flags in CLI argv without false positives on normal flags", () => {
    expect(detectCredentialInArgv(["--api-key", "abc"]).detected).toBe(true);
    expect(detectCredentialInArgv(["--api-key=abc"]).detected).toBe(true);
    expect(detectCredentialInArgv(["--token", "xyz"]).detected).toBe(true);
    expect(detectCredentialInArgv(["--mcp-token=xyz"]).detected).toBe(true);
    expect(detectCredentialInArgv(["--prompt", "use sk-ant-api03-secret12345"]).detected).toBe(true);
    expect(detectCredentialInArgv(["-H", "Authorization: Bearer tok_secret_123"]).detected).toBe(true);
    expect(detectCredentialInArgv(["--url", "https://alice:hunter2@git.example.com/repo"]).detected).toBe(true);
    expect(detectCredentialInArgv(["OPENAI_API_KEY=something"]).detected).toBe(true);

    // Legitimate flags must NOT be falsely rejected
    expect(
      detectCredentialInArgv([
        "-p",
        "Update padding on button",
        "--max-tokens",
        "2048",
        "--model",
        "claude-sonnet",
        "--output-format",
        "json",
      ]).detected
    ).toBe(false);
  });

  it("refuses spawn cleanly when Decision Gate 2 (isolationGatePassed) is false", async () => {
    const { repoRoot, worktreeBaseDir } = await createTempGitRepo();
    let buildArgsCalled = false;

    const backend = new WorktreeIsolatedAgentBackend({
      repoRoot,
      worktreeBaseDir,
      command: process.execPath,
      isolationGatePassed: false,
      buildArgs: () => {
        buildArgsCalled = true;
        return ["-e", "process.exit(0)"];
      },
    });

    expect(backend.capabilities().supportsSpawn).toBe(false);

    const request: AgentRequest = {
      requestId: "gate-closed",
      prompt: "Update button",
      anchorIds: [],
      workDir: repoRoot,
    };
    const run = backend.start(request, new AbortController().signal);
    const result = await run.done;

    expect(buildArgsCalled).toBe(false);
    expect(backend.getWorktreePath(run.runId)).toBeUndefined();
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("Decision Gate 2");
  });

  it("refuses execution when buildArgs includes credentials in argv without creating a worktree or leaking secret", async () => {
    const { repoRoot, worktreeBaseDir } = await createTempGitRepo();
    const secretValue = "sk-proj-superSecretValue999";

    const backend = new WorktreeIsolatedAgentBackend({
      repoRoot,
      worktreeBaseDir,
      command: process.execPath,
      isolationGatePassed: true,
      buildArgs: () => ["--api-key", secretValue, "-e", "process.exit(0)"],
    });

    expect(backend.capabilities().supportsSpawn).toBe(true);

    const run = backend.start(
      {
        requestId: "cred-leak",
        prompt: "Do something",
        anchorIds: [],
        workDir: repoRoot,
      },
      new AbortController().signal
    );

    const result = await run.done;
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("CLI argv");
    expect(result.summary).not.toContain(secretValue);
    expect(backend.getWorktreePath(run.runId)).toBeUndefined();

    // Also test raw Bearer value in a non-credential flag
    const bearerSecret = "tok_bearer_do_not_leak";
    const bearerBackend = new WorktreeIsolatedAgentBackend({
      repoRoot,
      worktreeBaseDir,
      command: process.execPath,
      isolationGatePassed: true,
      buildArgs: () => ["-p", `Bearer ${bearerSecret}`],
    });
    const bearerRun = bearerBackend.start(
      {
        requestId: "bearer-leak",
        prompt: "Do something",
        anchorIds: [],
        workDir: repoRoot,
      },
      new AbortController().signal
    );
    const bearerResult = await bearerRun.done;
    expect(bearerResult.exitCode).toBe(1);
    expect(bearerResult.summary).not.toContain(bearerSecret);
    expect(bearerBackend.getWorktreePath(bearerRun.runId)).toBeUndefined();
  });

  it("spawns agent in an isolated Git worktree so main workspace stays untouched, then cleans up", async () => {
    const { repoRoot, worktreeBaseDir } = await createTempGitRepo();
    const appPathMain = path.join(repoRoot, "src", "App.tsx");
    const originalMainContent = await readFile(appPathMain, "utf8");

    const agentScript = [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const appFile = path.join(process.cwd(), "src", "App.tsx");',
      'const prev = fs.readFileSync(appFile, "utf8");',
      'fs.writeFileSync(appFile, prev.replace("Original", "AgentEditedInWorktree"), "utf8");',
      'fs.writeFileSync(path.join(process.cwd(), "src", "agent-note.txt"), "isolated-change\\n", "utf8");',
      'console.log("worktree edit complete");',
    ].join(" ");

    const backend = new WorktreeIsolatedAgentBackend({
      repoRoot,
      worktreeBaseDir,
      command: process.execPath,
      isolationGatePassed: true,
      buildArgs: () => ["-e", agentScript],
    });

    const run = backend.start(
      {
        requestId: "isolated-edit",
        prompt: "Change button text",
        anchorIds: ["src/App.tsx::button#0"],
        workDir: repoRoot,
      },
      new AbortController().signal
    );

    const worktreePath = backend.getWorktreePath(run.runId);
    expect(worktreePath).toBeDefined();
    expect(worktreePath).not.toBe(repoRoot);

    const outcome = await run.done;
    expect(outcome.exitCode).toBe(0);
    expect(outcome.summary).toContain("worktree edit complete");

    // Worktree contains the agent's edits
    const worktreeAppContent = await readFile(
      path.join(worktreePath!, "src", "App.tsx"),
      "utf8"
    );
    expect(worktreeAppContent).toContain("AgentEditedInWorktree");
    expect(
      await readFile(path.join(worktreePath!, "src", "agent-note.txt"), "utf8")
    ).toBe("isolated-change\n");

    // Main workspace remains completely untouched
    expect(await readFile(appPathMain, "utf8")).toBe(originalMainContent);
    await expect(
      access(path.join(repoRoot, "src", "agent-note.txt"))
    ).rejects.toThrow();

    // L3 inspection reports isolated files and mainWorkspaceUntouched: true
    const inspection = await backend.inspectRun(run.runId);
    expect(inspection).not.toBeNull();
    expect(inspection?.level).toBe("L3");
    expect(inspection?.mainWorkspaceUntouched).toBe(true);
    expect(inspection?.mergeRequiresReview).toBe(true);
    expect(inspection?.isolatedFilesChanged).toContain("src/App.tsx");
    expect(inspection?.isolatedFilesChanged).toContain("src/agent-note.txt");

    // Cleanup removes worktree directory and clears run tracking
    await backend.cleanupRun(run.runId);
    expect(backend.getWorktreePath(run.runId)).toBeUndefined();
    await expect(access(worktreePath!)).rejects.toThrow();
  });

  it("reports committed changes (including Unicode/CJK filenames) and combines deduplicated uncommitted changes in inspectRun()", async () => {
    const { repoRoot, worktreeBaseDir } = await createTempGitRepo();
    const appPathMain = path.join(repoRoot, "src", "App.tsx");
    const originalMainContent = await readFile(appPathMain, "utf8");
    const committedCjkFile = "src/组件按钮.tsx";
    const untrackedCjkFile = "src/未提交笔记.txt";

    const committingAgentScript = [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const { execFileSync } = require("node:child_process");',
      'const cwd = process.cwd();',
      'const appFile = path.join(cwd, "src", "App.tsx");',
      'const prev = fs.readFileSync(appFile, "utf8");',
      'fs.writeFileSync(appFile, prev.replace("Original", "CommittedByAgent"), "utf8");',
      'fs.writeFileSync(path.join(cwd, "src", "组件按钮.tsx"), "export const CjkButton = () => <button>提交</button>;\\n", "utf8");',
      'execFileSync("git", ["add", "src/App.tsx", "src/组件按钮.tsx"], { cwd, windowsHide: true });',
      'execFileSync("git", ["commit", "-m", "Agent isolated commit"], { cwd, windowsHide: true });',
      'console.log("committed in worktree");',
    ].join(" ");

    const backend = new WorktreeIsolatedAgentBackend({
      repoRoot,
      worktreeBaseDir,
      command: process.execPath,
      isolationGatePassed: true,
      buildArgs: () => ["-e", committingAgentScript],
    });

    const run = backend.start(
      {
        requestId: "committed-unicode-edit",
        prompt: "Commit button changes and add CJK component",
        anchorIds: ["src/App.tsx::button#0"],
        workDir: repoRoot,
      },
      new AbortController().signal
    );

    const worktreePath = backend.getWorktreePath(run.runId);
    expect(worktreePath).toBeDefined();

    const outcome = await run.done;
    expect(outcome.exitCode).toBe(0);
    expect(outcome.summary).toContain("committed in worktree");

    // Worktree working tree is completely clean after commit (status --porcelain alone would miss everything)
    const porcelainAfterCommit = await runGit(worktreePath!, [
      "-c",
      "core.quotepath=false",
      "status",
      "--porcelain",
    ]);
    expect(porcelainAfterCommit).toBe("");

    // inspectRun must still report both committed files (with unquoted CJK filename) while main stays untouched
    const committedInspection = await backend.inspectRun(run.runId);
    expect(committedInspection).not.toBeNull();
    expect(committedInspection?.level).toBe("L3");
    expect(committedInspection?.mainWorkspaceUntouched).toBe(true);
    expect(committedInspection?.mergeRequiresReview).toBe(true);
    expect(committedInspection?.isolatedFilesChanged).toEqual([
      "src/App.tsx",
      committedCjkFile,
    ]);

    // Main workspace remains completely untouched
    expect(await readFile(appPathMain, "utf8")).toBe(originalMainContent);
    await expect(
      access(path.join(repoRoot, "src", "组件按钮.tsx"))
    ).rejects.toThrow();

    // Now add an overlapping uncommitted edit + an untracked Unicode file in the worktree
    await writeFile(
      path.join(worktreePath!, "src", "App.tsx"),
      'export function App() {\n  return <button className="p-4">CommittedThenEdited</button>;\n}\n',
      "utf8"
    );
    await writeFile(
      path.join(worktreePath!, "src", "未提交笔记.txt"),
      "follow-up note\n",
      "utf8"
    );

    // inspectRun deduplicates src/App.tsx and returns a sorted list combining committed + uncommitted + untracked files
    const combinedInspection = await backend.inspectRun(run.runId);
    expect(combinedInspection).not.toBeNull();
    expect(combinedInspection?.mainWorkspaceUntouched).toBe(true);
    expect(combinedInspection?.isolatedFilesChanged).toEqual([
      "src/App.tsx",
      untrackedCjkFile,
      committedCjkFile,
    ]);

    // Cleanup removes worktree and clears inspection state
    await backend.cleanupRun(run.runId);
    expect(await backend.inspectRun(run.runId)).toBeNull();
    await expect(access(worktreePath!)).rejects.toThrow();
    expect(await readFile(appPathMain, "utf8")).toBe(originalMainContent);
  });

  it("preserves concurrent user edits in the main workspace during double-author execution and cleanup", async () => {
    const { repoRoot, worktreeBaseDir } = await createTempGitRepo();
    const appPathMain = path.join(repoRoot, "src", "App.tsx");

    // Agent waits for go-ahead file after signaling ready, then writes AgentVersion to src/App.tsx in worktree.
    const agentScript = [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const readyFile = path.join(process.cwd(), ".agent-ready");',
      'const proceedFile = path.join(process.cwd(), ".agent-proceed");',
      'fs.writeFileSync(readyFile, "1", "utf8");',
      'const timer = setInterval(() => {',
      '  if (!fs.existsSync(proceedFile)) return;',
      '  clearInterval(timer);',
      '  const appFile = path.join(process.cwd(), "src", "App.tsx");',
      '  fs.writeFileSync(appFile, "export const App = () => \\"AgentVersion\\";\\n", "utf8");',
      '  process.exit(0);',
      '}, 20);',
    ].join(" ");

    const backend = new WorktreeIsolatedAgentBackend({
      repoRoot,
      worktreeBaseDir,
      command: process.execPath,
      isolationGatePassed: true,
      buildArgs: () => ["-e", agentScript],
    });

    const run = backend.start(
      {
        requestId: "double-author",
        prompt: "Edit App.tsx",
        anchorIds: ["src/App.tsx::button#0"],
        workDir: repoRoot,
      },
      new AbortController().signal
    );

    const wtPath = backend.getWorktreePath(run.runId)!;
    await waitForFile(path.join(wtPath, ".agent-ready"));

    // User concurrently edits the SAME file in the main workspace (T2 in A->B->C->D sequence).
    const userEdit = 'export const App = () => "UserConcurrentEdit";\n';
    await writeFile(appPathMain, userEdit, "utf8");

    // Let agent finish writing its version in its isolated worktree.
    await writeFile(path.join(wtPath, ".agent-proceed"), "1", "utf8");
    const outcome = await run.done;
    expect(outcome.exitCode).toBe(0);

    // Worktree has agent version; main workspace retains user edit untouched!
    expect(await readFile(path.join(wtPath, "src", "App.tsx"), "utf8")).toContain(
      "AgentVersion"
    );
    expect(await readFile(appPathMain, "utf8")).toBe(userEdit);

    // Discarding/cleaning up the agent run NEVER clobbers the user's concurrent main workspace edit.
    await backend.cleanupRun(run.runId);
    expect(await readFile(appPathMain, "utf8")).toBe(userEdit);
  });

  it("terminates a running child process cleanly via cancel(runId)", async () => {
    const { repoRoot, worktreeBaseDir } = await createTempGitRepo();

    const longRunningScript = [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'fs.writeFileSync(path.join(process.cwd(), ".agent-ready"), "1", "utf8");',
      "setInterval(() => {}, 10_000);",
    ].join(" ");

    const backend = new WorktreeIsolatedAgentBackend({
      repoRoot,
      worktreeBaseDir,
      command: process.execPath,
      isolationGatePassed: true,
      buildArgs: () => ["-e", longRunningScript],
    });

    const run1 = backend.start(
      {
        requestId: "cancel-explicit",
        prompt: "Long task 1",
        anchorIds: [],
        workDir: repoRoot,
      },
      new AbortController().signal
    );
    const wt1 = backend.getWorktreePath(run1.runId)!;
    await waitForFile(path.join(wt1, ".agent-ready"));

    await backend.cancel(run1.runId);
    const outcome1 = await run1.done;
    expect(outcome1.exitCode).not.toBe(0);
    expect(outcome1.summary?.toLowerCase()).toContain("cancel");
    await backend.cleanupRun(run1.runId);
    await expect(access(wt1)).rejects.toThrow();
  });

  it("terminates a running child process cleanly via AbortSignal", async () => {
    const { repoRoot, worktreeBaseDir } = await createTempGitRepo();

    const longRunningScript = [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'fs.writeFileSync(path.join(process.cwd(), ".agent-ready"), "1", "utf8");',
      "setInterval(() => {}, 10_000);",
    ].join(" ");

    const backend = new WorktreeIsolatedAgentBackend({
      repoRoot,
      worktreeBaseDir,
      command: process.execPath,
      isolationGatePassed: true,
      buildArgs: () => ["-e", longRunningScript],
    });

    const abortController = new AbortController();
    const run2 = backend.start(
      {
        requestId: "cancel-abort",
        prompt: "Long task 2",
        anchorIds: [],
        workDir: repoRoot,
      },
      abortController.signal
    );
    const wt2 = backend.getWorktreePath(run2.runId)!;
    await waitForFile(path.join(wt2, ".agent-ready"));

    abortController.abort();
    const outcome2 = await run2.done;
    expect(outcome2.exitCode).not.toBe(0);
    expect(outcome2.summary?.toLowerCase()).toContain("cancel");
    await backend.cleanupRun(run2.runId);
    await expect(access(wt2)).rejects.toThrow();
  });
});
