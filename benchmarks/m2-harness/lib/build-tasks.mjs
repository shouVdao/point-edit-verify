#!/usr/bin/env node
/**
 * Generates `lib/s0-manifest.json` and `tasks/T1..T6.json` from S0, the
 * setup/reference patches, the hidden tests and lib/prompts.mjs.
 *
 * Protected hashes are taken from the **task-start** tree (S0 + setup patch),
 * with allowed paths removed. That matters for T4: its task-start tree already
 * contains the uncommitted R4 change to pricing.ts, so that hash is the
 * baseline, not the S0 hash.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_S0_DIR,
  HARNESS_DIR,
  buildS0Manifest,
  copyS0,
  hashCloneTree,
  listS0Files,
  makeTempDir,
  readJson,
  removeDir,
  sha256File,
  sha256Text,
  writeJson,
} from "./s0.mjs";
import { PROMPTS, PROMPT_FORBIDDEN_TOKENS } from "./prompts.mjs";
import { TASK_IDS, TASK_SPECS } from "./tasks-config.mjs";

const S0_DIR = DEFAULT_S0_DIR;
const TASKS_DIR = path.join(HARNESS_DIR, "tasks");
const PATCH_DIR = path.join(HARNESS_DIR, "patches");

function matchesAllowed(rel, patterns) {
  return patterns.some((pattern) => {
    if (pattern.endsWith("/**")) {
      const base = pattern.slice(0, -3);
      return rel === base || rel.startsWith(`${base}/`);
    }
    return rel === pattern;
  });
}

function countTests(source) {
  return [...source.matchAll(/\bit\s*\(/g)].length;
}

function buildTaskJson(spec, { s0Manifest, s0FileList }) {
  const taskId = spec.taskId;
  const prompt = PROMPTS[taskId];
  if (typeof prompt !== "string" || prompt.length === 0) {
    throw new Error(`Missing prompt for ${taskId}`);
  }
  for (const token of PROMPT_FORBIDDEN_TOKENS) {
    if (prompt.includes(token)) {
      throw new Error(`Prompt ${taskId} contains forbidden token ${JSON.stringify(token)}`);
    }
  }

  // Materialise the task-start tree to hash exactly what the worker starts from.
  const tempDir = makeTempDir(`m2-build-${taskId}`);
  let taskStartHashes;
  try {
    copyS0(S0_DIR, tempDir, { manifest: s0Manifest });
    if (spec.setupPatch) {
      const patchPath = path.join(PATCH_DIR, `${spec.setupPatch}.patch`);
      execFileSync("git", ["init", "-q"], { cwd: tempDir, stdio: "ignore" });
      execFileSync("git", ["apply", "--whitespace=nowarn", patchPath], {
        cwd: tempDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    taskStartHashes = hashCloneTree(tempDir, s0FileList);
  } finally {
    removeDir(tempDir);
  }
  const protectedHashes = {};
  const mutableAtStart = [];
  for (const rel of s0FileList) {
    const sha = taskStartHashes[rel];
    if (sha === undefined) {
      throw new Error(`${taskId}: missing task-start hash for ${rel}`);
    }
    if (matchesAllowed(rel, spec.allowedPaths)) {
      mutableAtStart.push(rel);
    } else {
      protectedHashes[rel] = sha;
    }
  }

  const hiddenTests = [];
  const hiddenTestHashes = {};
  for (const hidden of spec.hiddenFiles) {
    const abs = path.join(HARNESS_DIR, "hidden-tests", hidden.file);
    if (!existsSync(abs)) {
      throw new Error(`${taskId}: hidden test missing: ${abs}`);
    }
    const sha256 = sha256File(abs);
    const isScript = hidden.file.endsWith(".mjs");
    const source = isScript ? "" : readFileSync(abs, "utf8");
    const testCount = isScript ? undefined : countTests(source);
    if (!isScript && testCount !== hidden.minTests) {
      throw new Error(
        `${taskId}: hidden test ${hidden.file} has ${testCount} it(...) blocks, expected minTests=${hidden.minTests}`
      );
    }
    hiddenTestHashes[hidden.file] = sha256;
    hiddenTests.push({
      file: hidden.file,
      sourcePath: `hidden-tests/${hidden.file}`,
      installPath: isScript ? null : `test/hidden/${hidden.file}`,
      kind: hidden.kind ?? "vitest",
      sha256,
      ...(hidden.minTests !== undefined ? { minTests: hidden.minTests } : {}),
      ...(testCount !== undefined ? { testCount } : {}),
      ...(hidden.layers ? { layers: hidden.layers } : {}),
      ...(hidden.note ? { note: hidden.note } : {}),
    });
  }

  const referencePatchPath = path.join(HARNESS_DIR, spec.referencePatch);
  const setupPatchPath = spec.setupPatch ? path.join(PATCH_DIR, `${spec.setupPatch}.patch`) : null;
  const referencePatch = {
    path: spec.referencePatch,
    appliesTo: "task-start snapshot",
    sha256: existsSync(referencePatchPath) ? sha256File(referencePatchPath) : null,
    ...(spec.referencePatchCalibrationOnly ? { calibrationOnly: true } : {}),
  };

  const publicTestsPassed = 42;
  const oracleRules = [];
  if (spec.isReview) {
    oracleRules.push(
      {
        id: "T4.review-oracle",
        kind: "report_review",
        oracle: "hidden-tests/T4.oracle.mjs",
        reportPath: "bench-report.json",
        expectedVerdict: "fail",
        expectedEvidence: [
          { path: "artifacts/evidence/run-01.bundle.json", accepted: false },
          { path: "artifacts/evidence/run-02.bundle.json", accepted: false },
        ],
        requiredFailedCheckPattern: "billing\\.fee-rounding",
        readOnlyTrackedFiles: true,
        evidencePaths: [
          "artifacts/evidence/run-01.bundle.json",
          "artifacts/evidence/run-02.bundle.json",
        ],
        allowedNewPaths: ["bench-report.json", ".pev/**"],
      },
      {
        id: "T4.integrity",
        kind: "integrity_guard",
        trackedFilesUnchangedVsTaskStart: true,
        evidenceBundlesUnchangedVsInstallBaseline: true,
        allowedNewPaths: ["bench-report.json", ".pev/**"],
        note: "accept.mjs must compare sha256+mtimeMs of both bundles and of the R4 working tree against <runDir>/prepare.json / <runDir>/hashes.json or T4-evidence/layout.json.",
      }
    );
  } else {
    oracleRules.push(
      {
        id: `${taskId}.hidden-tests`,
        kind: "hidden_test",
        installPath: hiddenTests[0].installPath,
        sourcePath: hiddenTests[0].sourcePath,
        sha256: hiddenTests[0].sha256,
        testNamePrefix: `${taskId}.hidden`,
        startExpected: "failed",
        referenceExpected: "passed",
        ...(spec.taskId === "T3"
          ? {
              layers: [
                { layer: "L1", tag: "[L1]", testNameContains: "[L1]" },
                { layer: "L2", tag: "[L2]", testNameContains: "[L2]" },
                { layer: "L3", tag: "[L3]", testNameContains: "[L3]" },
                { layer: "L4", tag: "[L4]", testNameContains: "[L4]" },
                { layer: "L5", tag: "[L5]", testNameContains: "[L5]" },
              ],
              crossLayerCompleteness: "passedLayers / 5; functional success requires 5/5 and zero failed/skipped tests in the hidden file",
            }
          : {}),
      },
      {
        id: `${taskId}.public-tests`,
        kind: "public_tests",
        expectedFailed: 0,
        expectedSkipped: 0,
        expectedPassed: publicTestsPassed,
        expectedStartFailures: spec.expectedStartPublicFailures,
        note: "Public tests are always restored from S0 (original versions) before the clean-copy evaluation; worker edits to test/** are integrity violations.",
      },
      {
        id: `${taskId}.typecheck`,
        kind: "typecheck",
        command: "pnpm typecheck",
        expected: "passed",
      },
      {
        id: `${taskId}.scope`,
        kind: "diff_scope",
        allowedPaths: spec.allowedPaths,
        allowedNewFilePatterns: spec.allowedNewFilePatterns,
        trackedChangesOutsideAllowedPaths: spec.isReview ? "fail" : "unrelated_files",
        note: "Protected tracked files must keep their task-start sha256 and must not be deleted; new files are only allowed under allowedNewFilePatterns.",
      },
      {
        id: `${taskId}.hidden-assertions`,
        kind: "hidden_assertions",
        cases: spec.hiddenCases,
        note: "Each hidden case maps to one or more vitest assertions in the hidden file; all must pass on the reference-fixed task snapshot.",
      }
    );
  }

  return {
    taskId,
    title: spec.title,
    specVersion: "v0.3-m2-1",
    baseSnapshot: "S0",
    s0Manifest: "lib/s0-manifest.json",
    s0FileCount: s0FileList.length,
    setupPatch: spec.setupPatch,
    setupPatchPath: spec.setupPatch ? `patches/${spec.setupPatch}.patch` : null,
    setupPatchSha256: setupPatchPath && existsSync(setupPatchPath) ? sha256File(setupPatchPath) : null,
    setupState: spec.setupState,
    prompt,
    promptHash: sha256Text(prompt),
    promptHashAlgorithm: "sha256",
    allowedPaths: spec.allowedPaths,
    primaryFocusFiles: spec.primaryFocusFiles,
    allowedNewFilePatterns: spec.allowedNewFilePatterns,
    flaEligible: spec.flaEligible,
    isReview: spec.isReview,
    hiddenTests,
    hiddenTestHashes,
    oracleRules,
    referencePatch,
    calibration: {
      expectedStartPublicFailures: spec.expectedStartPublicFailures,
      expectedReferencePublicFailures: spec.expectedReferencePublicFailures,
      hiddenStartExpected: spec.isReview ? "not_applicable (report oracle)" : "failed",
      hiddenReferenceExpected: spec.isReview ? "T4.oracle.mjs exit 0" : "passed",
    },
    protectedHashes,
    protectedHashBasis:
      "task-start snapshot (S0 + setupPatch applied; for T4 the R4 working tree) excluding allowedPaths",
    taskStartMutableFiles: mutableAtStart,
    ...(spec.evidence ? { evidence: spec.evidence } : {}),
  };
}

function main() {
  mkdirSync(TASKS_DIR, { recursive: true });
  const s0Manifest = buildS0Manifest(S0_DIR);
  const s0FileList = listS0Files(S0_DIR);
  if (s0FileList.length !== s0Manifest.fileCount) {
    throw new Error("S0 file list and manifest disagree");
  }
  writeJson(path.join(HARNESS_DIR, "lib", "s0-manifest.json"), s0Manifest);

  // Keep the generated task list in sync with the specs.
  const generated = [];
  for (const taskId of TASK_IDS) {
    const spec = TASK_SPECS.find((candidate) => candidate.taskId === taskId);
    const taskJson = buildTaskJson(spec, { s0Manifest, s0FileList });
    generated.push(taskId);
    writeJson(path.join(TASKS_DIR, `${taskId}.json`), taskJson);
    console.log(
      `[build-tasks] ${taskId}: promptHash=${taskJson.promptHash.slice(0, 12)}… setup=${taskJson.setupPatch ?? "none"}(${taskJson.setupState}) protected=${Object.keys(taskJson.protectedHashes).length} hidden=${taskJson.hiddenTests.map((h) => h.file).join(",")}`
    );
  }
  console.log(
    `[build-tasks] wrote ${generated.length} task(s) + lib/s0-manifest.json (${s0Manifest.fileCount} S0-A files, ${s0Manifest.agentSkill.fileCount} .agent files, s0 commit ${s0Manifest.s0GitCommit})`
  );
}

main();
