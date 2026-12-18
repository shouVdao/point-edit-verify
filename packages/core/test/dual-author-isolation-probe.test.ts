import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  EditTransactionEngine,
  GitWorktreeIsolator,
  InMemoryFileSystemPort,
  InMemoryJournalStore,
  L2WorkspaceSnapshotManager,
  OxcSyntaxValidator,
  sha256,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    windowsHide: true,
  });
  return stdout.trim();
}

async function createTempGitRepo(
  initialFiles: Record<string, string>
): Promise<{ repoRoot: string; baseCommit: string }> {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "pev-probe3-repo-"));
  tempDirs.push(repoRoot);

  await runGit(repoRoot, ["init"]);
  await runGit(repoRoot, ["config", "user.name", "Point. Edit. Verify. Probe"]);
  await runGit(repoRoot, ["config", "user.email", "probe@pev.local"]);
  // Disable GPG signing in case host git config enables commit.gpgsign globally
  await runGit(repoRoot, ["config", "commit.gpgsign", "false"]);

  for (const [relPath, content] of Object.entries(initialFiles)) {
    const absPath = path.join(repoRoot, relPath);
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, content, "utf8");
  }

  await runGit(repoRoot, ["add", "."]);
  await runGit(repoRoot, ["commit", "-m", "T0 initial state A"]);
  const baseCommit = await runGit(repoRoot, ["rev-parse", "HEAD"]);

  return { repoRoot, baseCommit };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Probe 3: Dual-Author Concurrency (T0:A -> T1:B -> T2:C -> T3:D) & L3 Git Worktree Isolation", () => {
  it("proves naive final-hash rollback corrupts user edit C in a shared directory, while L1 refuses on CONCURRENT_MODIFICATION_CONFLICT", async () => {
    // Timeline in a shared writable directory:
    // T0: A (initial committed code)
    // T1: Agent writes B (replaces p-2 -> p-4)
    // T2: User edits in IDE producing C (adds important business logic comment/handler)
    // T3: Agent writes D on top of C (replaces p-4 -> p-6)
    const stateA = 'export const Card = () => <div className="p-2">Title</div>;\n';
    const stateB = 'export const Card = () => <div className="p-4">Title</div>;\n';
    const stateC = [
      "// USER IDE EDIT (T2): critical checkout fix — must NEVER be lost!",
      'export const Card = () => <div className="p-4">Title</div>;',
      "",
    ].join("\n");
    const stateD = [
      "// USER IDE EDIT (T2): critical checkout fix — must NEVER be lost!",
      'export const Card = () => <div className="p-6">Title</div>;',
      "",
    ].join("\n");

    const fs = new InMemoryFileSystemPort("/shared-workspace", {
      "src/Card.tsx": stateA,
    });
    const journal = new InMemoryJournalStore();
    const engine = new EditTransactionEngine({
      fs,
      journal,
      syntaxValidator: new OxcSyntaxValidator(),
    });
    const l2Snapshots = new L2WorkspaceSnapshotManager();

    // Capture T0 baseline snapshot before the run
    await l2Snapshots.capture("t0-before-agent", ["src/Card.tsx"], fs);

    // T1: L1 deterministic edit A -> B
    const p2Start = stateA.indexOf("p-2");
    const t1Applied = await engine.apply({
      changeId: "chg-t1",
      anchorId: "src/Card.tsx#div",
      file: "src/Card.tsx",
      baseFileHash: sha256(stateA),
      targetRange: [p2Start, p2Start + 3],
      expectedText: "p-2",
      replacement: "p-4",
      operation: "replace_class_token",
      scope: "instance",
      observedInstances: 1,
      description: "T1 edit p-2 -> p-4",
      createdAt: "2026-12-17T10:00:01.000Z",
    });
    expect(t1Applied.ok).toBe(true);
    expect(await fs.readFile("src/Card.tsx")).toBe(stateB);

    // T2: User concurrently writes C in their IDE
    fs.setFileDirectly("src/Card.tsx", stateC);
    expect(await fs.readFile("src/Card.tsx")).toBe(stateC);

    // T3: Agent writes D on top of C in the same shared directory and records finalHash = sha256(D)
    fs.setFileDirectly("src/Card.tsx", stateD);
    const agentRecordedFinalHash = sha256(stateD);

    // --- Counterexample Proof ---
    // 1. A naive post-run final-hash check compares current disk hash against agent's finalHash(D):
    const currentDisk = await fs.readFile("src/Card.tsx");
    const naiveHashCheckPassed = sha256(currentDisk) === agentRecordedFinalHash;
    // It PASSES even though User's T2 edit C is embedded inside D!
    expect(naiveHashCheckPassed).toBe(true);
    // Therefore, naively rolling back to T0 (stateA) would SILENTLY DESTROY User's T2 edit C!
    expect(stateA).not.toContain("USER IDE EDIT (T2)");
    expect(currentDisk).toContain("USER IDE EDIT (T2)");

    // 2. Point. Edit. Verify. L1 Undo for T1 refuses because disk hash (D) !== T1 afterHash (B):
    const l1Undo = await engine.undo("chg-t1");
    expect(l1Undo.ok).toBe(false);
    if (!l1Undo.ok) {
      expect(l1Undo.code).toBe("CONCURRENT_MODIFICATION_CONFLICT");
      expect(l1Undo.currentHash).toBe(sha256(stateD));
      expect(l1Undo.expectedAfterHash).toBe(sha256(stateB));
    }
    // User's T2 edit C remains intact on disk!
    expect(await fs.readFile("src/Card.tsx")).toContain("USER IDE EDIT (T2)");

    // 3. Point. Edit. Verify. L2 Snapshot refuses blind rollback without explicit overwrite risk acknowledgement:
    const l2Refused = await l2Snapshots.restore("t0-before-agent", fs, {
      acknowledgeOverwriteRisk: false,
    });
    expect(l2Refused.ok).toBe(false);
    if (!l2Refused.ok) {
      expect(l2Refused.code).toBe("RISK_ACKNOWLEDGEMENT_REQUIRED");
    }
    expect(await fs.readFile("src/Card.tsx")).toBe(stateD);
  });

  it("isolates concurrent Agent edits (A -> B -> D) in an L3 Git worktree while preserving User edit C in main workspace untouched", async () => {
    const stateA = 'export const Card = () => <div className="p-2">Title</div>;\n';
    const stateB = 'export const Card = () => <div className="p-4">Title</div>;\n';
    const stateC = [
      "// USER IDE EDIT (T2): main workspace change — MUST stay untouched",
      'export const Card = () => <div className="p-2">User Title</div>;',
      "",
    ].join("\n");
    const stateD = 'export const Card = () => <div className="p-6">Agent Final</div>;\n';

    const { repoRoot, baseCommit } = await createTempGitRepo({
      "src/Card.tsx": stateA,
    });

    const worktreeParent = await mkdtemp(
      path.join(os.tmpdir(), "pev-probe3-wt-")
    );
    tempDirs.push(worktreeParent);
    const worktreeDir = path.join(worktreeParent, "run-probe3");

    const isolator = new GitWorktreeIsolator();
    const created = await isolator.createWorktree(repoRoot, {
      runId: "probe3-dual-author",
      worktreeDir,
    });

    expect(created.baseCommit).toBe(baseCommit);
    expect(created.branchName).toBe("pev/agent-probe3-dual-author");
    expect(created.worktreePath).toBe(path.resolve(worktreeDir));

    try {
      const mainCardPath = path.join(repoRoot, "src", "Card.tsx");
      const wtCardPath = path.join(created.worktreePath, "src", "Card.tsx");
      const wtNewFilePath = path.join(created.worktreePath, "src", "AgentHelper.ts");

      // T1: Agent writes B in isolated worktree (main workspace still untouched!)
      await writeFile(wtCardPath, stateB, "utf8");
      await writeFile(wtNewFilePath, "export const helper = true;\n", "utf8");

      const cleanInspection = await isolator.inspectIsolation(
        repoRoot,
        created.worktreePath,
        created.branchName,
        created.baseCommit
      );
      expect(cleanInspection).toEqual({
        level: "L3",
        worktreePath: created.worktreePath,
        branchName: created.branchName,
        baseCommit: created.baseCommit,
        isolatedFilesChanged: ["src/AgentHelper.ts", "src/Card.tsx"],
        mainWorkspaceUntouched: true,
        mergeRequiresReview: true,
      });

      // T2: User concurrently modifies src/Card.tsx to C in the MAIN workspace
      await writeFile(mainCardPath, stateC, "utf8");

      // T3: Agent writes D in the ISOLATED worktree
      await writeFile(wtCardPath, stateD, "utf8");

      // Verify: main workspace retains User's C completely untouched by Agent's B or D!
      expect(await readFile(mainCardPath, "utf8")).toBe(stateC);
      // Verify: worktree has Agent's D
      expect(await readFile(wtCardPath, "utf8")).toBe(stateD);

      const dualInspection = await isolator.inspectIsolation(
        repoRoot,
        created.worktreePath,
        created.branchName,
        created.baseCommit
      );
      expect(dualInspection.level).toBe("L3");
      expect(dualInspection.isolatedFilesChanged).toEqual([
        "src/AgentHelper.ts",
        "src/Card.tsx",
      ]);
      expect(dualInspection.mergeRequiresReview).toBe(true);
      // Main workspace diverged from baseCommit due to user's T2 edit C -> honestly reported!
      expect(dualInspection.mainWorkspaceUntouched).toBe(false);
    } finally {
      await isolator.removeWorktree(
        repoRoot,
        created.worktreePath,
        created.branchName
      );
    }

    // After removing the isolated worktree & branch, main workspace STILL retains User's C verbatim!
    expect(
      await readFile(path.join(repoRoot, "src", "Card.tsx"), "utf8")
    ).toBe(stateC);
    // Verify worktree branch was cleaned up
    const branches = await runGit(repoRoot, ["branch", "--list", created.branchName]);
    expect(branches).toBe("");
    // Verify worktree list contains only the main repo
    const worktrees = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
    expect(worktrees).not.toContain("run-probe3");
  });

  it("rejects flag-injection runIds/branchNames and refuses removing the main repository root", async () => {
    const { repoRoot } = await createTempGitRepo({ "README.md": "hi\n" });
    const isolator = new GitWorktreeIsolator();

    await expect(
      isolator.createWorktree(repoRoot, { runId: "--orphan" })
    ).rejects.toThrow(/Invalid runId/);
    await expect(
      isolator.createWorktree(repoRoot, { runId: "../escape" })
    ).rejects.toThrow(/Invalid runId/);
    await expect(
      isolator.createWorktree(repoRoot, {
        runId: "valid-run",
        worktreeDir: repoRoot,
      })
    ).rejects.toThrow(/distinct from the main repository root/);
    await expect(
      isolator.removeWorktree(repoRoot, repoRoot)
    ).rejects.toThrow(/Refusing to remove the main repository root/);
    await expect(
      isolator.removeWorktree(repoRoot, path.join(repoRoot, "..", "wt"), "--all")
    ).rejects.toThrow(/Invalid Git branch name/);
  });
});
