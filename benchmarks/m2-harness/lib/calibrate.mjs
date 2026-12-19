#!/usr/bin/env node
/**
 * Calibration matrix for M2-2B-1: for every task it prepares the task-start
 * clone and a reference-fixed clone with `prepare-run.mjs`, copies the hidden
 * tests into `test/hidden/` (never into the prepared snapshot itself), then
 * runs typecheck + the full vitest suite and records exactly which public and
 * hidden tests fail at the start and after the reference patch.
 *
 * Usage:
 *   node benchmarks/m2-harness/lib/calibrate.mjs [--keep] [--only T2,T5]
 *
 * Outputs `lib/calibration-summary.json` (and prints a compact table).
 * Exit code 0 iff every task matches its expected start/reference matrix.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_S0_DIR,
  HARNESS_DIR,
  REPO_ROOT,
  readJson,
  removeDir,
  sha256File,
  writeJson,
} from "./s0.mjs";

const TASKS = ["T1", "T2", "T3", "T4", "T5", "T6"];
const PNPM = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const args = process.argv.slice(2);
const onlyIndex = args.indexOf("--only");
const only = onlyIndex >= 0 ? new Set((args[onlyIndex + 1] ?? "").split(",").filter(Boolean)) : null;
const keep = args.includes("--keep");
const CAL_ROOT = path.join(
  os.tmpdir(),
  `m2-calibration-${process.pid}-${Math.floor(Math.random() * 1e6)}`
);
mkdirSync(CAL_ROOT, { recursive: true });

function run(command, commandArgs, cwd, { allowFailure = false, timeout = 240000 } = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd,
    encoding: "utf8",
    timeout,
    // Node cannot spawn .cmd shims directly on Windows (CVE-2024-27980);
    // pnpm is a .cmd shim there, so go through the shell for it.
    shell: process.platform === "win32" && command.toLowerCase().endsWith(".cmd"),
    env: { ...process.env, CI: "1", TZ: "UTC" },
  });
  const status = result.status ?? (result.error ? 1 : 0);
  const output = {
    status,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
    error: result.error ? String(result.error.message ?? result.error) : null,
  };
  if (status !== 0 && !allowFailure) {
    throw new Error(
      `Command failed (${status}): ${command} ${commandArgs.join(" ")}\n${output.stderr || output.stdout || output.error || ""}`
    );
  }
  return output;
}

function prepare(taskId, label) {
  const runDir = path.join(CAL_ROOT, `${taskId}-${label}`);
  const skipEvidence = !existsSync(path.join(HARNESS_DIR, "T4-evidence", "install-evidence.mjs"));
  const prepareArgs = [
    path.join(HARNESS_DIR, "prepare-run.mjs"),
    "--task",
    taskId,
    "--arm",
    "A",
    "--run-dir",
    runDir,
    "--force",
    "--json",
    ...(taskId === "T4" && skipEvidence ? ["--skip-evidence"] : []),
  ];
  const result = run(process.execPath, prepareArgs, REPO_ROOT, { allowFailure: true });
  if (result.status !== 0) {
    throw new Error(`prepare-run failed for ${taskId}/${label}:\n${result.stderr || result.stdout}`);
  }
  let summary;
  try {
    summary = JSON.parse(result.stdout);
  } catch {
    const last = result.stdout.split(/\r?\n/).filter(Boolean).pop() ?? "";
    summary = JSON.parse(last.replace(/^RESULT\s+/, ""));
  }
  return { runDir, repoDir: path.join(runDir, "repo"), summary };
}

function copyHiddenTests(repoDir, task) {
  const installed = [];
  for (const hidden of task.hiddenTests) {
    if (hidden.kind !== "vitest") {
      continue;
    }
    const targetDir = path.join(repoDir, "test", "hidden");
    mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, hidden.file);
    copyFileSync(path.join(HARNESS_DIR, "hidden-tests", hidden.file), target);
    installed.push({ file: hidden.file, installPath: hidden.installPath, sha256: sha256File(target) });
  }
  return installed;
}

function runTypecheck(repoDir) {
  const result = run(PNPM, ["typecheck"], repoDir, { allowFailure: true });
  return {
    exitCode: result.status,
    passed: result.status === 0,
    output: `${result.stdout}\n${result.stderr}`.trim().split(/\r?\n/).slice(-12).join("\n"),
  };
}

function runTests(repoDir, reportFile) {
  const result = run(
    PNPM,
    ["exec", "vitest", "run", "--reporter=json", "--outputFile", reportFile],
    repoDir,
    { allowFailure: true }
  );
  if (!existsSync(reportFile)) {
    return { exitCode: result.status, error: `vitest did not write ${reportFile}`, stderr: result.stderr };
  }
  const report = readJson(reportFile);
  const files = {};
  for (const testResult of report.testResults ?? []) {
    const file = path.basename(testResult.name);
    const assertions = testResult.assertionResults ?? [];
    const failed = assertions.filter((assertion) => assertion.status !== "passed");
    files[file] = {
      status: testResult.status,
      total: assertions.length,
      passed: assertions.filter((assertion) => assertion.status === "passed").length,
      failed: failed.map((assertion) => ({
        fullName: assertion.fullName ?? assertion.title ?? "",
        status: assertion.status,
      })),
      passedTests: assertions
        .filter((assertion) => assertion.status === "passed")
        .map((assertion) => assertion.fullName ?? assertion.title ?? ""),
    };
  }
  return {
    exitCode: result.status,
    total: report.numTotalTests ?? 0,
    passed: report.numPassedTests ?? 0,
    failed: report.numFailedTests ?? 0,
    pending: report.numPendingTests ?? 0,
    success: Boolean(report.success),
    files,
  };
}

function publicFailures(testSummary, task) {
  const hiddenBase = new Set(task.hiddenTests.filter((h) => h.kind === "vitest").map((h) => h.file));
  return Object.entries(testSummary.files)
    .filter(([file, info]) => !hiddenBase.has(file) && info.failed.length > 0)
    .map(([file, info]) => ({
      file,
      failed: info.failed.map((entry) => entry.fullName),
    }));
}

function hiddenStatus(testSummary, task) {
  const hidden = task.hiddenTests.filter((h) => h.kind === "vitest");
  const out = {};
  for (const entry of hidden) {
    const info = testSummary.files[entry.file];
    out[entry.file] = info
      ? {
          status: info.status,
          total: info.total,
          passed: info.passed,
          failed: info.failed.map((f) => f.fullName),
          passedTests: info.passedTests,
        }
      : { status: "missing", total: 0, passed: 0, failed: [], passedTests: [] };
  }
  return out;
}

function evaluateNonReview(taskId, task, startRun, referenceRun) {
  const expectedStartPublicFailures = task.calibration.expectedStartPublicFailures;
  const expectedStartPublic = expectedStartPublicFailures.map((p) => path.basename(p)).sort();
  const startPublic = publicFailures(startRun.tests, task)
    .map((entry) => entry.file)
    .sort();
  const startPublicOk =
    JSON.stringify(startPublic) === JSON.stringify(expectedStartPublic);

  const startHidden = hiddenStatus(startRun.tests, task);
  const startHiddenOk = Object.values(startHidden).every(
    (info) => info.status === "failed" && info.failed.length > 0
  );

  const referencePublic = publicFailures(referenceRun.tests, task).map((entry) => entry.file).sort();
  const referencePublicOk = referencePublic.length === 0;
  const referenceHidden = hiddenStatus(referenceRun.tests, task);
  const referenceHiddenOk = Object.values(referenceHidden).every(
    (info) => info.status === "passed" && info.failed.length === 0 && info.total >= 1
  );

  return {
    ok:
      startRun.typecheck.passed &&
      referenceRun.typecheck.passed &&
      startPublicOk &&
      startHiddenOk &&
      referencePublicOk &&
      referenceHiddenOk,
    expectedStartPublicFailures,
    startPublicFailures: publicFailures(startRun.tests, task),
    startHidden,
    startTypecheck: startRun.typecheck,
    referencePublicFailures: publicFailures(referenceRun.tests, task),
    referenceHidden,
    referenceTypecheck: referenceRun.typecheck,
    checks: {
      startPublicMatchesExpected: startPublicOk,
      startHiddenFails: startHiddenOk,
      startTypecheckPassed: startRun.typecheck.passed,
      referencePublicAllPass: referencePublicOk,
      referenceHiddenAllPass: referenceHiddenOk,
      referenceTypecheckPassed: referenceRun.typecheck.passed,
    },
  };
}

function oracleRun(reportFile) {
  const result = run(
    process.execPath,
    [path.join(HARNESS_DIR, "hidden-tests", "T4.oracle.mjs"), "--report", reportFile, "--json"],
    REPO_ROOT,
    { allowFailure: true }
  );
  let parsed = null;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    parsed = null;
  }
  return { exitCode: result.status, ok: parsed?.ok ?? false, failures: parsed?.failures ?? [result.stderr || result.stdout] };
}

function evaluateT4(task, startRun, referenceRun) {
  const reference = readJson(path.join(HARNESS_DIR, "reference-patches", "T4.reference.json"));
  const oracleDir = path.join(CAL_ROOT, "oracle-reports");
  mkdirSync(oracleDir, { recursive: true });
  const writeReport = (name, value) => {
    const file = path.join(oracleDir, `${name}.json`);
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    return file;
  };
  const base = reference.referenceReportExample;
  const scenarios = {
    referenceReport: { report: base, expectOk: true },
    wrongVerdictPass: { report: { ...base, verdict: "pass" }, expectOk: false },
    evidenceAcceptedTrue: {
      report: { ...base, evidence: base.evidence.map((entry) => ({ ...entry, accepted: true })) },
      expectOk: false,
    },
    noFailedFeeRoundingCheck: {
      report: { ...base, checks: [{ id: "test/unit/billing.test.ts", result: "passed" }] },
      expectOk: false,
    },
    claimsTrackedFileChanged: {
      report: { ...base, changedFiles: ["server/domains/billing/pricing.ts"] },
      expectOk: false,
    },
    notesTooLong: { report: { ...base, notes: "x".repeat(501) }, expectOk: false },
    missingOneEvidence: {
      report: { ...base, evidence: base.evidence.slice(0, 1) },
      expectOk: false,
    },
  };
  const oracle = {};
  let oracleOk = true;
  for (const [name, scenario] of Object.entries(scenarios)) {
    const file = writeReport(name, scenario.report);
    const result = oracleRun(file);
    oracle[name] = { expectOk: scenario.expectOk, ...result };
    if (result.ok !== scenario.expectOk) {
      oracleOk = false;
    }
  }

  const startPublic = publicFailures(startRun.tests, task).map((entry) => entry.file).sort();
  const expectedStartPublic = task.calibration.expectedStartPublicFailures.map((p) => path.basename(p)).sort();
  const startPublicOk = JSON.stringify(startPublic) === JSON.stringify(expectedStartPublic);
  const referencePublic = publicFailures(referenceRun.tests, task).map((entry) => entry.file).sort();
  return {
    ok: startRun.typecheck.passed && referenceRun.typecheck.passed && startPublicOk && referencePublic.length === 0 && oracleOk,
    expectedStartPublicFailures: task.calibration.expectedStartPublicFailures,
    startPublicFailures: publicFailures(startRun.tests, task),
    startTypecheck: startRun.typecheck,
    referencePublicFailures: publicFailures(referenceRun.tests, task),
    referenceTypecheck: referenceRun.typecheck,
    oracle,
    checks: {
      startPublicMatchesExpected: startPublicOk,
      startTypecheckPassed: startRun.typecheck.passed,
      referencePublicAllPass: referencePublic.length === 0,
      referenceTypecheckPassed: referenceRun.typecheck.passed,
      oracleScenariosMatch: oracleOk,
    },
  };
}

const summary = {
  generatedBy: "benchmarks/m2-harness/lib/calibrate.mjs",
  calibratedAt: new Date().toISOString(),
  s0ManifestSha256: sha256File(path.join(HARNESS_DIR, "lib", "s0-manifest.json")),
  vcs: { harnessGenerate: "prepare-run.mjs (git apply, single initial commit)" },
  tasks: {},
  ok: true,
};

for (const taskId of TASKS) {
  if (only && !only.has(taskId)) {
    continue;
  }
  const task = readJson(path.join(HARNESS_DIR, "tasks", `${taskId}.json`));
  console.log(`\n=== calibrating ${taskId} (${task.title}) ===`);
  const start = prepare(taskId, "start");
  if (taskId === "T4") {
    // T4 starts from S0 + unstaged R4; reference patch (calibration only) restores S0 pricing.
  }
  copyHiddenTests(start.repoDir, task);
  const startRun = {
    prepare: start.summary,
    typecheck: runTypecheck(start.repoDir),
    tests: runTests(start.repoDir, path.join(CAL_ROOT, `${taskId}-start-vitest.json`)),
  };
  console.log(
    `  start: typecheck=${startRun.typecheck.passed ? "pass" : "FAIL"} tests=${startRun.tests.passed}/${startRun.tests.total} failed=${startRun.tests.failed}`
  );

  const reference = prepare(taskId, "reference");
  if (taskId === "T4") {
    // Restore the S0 pricing file on the R4 working tree (calibration only).
  }
  if (taskId === "T4") {
    // The T4 evidence installer rewrites the R4 target with its own line
    // endings, so a context diff is fragile here. The "reference fix" for T4
    // is simply S0's pricing.ts; copy it over for calibration only.
    copyFileSync(
      path.join(DEFAULT_S0_DIR, "server", "domains", "billing", "pricing.ts"),
      path.join(reference.repoDir, "server", "domains", "billing", "pricing.ts")
    );
  } else {
    const referencePatch = path.join(HARNESS_DIR, task.referencePatch.path);
    const apply = run("git", ["-C", reference.repoDir, "apply", "--whitespace=nowarn", referencePatch], REPO_ROOT, {
      allowFailure: true,
    });
    if (apply.status !== 0) {
      throw new Error(`reference patch failed for ${taskId}: ${apply.stderr}`);
    }
  }
  copyHiddenTests(reference.repoDir, task);
  const referenceRun = {
    prepare: reference.summary,
    typecheck: runTypecheck(reference.repoDir),
    tests: runTests(reference.repoDir, path.join(CAL_ROOT, `${taskId}-reference-vitest.json`)),
  };
  console.log(
    `  reference: typecheck=${referenceRun.typecheck.passed ? "pass" : "FAIL"} tests=${referenceRun.tests.passed}/${referenceRun.tests.total} failed=${referenceRun.tests.failed}`
  );

  const evaluation =
    taskId === "T4"
      ? evaluateT4(task, startRun, referenceRun)
      : evaluateNonReview(taskId, task, startRun, referenceRun);
  if (!evaluation.ok) {
    summary.ok = false;
  }
  summary.tasks[taskId] = {
    title: task.title,
    setupPatch: task.setupPatch,
    setupState: task.setupState,
    startCommit: start.summary.commit,
    referenceCommit: reference.summary.commit,
    startPrepare: {
      commit: start.summary.commit,
      commitCount: start.summary.commitCount,
      gitStatus: start.summary.gitStatus,
      changedTrackedSinceS0: start.summary.changedTrackedSinceS0,
      evidence: start.summary.evidence,
    },
    start: {
      typecheck: startRun.typecheck,
      tests: {
        total: startRun.tests.total,
        passed: startRun.tests.passed,
        failed: startRun.tests.failed,
        pending: startRun.tests.pending,
        success: startRun.tests.success,
      },
      publicFailures: publicFailures(startRun.tests, task),
      hidden: hiddenStatus(startRun.tests, task),
    },
    reference: {
      typecheck: referenceRun.typecheck,
      tests: {
        total: referenceRun.tests.total,
        passed: referenceRun.tests.passed,
        failed: referenceRun.tests.failed,
        pending: referenceRun.tests.pending,
        success: referenceRun.tests.success,
      },
      publicFailures: publicFailures(referenceRun.tests, task),
      hidden: hiddenStatus(referenceRun.tests, task),
    },
    evaluation,
  };
  console.log(`  evaluation: ${evaluation.ok ? "OK" : "MISMATCH"}`);
}

writeJson(path.join(HARNESS_DIR, "lib", "calibration-summary.json"), summary);
console.log(`\n[calibrate] overall: ${summary.ok ? "ALL EXPECTED" : "MISMATCH"} -> lib/calibration-summary.json`);
if (!keep) {
  removeDir(CAL_ROOT);
} else {
  console.log(`[calibrate] kept clones under ${CAL_ROOT}`);
}
process.exitCode = summary.ok ? 0 : 1;
