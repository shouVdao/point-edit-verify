/**
 * Safe isolated workspace setup & cleanup for the symbol-routing A/B worker pilot.
 *
 * - Reuses `benchmarks/m2-harness/prepare-run.mjs --arm A` so every task T1..T6
 *   starts from the exact canonical M2 task snapshot (S0 + D2/R4/R5/D6 setup
 *   patch + T4 evidence bundles) without Arm B Vite/daemon overlays.
 * - Links `node_modules` via Windows junction / POSIX symlink without mutating S0.
 * - `safeRemoveDirWithJunctionCheck` unlinks any `node_modules` junction/symlink
 *   BEFORE calling `rmSync`, guaranteeing S0's `node_modules` is never touched.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets, scrubChildEnv } from "../../../m2-harness/worker/redactor.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PILOT_DIR = path.resolve(THIS_DIR, "..");
export const PROBE_DIR = path.resolve(PILOT_DIR, "..");
export const REPO_ROOT = path.resolve(PROBE_DIR, "../..");
export const DEFAULT_S0_DIR = path.join(REPO_ROOT, "benchmarks", "midsize-commerce-probe");
export const M2_HARNESS_DIR = path.join(REPO_ROOT, "benchmarks", "m2-harness");
export const PREPARE_SCRIPT = path.join(M2_HARNESS_DIR, "prepare-run.mjs");
export const ACCEPT_SCRIPT = path.join(M2_HARNESS_DIR, "acceptance", "accept.mjs");

/**
 * Safely removes a directory tree that may contain a Windows junction or POSIX
 * symlink at `node_modules` (or `<dir>/repo/node_modules`) without ever
 * traversing into or mutating S0.
 *
 * @param {string} targetDir
 * @param {{ protectedS0Dir?: string }} [opts]
 */
export function safeRemoveDirWithJunctionCheck(targetDir, { protectedS0Dir = DEFAULT_S0_DIR } = {}) {
  const absTarget = path.resolve(targetDir);
  const absS0 = path.resolve(protectedS0Dir);
  const absRoot = path.resolve(REPO_ROOT);

  if (absTarget === path.parse(absTarget).root) {
    throw new Error(`Refusing to remove filesystem root: ${absTarget}`);
  }
  if (absTarget === absS0 || absS0.startsWith(absTarget + path.sep)) {
    throw new Error(`Refusing to remove directory containing S0: ${absTarget}`);
  }
  if (absTarget === absRoot || absRoot.startsWith(absTarget + path.sep)) {
    throw new Error(`Refusing to remove directory containing repo root: ${absTarget}`);
  }
  if (!existsSync(absTarget)) return { removed: false, unlinkedJunctions: [] };

  const unlinkedJunctions = [];
  const candidateLinks = [
    path.join(absTarget, "node_modules"),
    path.join(absTarget, "repo", "node_modules"),
  ];
  for (const linkPath of candidateLinks) {
    if (!existsSync(linkPath)) continue;
    try {
      const st = lstatSync(linkPath);
      if (st.isSymbolicLink()) {
        try {
          unlinkSync(linkPath);
        } catch {
          rmdirSync(linkPath);
        }
        unlinkedJunctions.push(linkPath);
      }
    } catch {
      // ignore if already gone
    }
  }

  rmSync(absTarget, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return { removed: true, unlinkedJunctions };
}

/**
 * Prepares a clean, isolated task-start clone at `<runDir>/repo` using the
 * frozen M2 `prepare-run.mjs --arm A` pipeline.
 *
 * @param {{
 *   taskId: string,
 *   runDir: string,
 *   s0Dir?: string,
 *   force?: boolean,
 *   extraSecrets?: string[],
 * }} options
 */
export function prepareIsolatedTaskWorkspace(options) {
  const taskId = String(options.taskId ?? "").toUpperCase();
  const runDir = path.resolve(options.runDir);
  const s0Dir = path.resolve(options.s0Dir ?? DEFAULT_S0_DIR);
  const cloneDir = path.join(runDir, "repo");
  const logsDir = path.join(runDir, "logs");
  const extraSecrets = options.extraSecrets ?? [];

  if (options.force && existsSync(cloneDir)) {
    safeRemoveDirWithJunctionCheck(cloneDir, { protectedS0Dir: s0Dir });
  }
  mkdirSync(logsDir, { recursive: true });

  const args = [
    PREPARE_SCRIPT,
    "--task", taskId,
    "--arm", "A",
    "--run-dir", runDir,
    "--s0", s0Dir,
    "--node-modules", "junction",
    "--json",
  ];
  if (options.force) args.push("--force");

  const startMs = Date.now();
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env: scrubChildEnv(process.env, { arm: "A" }),
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  const elapsedMs = Math.max(0, Date.now() - startMs);
  const stdout = redactSecrets(res.stdout ?? "", extraSecrets);
  const stderr = redactSecrets(res.stderr ?? "", extraSecrets);
  writeFileSync(path.join(logsDir, "prepare.log"), `${stdout}\n${stderr}`.trim() + "\n", "utf8");

  if (res.status !== 0 || !existsSync(path.join(cloneDir, "package.json"))) {
    throw new Error(
      `prepare-run.mjs failed for ${taskId} (exit=${res.status}): ${(stderr || stdout).slice(0, 800)}`
    );
  }

  return {
    ok: true,
    taskId,
    runDir,
    cloneDir,
    s0Dir,
    elapsedMs,
  };
}
