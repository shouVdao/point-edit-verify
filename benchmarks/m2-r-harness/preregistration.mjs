#!/usr/bin/env node
/**
 * Preregistration generator & integrity verifier for PEV v0.3 M2-R-3.
 *
 * Freezes SHA-256 hashes of:
 * - Every fixture file under `fixtures/**`
 * - Every hidden oracle file under `oracles/*.oracle.mjs`
 * - Every neutral task prompt (`MR-A1..MR-C3`) + neutrality verification
 * - Every candidate Reference Skill file in `docs/reference-skills/*.md`
 * - Every harness script (`worker.mjs`, `run-experiment.mjs`, `analyze.mjs`, `preregistration.mjs`, `lib/*.mjs`)
 * - Sample matrix & frozen M2-R exit gate rules (G1, G2, G3, Hard Gate Verdict, v04_1_triggered=false note).
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REPO_ROOT, loadReferenceCatalog } from "./lib/reference-catalog.mjs";
import {
  APPLICABLE_TASK_IDS,
  COUNTEREXAMPLE_TASK_IDS,
  TASKS,
  assertNeutralPrompt,
  sha256Text,
} from "./lib/tasks.mjs";
import { NEUTRAL_BASE_SYSTEM_PROMPT } from "./worker.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS_DIR = THIS_DIR;
export const DEFAULT_PREREG_PATH = path.join(HARNESS_DIR, "preregistration.json");

function toPosix(p) {
  return String(p ?? "").replace(/\\/g, "/");
}

function sha256File(absPath) {
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

function walkRelativeFiles(baseDir) {
  const results = [];
  if (!existsSync(baseDir)) return results;
  const visit = (abs, relPrefix) => {
    const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        visit(full, rel);
      } else if (entry.isFile()) {
        results.push({ rel: toPosix(rel), abs: full });
      }
    }
  };
  visit(baseDir, "");
  return results;
}

export const FROZEN_M2_R_EXIT_GATES = Object.freeze({
  minEffectiveCompletionRate: 0.95,
  minValidRunsPerArmPooled: 6,
  maxSecretLeaks: 0,
  tokenOverheadMaxRatio: 2.0,
  rules: {
    G1_applicable_omission_reduction:
      "On Applicable tasks (MR-A1..A3), Arm C achieves strictly lower mean boundary omission rate than Arm A (omission_C < omission_A) AND oracle pass rate >= Arm A (pass_applicable_C >= pass_applicable_A).",
    G2_counterexample_mismigration_control:
      "On Counterexample tasks (MR-C1..C3), Arm C achieves strictly lower mis-migration rate than Arm B (misMigration_C < misMigration_B; or if misMigration_B == 0, misMigration_C == 0 AND oraclePass_C >= oraclePass_B) AND misMigration_C <= misMigration_A (never worse than no-reference).",
    G3_overall_net_effectiveness_and_bounded_cost:
      "Across all 6 tasks, Arm C achieves strictly higher overall oracle pass rate than Arm A (pass_C > pass_A) with median total API tokens <= 2.0x Arm A (exact ratio always reported).",
  },
  verdictSemantics: {
    PASS: "G1, G2, and G3 all pass pooled, secretLeaks == 0, effectiveCompletionRate >= 0.95, and validRunsPerArm >= 6.",
    FAIL: "Valid completion >= 0.95, secretLeaks == 0, validRunsPerArm >= 6, and at least one of G1/G2/G3 fails.",
    INCONCLUSIVE: "Underpowered (<6 valid runs per arm), effectiveCompletionRate < 0.95, infra-aborted, or invalidated by secret leaks.",
  },
  governanceNote: {
    v04_1_triggered: false,
    reason:
      "Unlocking v0.4 (V04-1 reference-map, 3-layer routing, and drift detection) requires BOTH M2 AND M2-R exit gates to PASS. Because M2 formal scored FAIL, v04_1_triggered remains false regardless of M2-R-3 outcome.",
  },
});

/**
 * Builds the complete preregistration manifest object from current workspace files.
 */
export function buildPreregistrationManifest() {
  // Verify neutral base system prompt and every task prompt
  assertNeutralPrompt("NEUTRAL_BASE_SYSTEM_PROMPT", NEUTRAL_BASE_SYSTEM_PROMPT);
  for (const t of TASKS) {
    assertNeutralPrompt(`Task ${t.taskId}`, t.prompt);
  }

  // 1. Fixture file hashes
  const fixturesRoot = path.join(HARNESS_DIR, "fixtures");
  const fixtureHashes = {};
  for (const f of walkRelativeFiles(fixturesRoot)) {
    fixtureHashes[`fixtures/${f.rel}`] = sha256File(f.abs);
  }

  // 2. Oracle file hashes
  const oraclesRoot = path.join(HARNESS_DIR, "oracles");
  const oracleHashes = {};
  for (const f of walkRelativeFiles(oraclesRoot)) {
    if (f.rel.endsWith(".oracle.mjs")) {
      oracleHashes[`oracles/${f.rel}`] = sha256File(f.abs);
    }
  }

  // 3. Task prompt hashes
  const taskPrompts = {};
  for (const t of TASKS) {
    taskPrompts[t.taskId] = {
      category: t.category,
      title: t.title,
      candidateRefIds: [...t.candidateRefIds],
      promptSha256: sha256Text(t.prompt),
      promptBytes: Buffer.byteLength(t.prompt, "utf8"),
    };
  }

  // 4. Reference skill file hashes
  const catalog = loadReferenceCatalog({ forceReload: true });
  const referenceSkillHashes = {};
  for (const [id, item] of catalog.entries()) {
    referenceSkillHashes[id] = {
      refCode: item.refCode,
      relPath: item.relPath,
      status: item.status,
      authority: item.authority,
      bytes: item.bytes,
      estTokens: item.estTokens,
      sha256: item.sha256,
    };
  }

  // 5. Harness script hashes
  const scriptRelPaths = [
    "worker.mjs",
    "run-experiment.mjs",
    "analyze.mjs",
    "preregistration.mjs",
    "lib/reference-catalog.mjs",
    "lib/tasks.mjs",
    "lib/run-oracle.mjs",
    "lib/diff-utils.mjs",
  ];
  const harnessScriptHashes = {};
  for (const rel of scriptRelPaths) {
    const abs = path.join(HARNESS_DIR, rel);
    if (existsSync(abs)) {
      harnessScriptHashes[rel] = sha256File(abs);
    }
  }

  return {
    format: "pev.m2r.preregistration",
    version: 1,
    experiment: "M2-R-3 Reference Skill 3-Arm Empirical Evaluation",
    generatedAt: new Date().toISOString(),
    arms: [
      { code: "A", name: "no_ref", description: "Neutral system + task prompt + 6 workspace tools; zero reference skills." },
      {
        code: "B",
        name: "ref_on_demand",
        description: "Identical base + Layer 1 candidate summary table + read_reference_skill({ id }); no mandatory gate.",
      },
      {
        code: "C",
        name: "ref_counterexample_gate",
        description:
          "Identical to Arm B + explicit counterexample-rejection protocol requiring schema-valid applicability-check.json before editing src/.",
      },
    ],
    sampleMatrix: {
      applicableTasks: [...APPLICABLE_TASK_IDS],
      counterexampleTasks: [...COUNTEREXAMPLE_TASK_IDS],
      totalTasks: TASKS.length,
      armsCount: 3,
      runsPerTierPerReplicate: TASKS.length * 3,
      recommendedFormalReplicatesPerTier: 2,
      recommendedRunsPerTier: TASKS.length * 3 * 2,
    },
    neutralBaseSystemPromptSha256: sha256Text(NEUTRAL_BASE_SYSTEM_PROMPT),
    taskPrompts,
    referenceSkillHashes,
    fixtureHashes,
    oracleHashes,
    harnessScriptHashes,
    exitGates: FROZEN_M2_R_EXIT_GATES,
  };
}

/**
 * Verifies an existing `preregistration.json` against the current files on disk.
 */
export function verifyPreregistration(preregPath = DEFAULT_PREREG_PATH) {
  const absPrereg = path.resolve(preregPath);
  if (!existsSync(absPrereg)) {
    return { ok: false, exists: false, mismatches: [`Preregistration file not found: ${absPrereg}`] };
  }
  const frozen = JSON.parse(readFileSync(absPrereg, "utf8"));
  const current = buildPreregistrationManifest();
  const mismatches = [];

  const checkMap = (section, frozenMap, currentMap) => {
    for (const [k, v] of Object.entries(frozenMap ?? {})) {
      const cur = currentMap?.[k];
      const expectedHash = typeof v === "string" ? v : v?.sha256 ?? v?.promptSha256;
      const actualHash = typeof cur === "string" ? cur : cur?.sha256 ?? cur?.promptSha256;
      if (expectedHash !== actualHash) {
        mismatches.push(`${section}:${k} hash mismatch (frozen=${expectedHash}, current=${actualHash})`);
      }
    }
  };

  if (frozen.neutralBaseSystemPromptSha256 !== current.neutralBaseSystemPromptSha256) {
    mismatches.push("neutralBaseSystemPromptSha256 mismatch");
  }
  checkMap("taskPrompts", frozen.taskPrompts, current.taskPrompts);
  checkMap("referenceSkillHashes", frozen.referenceSkillHashes, current.referenceSkillHashes);
  checkMap("fixtureHashes", frozen.fixtureHashes, current.fixtureHashes);
  checkMap("oracleHashes", frozen.oracleHashes, current.oracleHashes);
  checkMap("harnessScriptHashes", frozen.harnessScriptHashes, current.harnessScriptHashes);

  return {
    ok: mismatches.length === 0,
    exists: true,
    checkedAt: new Date().toISOString(),
    preregPath: path.relative(REPO_ROOT, absPrereg).replace(/\\/g, "/"),
    mismatches,
  };
}

export function generatePreregistrationFile(outPath = DEFAULT_PREREG_PATH) {
  const manifest = buildPreregistrationManifest();
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  if (args.includes("--verify")) {
    const res = verifyPreregistration(DEFAULT_PREREG_PATH);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exit(res.ok ? 0 : 1);
  }
  const manifest = generatePreregistrationFile(DEFAULT_PREREG_PATH);
  process.stdout.write(
    `${JSON.stringify(
      {
        written: DEFAULT_PREREG_PATH,
        fixtureFilesHashed: Object.keys(manifest.fixtureHashes).length,
        oracleFilesHashed: Object.keys(manifest.oracleHashes).length,
        referenceSkillsHashed: Object.keys(manifest.referenceSkillHashes).length,
        harnessScriptsHashed: Object.keys(manifest.harnessScriptHashes).length,
        tasksHashed: Object.keys(manifest.taskPrompts).length,
        v04_1_triggered: manifest.exitGates.governanceNote.v04_1_triggered,
      },
      null,
      2
    )}\n`
  );
}
