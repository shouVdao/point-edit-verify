#!/usr/bin/env node
// After `calibrate.mjs`, freeze the observed hidden testId sets (and their
// sha256 from tasks/T*.json) into acceptance/baseline.json so subsequent
// accept.mjs runs verify hidden testIds by exact set, not just by count.
//
//   node benchmarks/m2-harness/acceptance/update-baseline-hidden.mjs
import { existsSync } from "node:fs";
import path from "node:path";
import {
  HARNESS_DIR,
  readJsonSafe,
  sha256File,
  toPosix,
  writeJsonAtomic,
} from "./lib.mjs";

const baselineFile = path.join(HARNESS_DIR, "acceptance", "baseline.json");
const base = readJsonSafe(baselineFile);
if (!base.ok) {
  console.error(`baseline.json unreadable: ${baselineFile}`);
  process.exit(1);
}
const baseline = base.value;
baseline.hidden ??= {};
const calRoot = path.join(HARNESS_DIR, "acceptance", "calibration");
const report = { updated: [], warnings: [] };

for (const taskId of ["T1", "T2", "T3", "T5", "T6"]) {
  const taskFile = path.join(HARNESS_DIR, "tasks", `${taskId}.json`);
  const refAccFile = path.join(calRoot, `${taskId}-reference`, "acceptance.json");
  if (!existsSync(taskFile) || !existsSync(refAccFile)) {
    report.warnings.push(`${taskId}: task JSON or reference acceptance.json missing; skipped`);
    continue;
  }
  const task = readJsonSafe(taskFile).value;
  const acc = readJsonSafe(refAccFile).value;
  if (!acc || acc.taskId !== taskId || acc.taskSuccess !== true) {
    report.warnings.push(`${taskId}: reference calibration is not taskSuccess=true; skipped`);
    continue;
  }
  const hiddenIds = acc.tests?.hiddenIds ?? [];
  if (hiddenIds.length === 0) {
    report.warnings.push(`${taskId}: reference run recorded no hidden testIds; skipped`);
    continue;
  }
  const files = [];
  for (const h of task.hiddenTests ?? []) {
    if (h.kind && h.kind !== "vitest") continue;
    const source = path.join(HARNESS_DIR, h.sourcePath ?? `hidden-tests/${h.file}`);
    if (!existsSync(source)) {
      report.warnings.push(`${taskId}: hidden source missing ${source}`);
      continue;
    }
    files.push({
      file: toPosix(path.relative(HARNESS_DIR, source)),
      basename: path.basename(source),
      sha256: sha256File(source),
      declaredSha256: h.sha256 ?? null,
    });
  }
  baseline.hidden[taskId] = {
    files,
    testIds: [...hiddenIds].sort(),
    total: hiddenIds.length,
    frozenFrom: toPosix(path.relative(HARNESS_DIR, refAccFile)),
    frozenAt: new Date().toISOString(),
  };
  report.updated.push({ taskId, hiddenTotal: hiddenIds.length, files: files.map((f) => f.basename) });
}
baseline.updatedAt = new Date().toISOString();
baseline.hiddenFrozenNote =
  "testIds were frozen from the P0 reference calibration run (hidden-tests are immutable harness files; any change invalidates preregistration hashes and requires a full recalibration).";
writeJsonAtomic(baselineFile, baseline);
console.log(JSON.stringify({ ok: true, baselineFile, ...report }, null, 2));
