#!/usr/bin/env node
// Regenerates acceptance/baseline.json from the frozen S0 tree:
//  - S0-A file hashes (protected baseline)
//  - S0 public test ids / counts measured by a real `vitest run --reporter=json`
//  - hidden test expectations from tasks/T*.json + hidden-tests/ (if present)
// Usage: node benchmarks/m2-harness/acceptance/gen-baseline.mjs [--s0 <dir>] [--keep-temp]
import {
  copyS0Tree,
  DEFAULT_S0,
  hashTree,
  HARNESS_DIR,
  linkDir,
  makeTempDir,
  readJsonSafe,
  relativeTestPath,
  rmQuiet,
  runProcess,
  sha256File,
  SPEC_VERSION,
  toPosix,
  writeJsonAtomic,
} from "./lib.mjs";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const s0 = path.resolve(arg("--s0", DEFAULT_S0));
const keepTemp = args.includes("--keep-temp");
const baselineFile = path.join(HARNESS_DIR, "acceptance", "baseline.json");

const s0Hashes = hashTree(s0, { mode: "s0" });
const tmp = makeTempDir("pev-baseline");
try {
  copyS0Tree(s0, tmp);
  linkDir(path.join(s0, "node_modules"), path.join(tmp, "node_modules"));
  const outJson = path.join(tmp, "vitest-json.json");
  const res = runProcess(
    process.execPath,
    [path.join(s0, "node_modules", "vitest", "vitest.mjs"), "run", "--reporter=json", `--outputFile=${outJson}`],
    { cwd: tmp, env: { CI: "1", TZ: "UTC", NO_COLOR: "1" }, timeoutMs: 300_000 }
  );
  if (res.exitCode !== 0) {
    console.error(res.stdout);
    console.error(res.stderr);
    throw new Error(`S0 public tests failed with exit ${res.exitCode}`);
  }
  const report = JSON.parse(readJsonSafe(outJson).value ? JSON.stringify(readJsonSafe(outJson).value) : "{}");
  const publicTestIds = [];
  const publicTestFiles = {};
  for (const suite of report.testResults ?? []) {
    const rel = relativeTestPath(suite.name, tmp);
    publicTestFiles[rel] = s0Hashes.get(rel) ?? null;
    for (const a of suite.assertionResults ?? []) publicTestIds.push(`${rel}::${a.fullName}`);
  }
  publicTestIds.sort();

  const tasksDir = path.join(HARNESS_DIR, "tasks");
  const hiddenDir = path.join(HARNESS_DIR, "hidden-tests");
  const hidden = {};
  // Preserve frozen hidden testId sets (written by update-baseline-hidden.mjs)
  // when the hidden file sha256 is unchanged, so re-running gen-baseline does
  // not silently downgrade exact testId verification back to count-only.
  const previousBaseline = readJsonSafe(baselineFile).ok ? readJsonSafe(baselineFile).value : null;
  const previousHidden = previousBaseline?.hidden ?? {};
  if (existsSync(tasksDir)) {
    for (const name of readdirSync(tasksDir).sort()) {
      if (!/^T\d+\.json$/.test(name)) continue;
      const task = readJsonSafe(path.join(tasksDir, name)).value;
      if (!task) continue;
      let entries = [];
      if (Array.isArray(task.hiddenTests)) entries = task.hiddenTests;
      else if (task.hiddenTests && typeof task.hiddenTests === "object") entries = [task.hiddenTests];
      const files = [];
      for (const entry of entries) {
        const raw = typeof entry === "string" ? entry : entry?.file ?? entry?.path;
        if (!raw) continue;
        let resolved = null;
        for (const cand of [
          path.join(HARNESS_DIR, raw),
          path.join(hiddenDir, raw),
          path.join(hiddenDir, path.basename(raw)),
          path.join(tasksDir, raw),
        ]) {
          if (existsSync(cand)) {
            resolved = cand;
            break;
          }
        }
        if (resolved) files.push({ file: toPosix(path.relative(HARNESS_DIR, resolved)), sha256: sha256File(resolved) });
      }
      const taskId = task.taskId ?? name.replace(/\.json$/, "");
      hidden[taskId] = { files };
      const prev = previousHidden[taskId];
      const sameFiles =
        prev &&
        Array.isArray(prev.files) &&
        prev.files.length === files.length &&
        prev.files.every((f, i) => f.sha256 === files[i].sha256 && f.file === files[i].file);
      if (sameFiles && Array.isArray(prev.testIds) && prev.testIds.length > 0) {
        hidden[taskId] = { ...prev, files };
      }
    }
  }

  const baseline = {
    format: "pev.m2.acceptance.baseline",
    version: 2,
    specVersion: SPEC_VERSION,
    generatedAt: new Date().toISOString(),
    s0: { path: "benchmarks/midsize-commerce-probe", fileCount: s0Hashes.size },
    s0FileHashes: Object.fromEntries([...s0Hashes.entries()].sort(([a], [b]) => a.localeCompare(b))),
    publicTestCount: publicTestIds.length,
    publicTestIds,
    publicTestFiles,
    hidden,
  };
  writeJsonAtomic(baselineFile, baseline);
  console.log(
    JSON.stringify(
      {
        ok: true,
        baselineFile,
        s0Files: s0Hashes.size,
        publicTestCount: publicTestIds.length,
        publicTestFiles: Object.keys(publicTestFiles).length,
        hiddenTasks: Object.keys(hidden),
      },
      null,
      2
    )
  );
} finally {
  if (!keepTemp) rmQuiet(tmp);
}
