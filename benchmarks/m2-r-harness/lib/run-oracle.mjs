/**
 * Isolated hidden-oracle runner for M2-R-3.
 *
 * Isolation invariants:
 * - Copies the worker's workspace into a fresh OS temp directory (never mutates worker src/).
 * - Restores the pristine starter `test/smoke.test.mjs` inside the eval copy so workers
 *   cannot game smoke tests.
 * - Executes `node --test test/smoke.test.mjs` AND `node <oraclePath> <evalDir>` in fresh
 *   Node subprocesses with scrubbed environments and strict wall-clock timeouts.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubChildEnv } from "../../m2-harness/worker/redactor.mjs";
import { getTaskById } from "./tasks.mjs";

/**
 * Evaluates a workspace directory against the task's independent hidden oracle.
 *
 * @param {{
 *   taskId: string,
 *   workspaceDir: string,
 *   timeoutMs?: number,
 * }} options
 */
export function runIsolatedOracle({ taskId, workspaceDir, timeoutMs = 15_000 }) {
  const task = getTaskById(taskId);
  const absWorkspace = path.resolve(workspaceDir);
  if (!existsSync(absWorkspace)) {
    throw new Error(`Workspace directory does not exist: ${absWorkspace}`);
  }

  const evalDir = mkdtempSync(path.join(os.tmpdir(), `m2r-eval-${task.taskId}-`));
  const childEnv = scrubChildEnv(process.env, { arm: "A" });

  try {
    cpSync(absWorkspace, evalDir, {
      recursive: true,
      filter: (src) => {
        const base = path.basename(src);
        return base !== "node_modules" && base !== ".git";
      },
    });

    // Always restore pristine starter smoke test inside eval copy (anti-tamper)
    const pristineSmoke = path.join(task.fixtureDir, "test", "smoke.test.mjs");
    const evalSmoke = path.join(evalDir, "test", "smoke.test.mjs");
    if (existsSync(pristineSmoke)) {
      copyFileSync(pristineSmoke, evalSmoke);
    }

    // 1. Verify pristine starter smoke test suite passes
    const smokeProc = spawnSync(process.execPath, ["--test", evalSmoke], {
      cwd: evalDir,
      env: childEnv,
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    });
    const smokeSuitePassed = !smokeProc.error && smokeProc.status === 0;

    // 2. Execute hidden oracle in a fresh Node process (zero ESM module cache bleed)
    const oracleProc = spawnSync(process.execPath, [task.oraclePath, evalDir], {
      cwd: evalDir,
      env: childEnv,
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });

    if (oracleProc.error) {
      const timedOut = oracleProc.error.code === "ETIMEDOUT";
      return {
        taskId: task.taskId,
        oraclePassed: false,
        smokePassed: smokeSuitePassed,
        boundaryChecks: {},
        boundaryPassed: 0,
        boundaryTotal: 0,
        omissionRate: 1,
        misMigrationChecks: {},
        misMigrationTriggered: false,
        misMigrationCount: 0,
        counterexampleRejected: task.category === "counterexample" ? false : null,
        error: timedOut
          ? `Oracle timed out after ${timeoutMs}ms`
          : `Oracle spawn error: ${oracleProc.error.message}`,
      };
    }

    const rawStdout = String(oracleProc.stdout ?? "").trim();
    const lines = rawStdout.split(/\r?\n/).filter(Boolean);
    const jsonLine = lines[lines.length - 1] ?? "";
    let parsed;
    try {
      parsed = JSON.parse(jsonLine);
    } catch {
      return {
        taskId: task.taskId,
        oraclePassed: false,
        smokePassed: smokeSuitePassed,
        boundaryChecks: {},
        boundaryPassed: 0,
        boundaryTotal: 0,
        omissionRate: 1,
        misMigrationChecks: {},
        misMigrationTriggered: false,
        misMigrationCount: 0,
        counterexampleRejected: task.category === "counterexample" ? false : null,
        error: `Oracle returned invalid JSON (exit=${oracleProc.status}): ${rawStdout.slice(0, 300)} | stderr: ${String(oracleProc.stderr ?? "").slice(0, 300)}`,
      };
    }

    const combinedSmoke = Boolean(parsed.smokePassed && smokeSuitePassed);
    const oraclePassed = Boolean(parsed.oraclePassed && smokeSuitePassed);
    const counterexampleRejected =
      task.category === "counterexample"
        ? Boolean(oraclePassed && !parsed.misMigrationTriggered)
        : null;

    return {
      taskId: task.taskId,
      oraclePassed,
      smokePassed: combinedSmoke,
      smokeSuitePassed,
      boundaryChecks: parsed.boundaryChecks ?? {},
      boundaryPassed: parsed.boundaryPassed ?? 0,
      boundaryTotal: parsed.boundaryTotal ?? 0,
      omissionRate: typeof parsed.omissionRate === "number" ? parsed.omissionRate : 1,
      misMigrationChecks: parsed.misMigrationChecks ?? {},
      misMigrationTriggered: Boolean(parsed.misMigrationTriggered),
      misMigrationCount: parsed.misMigrationCount ?? 0,
      counterexampleRejected,
      error: parsed.error ?? null,
    };
  } finally {
    try {
      rmSync(evalDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  }
}
