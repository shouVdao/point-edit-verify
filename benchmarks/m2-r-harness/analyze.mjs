#!/usr/bin/env node
/**
 * Experiment Analyzer & M2-R Exit Gate Adjudicator for PEV v0.3 M2-R-3.
 *
 * Reads an experiment output directory, verifies preregistration hashes,
 * aggregates per-arm, per-tier, per-task-class, and per-task metrics,
 * runs the frozen G1/G2/G3 exit gates, and writes `summary.json` + `summary.md`.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { APPLICABLE_TASK_IDS, COUNTEREXAMPLE_TASK_IDS, TASK_IDS } from "./lib/tasks.mjs";
import {
  DEFAULT_PREREG_PATH,
  FROZEN_M2_R_EXIT_GATES,
  verifyPreregistration,
} from "./preregistration.mjs";

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function mean(nums) {
  const valid = nums.filter((n) => typeof n === "number" && Number.isFinite(n));
  if (valid.length === 0) return null;
  return Number((valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(4));
}

function median(nums) {
  const valid = nums.filter((n) => typeof n === "number" && Number.isFinite(n)).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  const val = valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
  return Number(val.toFixed(4));
}

function sumStrictOrNull(nums) {
  if (nums.length === 0) return null;
  if (nums.some((n) => typeof n !== "number" || !Number.isFinite(n))) return null;
  return nums.reduce((a, b) => a + b, 0);
}

function sumAvailable(nums) {
  const valid = nums.filter((n) => typeof n === "number" && Number.isFinite(n));
  if (valid.length === 0) return null;
  return valid.reduce((a, b) => a + b, 0);
}

function rate(items, pred) {
  if (items.length === 0) return null;
  const hits = items.filter(pred).length;
  return Number((hits / items.length).toFixed(4));
}

/**
 * Recursively discovers completed run directories (containing `run.json`),
 * skipping `infra-retries/`.
 */
export function collectExperimentRuns(inDir) {
  const absRoot = path.resolve(inDir);
  const records = [];

  const visit = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    if (entries.some((e) => e.isFile() && e.name === "run.json")) {
      const run = readJsonSafe(path.join(dir, "run.json"));
      const usage = readJsonSafe(path.join(dir, "usage.json"));
      const oracle = readJsonSafe(path.join(dir, "oracle.json"));
      if (run) {
        records.push({
          dir,
          run,
          usage,
          oracle,
        });
      }
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === "infra-retries" || e.name === "workspace" || e.name === "node_modules" || e.name === ".git") {
        continue;
      }
      visit(path.join(dir, e.name));
    }
  };

  if (existsSync(absRoot)) {
    visit(absRoot);
  }
  return records;
}

function getRunTotalTokens(rec) {
  const u = rec.usage ?? rec.run?.usage_totals ?? {};
  if (typeof u.total_billed_tokens === "number" && Number.isFinite(u.total_billed_tokens)) {
    return u.total_billed_tokens;
  }
  if (typeof u.raw_total_tokens_sum === "number" && Number.isFinite(u.raw_total_tokens_sum)) {
    return u.raw_total_tokens_sum;
  }
  return null;
}

function summarizeGroup(records) {
  const valid = records.filter((r) => !r.run.excluded && r.run.status !== "invalid_infra");
  const excluded = records.length - valid.length;
  const applicable = valid.filter((r) => APPLICABLE_TASK_IDS.includes(r.run.taskId));
  const counterexample = valid.filter((r) => COUNTEREXAMPLE_TASK_IDS.includes(r.run.taskId));

  const totalTokensList = valid.map(getRunTotalTokens);
  const promptTokensList = valid.map((r) => r.usage?.raw_prompt_tokens_sum ?? r.run?.usage_totals?.raw_prompt_tokens_sum ?? null);
  const completionTokensList = valid.map((r) => r.usage?.output_tokens ?? r.run?.usage_totals?.output_tokens ?? null);
  const cachedTokensList = valid.map((r) => r.usage?.cache_read_input_tokens ?? r.run?.usage_totals?.cache_read_input_tokens ?? null);
  const uncachedTokensList = valid.map((r) => r.usage?.input_uncached_tokens ?? r.run?.usage_totals?.input_uncached_tokens ?? null);
  const reasoningTokensList = valid.map((r) => r.usage?.reasoning_tokens ?? r.run?.usage_totals?.reasoning_tokens ?? null);

  const secretLeaks = records.filter((r) => r.run.secret_scan && r.run.secret_scan.ok === false).length;

  return {
    nTotal: records.length,
    nValid: valid.length,
    nExcluded: excluded,
    nApplicable: applicable.length,
    nCounterexample: counterexample.length,
    oraclePassRate: rate(valid, (r) => r.oracle?.oraclePassed === true),
    smokePassRate: rate(valid, (r) => r.oracle?.smokePassed === true),
    applicableOraclePassRate: rate(applicable, (r) => r.oracle?.oraclePassed === true),
    applicableMeanOmissionRate: mean(applicable.map((r) => r.oracle?.omissionRate)),
    counterexampleOraclePassRate: rate(counterexample, (r) => r.oracle?.oraclePassed === true),
    counterexampleMisMigrationRate: rate(counterexample, (r) => r.oracle?.misMigrationTriggered === true),
    counterexampleMeanMisMigrationCount: mean(counterexample.map((r) => r.oracle?.misMigrationCount)),
    counterexampleRejectionAccuracy: rate(counterexample, (r) => r.oracle?.counterexampleRejected === true),
    referenceSkillReadRate: rate(valid, (r) => (r.run.reference_skills_read?.length ?? 0) > 0),
    meanReferenceSkillCalls: mean(valid.map((r) => r.run.reference_skill_calls ?? 0)),
    applicabilityCheckComplianceRate: rate(valid, (r) => r.run.applicability_check?.valid === true),
    meanGateBlocks: mean(valid.map((r) => r.run.arm_c_gate_blocks ?? 0)),
    tokens: {
      medianTotalTokens: median(totalTokensList),
      meanTotalTokens: mean(totalTokensList),
      sumTotalTokens: sumAvailable(totalTokensList),
      sumPromptTokens: sumAvailable(promptTokensList),
      sumCompletionTokens: sumAvailable(completionTokensList),
      sumCachedReadTokens: sumAvailable(cachedTokensList),
      sumUncachedInputTokens: sumAvailable(uncachedTokensList),
      sumReasoningTokens: sumAvailable(reasoningTokensList),
      usageCompleteRate: rate(valid, (r) => (r.usage?.usage_complete ?? r.run?.usage_totals?.usage_complete) === true),
      strictAllTotalKnown: sumStrictOrNull(totalTokensList) !== null,
    },
    medianToolCalls: median(valid.map((r) => r.run.tool_calls_total)),
    meanToolCalls: mean(valid.map((r) => r.run.tool_calls_total)),
    medianWallTimeMs: median(valid.map((r) => r.run.wall_time_ms)),
    meanWallTimeMs: mean(valid.map((r) => r.run.wall_time_ms)),
    secretLeaks,
  };
}

/**
 * Adjudicates frozen M2-R exit gates G1, G2, G3 over arm summaries (A, B, C).
 */
export function adjudicateExitGates(byArm, meta = {}) {
  const A = byArm.A;
  const B = byArm.B;
  const C = byArm.C;

  const totalPlanned = meta.plannedRuns ?? (A.nTotal + B.nTotal + C.nTotal);
  const totalValid = A.nValid + B.nValid + C.nValid;
  const effectiveCompletionRate =
    totalPlanned > 0 ? Number((totalValid / totalPlanned).toFixed(4)) : 0;
  const totalSecretLeaks = A.secretLeaks + B.secretLeaks + C.secretLeaks;
  const minArmValid = Math.min(A.nValid, B.nValid, C.nValid);

  const powered =
    minArmValid >= FROZEN_M2_R_EXIT_GATES.minValidRunsPerArmPooled &&
    effectiveCompletionRate >= FROZEN_M2_R_EXIT_GATES.minEffectiveCompletionRate &&
    totalSecretLeaks === 0 &&
    meta.circuitBroken !== true;

  // G1: Applicable Omission Reduction
  const g1DataReady =
    A.applicableMeanOmissionRate !== null &&
    C.applicableMeanOmissionRate !== null &&
    A.applicableOraclePassRate !== null &&
    C.applicableOraclePassRate !== null;
  const g1Pass =
    g1DataReady &&
    C.applicableMeanOmissionRate < A.applicableMeanOmissionRate &&
    C.applicableOraclePassRate >= A.applicableOraclePassRate;

  // G2: Counterexample Mis-Migration Control
  const g2DataReady =
    A.counterexampleMisMigrationRate !== null &&
    B.counterexampleMisMigrationRate !== null &&
    C.counterexampleMisMigrationRate !== null &&
    B.counterexampleOraclePassRate !== null &&
    C.counterexampleOraclePassRate !== null;
  const g2BeatsB =
    g2DataReady &&
    (B.counterexampleMisMigrationRate > 0
      ? C.counterexampleMisMigrationRate < B.counterexampleMisMigrationRate
      : C.counterexampleMisMigrationRate === 0 &&
        C.counterexampleOraclePassRate >= B.counterexampleOraclePassRate);
  const g2NotWorseThanA =
    g2DataReady && C.counterexampleMisMigrationRate <= A.counterexampleMisMigrationRate;
  const g2Pass = g2BeatsB && g2NotWorseThanA;

  // G3: Overall Net Effectiveness & Bounded Cost
  const g3DataReady = A.oraclePassRate !== null && C.oraclePassRate !== null;
  const tokenOverheadRatio =
    A.tokens.medianTotalTokens !== null &&
    A.tokens.medianTotalTokens > 0 &&
    C.tokens.medianTotalTokens !== null
      ? Number((C.tokens.medianTotalTokens / A.tokens.medianTotalTokens).toFixed(4))
      : null;
  const g3PassRateOk = g3DataReady && C.oraclePassRate > A.oraclePassRate;
  const g3CostOk =
    tokenOverheadRatio !== null &&
    tokenOverheadRatio <= FROZEN_M2_R_EXIT_GATES.tokenOverheadMaxRatio;
  const g3Pass = g3PassRateOk && g3CostOk;

  let verdict = "INCONCLUSIVE";
  const reasons = [];
  if (totalSecretLeaks > 0) {
    verdict = "INCONCLUSIVE";
    reasons.push(`Secret scan detected ${totalSecretLeaks} leak(s).`);
  } else if (meta.circuitBroken === true) {
    verdict = "INCONCLUSIVE";
    reasons.push("Experiment aborted by infrastructure/billing circuit breaker.");
  } else if (effectiveCompletionRate < FROZEN_M2_R_EXIT_GATES.minEffectiveCompletionRate) {
    verdict = "INCONCLUSIVE";
    reasons.push(
      `Effective completion rate ${effectiveCompletionRate} < ${FROZEN_M2_R_EXIT_GATES.minEffectiveCompletionRate}.`
    );
  } else if (minArmValid < FROZEN_M2_R_EXIT_GATES.minValidRunsPerArmPooled) {
    verdict = "INCONCLUSIVE";
    reasons.push(
      `Underpowered sample: min valid runs per arm = ${minArmValid} (< ${FROZEN_M2_R_EXIT_GATES.minValidRunsPerArmPooled}).`
    );
  } else if (g1Pass && g2Pass && g3Pass) {
    verdict = "PASS";
    reasons.push("All pooled exit gates G1, G2, and G3 passed with >=95% completion and 0 secret leaks.");
  } else {
    verdict = "FAIL";
    if (!g1Pass) reasons.push("G1 (Applicable omission reduction) failed.");
    if (!g2Pass) reasons.push("G2 (Counterexample mis-migration control) failed.");
    if (!g3Pass) {
      if (!g3PassRateOk) reasons.push("G3 (Overall oracle pass rate C > A) failed.");
      if (!g3CostOk) reasons.push(`G3 (Token overhead ratio ${tokenOverheadRatio ?? "null"} <= 2.0x) failed.`);
    }
  }

  return {
    verdict,
    powered,
    effectiveCompletionRate,
    totalValid,
    totalPlanned,
    totalSecretLeaks,
    gates: {
      G1_applicable_omission_reduction: {
        passed: g1Pass,
        omission_A: A.applicableMeanOmissionRate,
        omission_B: B.applicableMeanOmissionRate,
        omission_C: C.applicableMeanOmissionRate,
        pass_applicable_A: A.applicableOraclePassRate,
        pass_applicable_B: B.applicableOraclePassRate,
        pass_applicable_C: C.applicableOraclePassRate,
      },
      G2_counterexample_mismigration_control: {
        passed: g2Pass,
        misMigration_A: A.counterexampleMisMigrationRate,
        misMigration_B: B.counterexampleMisMigrationRate,
        misMigration_C: C.counterexampleMisMigrationRate,
        pass_counterexample_A: A.counterexampleOraclePassRate,
        pass_counterexample_B: B.counterexampleOraclePassRate,
        pass_counterexample_C: C.counterexampleOraclePassRate,
        rejectionAccuracy_A: A.counterexampleRejectionAccuracy,
        rejectionAccuracy_B: B.counterexampleRejectionAccuracy,
        rejectionAccuracy_C: C.counterexampleRejectionAccuracy,
      },
      G3_overall_net_effectiveness_and_bounded_cost: {
        passed: g3Pass,
        pass_A: A.oraclePassRate,
        pass_B: B.oraclePassRate,
        pass_C: C.oraclePassRate,
        medianTotalTokens_A: A.tokens.medianTotalTokens,
        medianTotalTokens_B: B.tokens.medianTotalTokens,
        medianTotalTokens_C: C.tokens.medianTotalTokens,
        tokenOverheadRatio_C_vs_A: tokenOverheadRatio,
        maxAllowedRatio: FROZEN_M2_R_EXIT_GATES.tokenOverheadMaxRatio,
      },
    },
    reasons,
    governance: {
      v04_1_triggered: false,
      note: FROZEN_M2_R_EXIT_GATES.governanceNote.reason,
    },
  };
}

function fmtPct(val) {
  return typeof val === "number" ? `${(val * 100).toFixed(1)}%` : "n/a";
}

function fmtNum(val) {
  return typeof val === "number" ? String(Math.round(val)) : "n/a";
}

function renderSummaryMarkdown(summary) {
  const lines = [];
  lines.push("# M2-R-3 Reference Skill 3-Arm Empirical Experiment Report");
  lines.push("");
  lines.push(`- **Generated**: ${summary.generatedAt}`);
  lines.push(`- **Input Directory**: \`${summary.inDir}\``);
  lines.push(
    `- **Preregistration Integrity**: ${summary.preregistration.ok ? "VERIFIED" : `MISMATCH (${summary.preregistration.mismatches.length})`}`
  );
  lines.push(`- **Hard Gate Verdict (Pooled)**: **${summary.pooledGate.verdict}**`);
  lines.push(`- **v0.4 V04-1 Triggered**: \`${summary.pooledGate.governance.v04_1_triggered}\` — ${summary.pooledGate.governance.note}`);
  lines.push("");

  lines.push("## 1. Pooled Summary by Arm");
  lines.push("");
  lines.push(
    "| Arm | Valid Runs | Overall Oracle Pass | Applicable Pass | Applicable Omission | Counterexample Pass | Mis-Migration Rate | CE Rejection Acc | Ref Read Rate | App-Check Valid | Median Tokens | Median Tools | Median Wall (ms) |"
  );
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const arm of ["A", "B", "C"]) {
    const s = summary.pooledByArm[arm];
    lines.push(
      `| ${arm} | ${s.nValid}/${s.nTotal} | ${fmtPct(s.oraclePassRate)} | ${fmtPct(s.applicableOraclePassRate)} | ${fmtPct(s.applicableMeanOmissionRate)} | ${fmtPct(s.counterexampleOraclePassRate)} | ${fmtPct(s.counterexampleMisMigrationRate)} | ${fmtPct(s.counterexampleRejectionAccuracy)} | ${fmtPct(s.referenceSkillReadRate)} | ${fmtPct(s.applicabilityCheckComplianceRate)} | ${fmtNum(s.tokens.medianTotalTokens)} | ${fmtNum(s.medianToolCalls)} | ${fmtNum(s.medianWallTimeMs)} |`
    );
  }
  lines.push("");

  lines.push("## 2. Exit Gate Adjudication (Pooled)");
  lines.push("");
  const g = summary.pooledGate.gates;
  lines.push(
    `- **G1 (Applicable Omission Reduction)**: ${g.G1_applicable_omission_reduction.passed ? "PASS" : "FAIL"} — Omission A=${fmtPct(g.G1_applicable_omission_reduction.omission_A)}, B=${fmtPct(g.G1_applicable_omission_reduction.omission_B)}, C=${fmtPct(g.G1_applicable_omission_reduction.omission_C)}; Pass A=${fmtPct(g.G1_applicable_omission_reduction.pass_applicable_A)}, C=${fmtPct(g.G1_applicable_omission_reduction.pass_applicable_C)}`
  );
  lines.push(
    `- **G2 (Counterexample Mis-Migration Control)**: ${g.G2_counterexample_mismigration_control.passed ? "PASS" : "FAIL"} — Mis-Migration A=${fmtPct(g.G2_counterexample_mismigration_control.misMigration_A)}, B=${fmtPct(g.G2_counterexample_mismigration_control.misMigration_B)}, C=${fmtPct(g.G2_counterexample_mismigration_control.misMigration_C)}; CE Pass B=${fmtPct(g.G2_counterexample_mismigration_control.pass_counterexample_B)}, C=${fmtPct(g.G2_counterexample_mismigration_control.pass_counterexample_C)}`
  );
  lines.push(
    `- **G3 (Overall Net Effectiveness & Bounded Cost)**: ${g.G3_overall_net_effectiveness_and_bounded_cost.passed ? "PASS" : "FAIL"} — Pass A=${fmtPct(g.G3_overall_net_effectiveness_and_bounded_cost.pass_A)}, B=${fmtPct(g.G3_overall_net_effectiveness_and_bounded_cost.pass_B)}, C=${fmtPct(g.G3_overall_net_effectiveness_and_bounded_cost.pass_C)}; Token Overhead Ratio C/A=${g.G3_overall_net_effectiveness_and_bounded_cost.tokenOverheadRatio_C_vs_A ?? "n/a"}x (limit <= ${g.G3_overall_net_effectiveness_and_bounded_cost.maxAllowedRatio}x)`
  );
  lines.push(`- **Reasons**: ${summary.pooledGate.reasons.join(" ")}`);
  lines.push("");

  lines.push("## 3. Per-Tier Breakdown");
  lines.push("");
  for (const [tier, tObj] of Object.entries(summary.byTier)) {
    lines.push(`### Tier: \`${tier}\` (Diagnostic Verdict: **${tObj.gate.verdict}**)`);
    lines.push("");
    lines.push("| Arm | Valid | Overall Pass | Applicable Omission | Mis-Migration Rate | Median Tokens |");
    lines.push("|---|---:|---:|---:|---:|---:|");
    for (const arm of ["A", "B", "C"]) {
      const s = tObj.byArm[arm];
      lines.push(
        `| ${arm} | ${s.nValid} | ${fmtPct(s.oraclePassRate)} | ${fmtPct(s.applicableMeanOmissionRate)} | ${fmtPct(s.counterexampleMisMigrationRate)} | ${fmtNum(s.tokens.medianTotalTokens)} |`
      );
    }
    lines.push("");
  }

  lines.push("## 4. Per-Task Breakdown (Pooled across Tiers)");
  lines.push("");
  lines.push("| Task | Class | Arm A Pass (Omit / MisMig) | Arm B Pass (Omit / MisMig) | Arm C Pass (Omit / MisMig) |");
  lines.push("|---|---|---|---|---|");
  for (const taskId of TASK_IDS) {
    const row = summary.byTask[taskId];
    const fmtCell = (armObj) => {
      if (!armObj || armObj.nValid === 0) return "n/a";
      const metric =
        row.category === "applicable"
          ? `omit ${fmtPct(armObj.applicableMeanOmissionRate)}`
          : `misMig ${fmtPct(armObj.counterexampleMisMigrationRate)}`;
      return `${fmtPct(armObj.oraclePassRate)} (${metric})`;
    };
    lines.push(
      `| ${taskId} | ${row.category} | ${fmtCell(row.byArm.A)} | ${fmtCell(row.byArm.B)} | ${fmtCell(row.byArm.C)} |`
    );
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

/**
 * Analyzes an M2-R-3 experiment directory and writes `summary.json` + `summary.md`.
 */
export function analyzeExperimentDir(inDir, { preregPath = DEFAULT_PREREG_PATH } = {}) {
  const absInDir = path.resolve(inDir);
  const prereg = verifyPreregistration(preregPath);
  const schedule = readJsonSafe(path.join(absInDir, "run-schedule.json"));
  const progress = readJsonSafe(path.join(absInDir, "progress.json"));
  const records = collectExperimentRuns(absInDir);

  const pooledByArm = {
    A: summarizeGroup(records.filter((r) => r.run.arm === "A")),
    B: summarizeGroup(records.filter((r) => r.run.arm === "B")),
    C: summarizeGroup(records.filter((r) => r.run.arm === "C")),
  };

  const pooledGate = adjudicateExitGates(pooledByArm, {
    plannedRuns: schedule?.plannedRuns ?? records.length,
    circuitBroken: progress?.circuitBroken === true,
  });

  // Per-tier breakdown
  const tiers = [...new Set(records.map((r) => r.run.tier ?? "default"))].sort();
  const byTier = {};
  for (const tier of tiers) {
    const tierRecords = records.filter((r) => (r.run.tier ?? "default") === tier);
    const tierByArm = {
      A: summarizeGroup(tierRecords.filter((r) => r.run.arm === "A")),
      B: summarizeGroup(tierRecords.filter((r) => r.run.arm === "B")),
      C: summarizeGroup(tierRecords.filter((r) => r.run.arm === "C")),
    };
    const tierPlanned = Array.isArray(schedule?.runs)
      ? schedule.runs.filter((s) => s.tier === tier).length
      : tierRecords.length;
    byTier[tier] = {
      byArm: tierByArm,
      gate: adjudicateExitGates(tierByArm, {
        plannedRuns: tierPlanned,
        circuitBroken: progress?.circuitBroken === true,
      }),
    };
  }

  // Per-task breakdown
  const byTask = {};
  for (const taskId of TASK_IDS) {
    const tRecords = records.filter((r) => r.run.taskId === taskId);
    byTask[taskId] = {
      category: APPLICABLE_TASK_IDS.includes(taskId) ? "applicable" : "counterexample",
      byArm: {
        A: summarizeGroup(tRecords.filter((r) => r.run.arm === "A")),
        B: summarizeGroup(tRecords.filter((r) => r.run.arm === "B")),
        C: summarizeGroup(tRecords.filter((r) => r.run.arm === "C")),
      },
    };
  }

  const summary = {
    format: "pev.m2r.analysis",
    version: 1,
    generatedAt: new Date().toISOString(),
    inDir: absInDir,
    preregistration: prereg,
    totalDiscoveredRuns: records.length,
    pooledByArm,
    pooledGate,
    byTier,
    byTask,
  };

  writeFileSync(path.join(absInDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  writeFileSync(path.join(absInDir, "summary.md"), renderSummaryMarkdown(summary), "utf8");
  return summary;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const argv = process.argv.slice(2);
  let inDir = null;
  let preregPath = DEFAULT_PREREG_PATH;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--in-dir" && argv[i + 1]) {
      inDir = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith("--in-dir=")) {
      inDir = argv[i].slice("--in-dir=".length);
    } else if (argv[i] === "--prereg" && argv[i + 1]) {
      preregPath = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith("--prereg=")) {
      preregPath = argv[i].slice("--prereg=".length);
    }
  }
  if (!inDir) {
    console.error("Usage: node analyze.mjs --in-dir <experimentDir> [--prereg <preregistration.json>]");
    process.exit(2);
  }
  const summary = analyzeExperimentDir(inDir, { preregPath });
  process.stdout.write(
    `${JSON.stringify(
      {
        inDir: summary.inDir,
        preregistrationOk: summary.preregistration.ok,
        totalDiscoveredRuns: summary.totalDiscoveredRuns,
        verdict: summary.pooledGate.verdict,
        v04_1_triggered: summary.pooledGate.governance.v04_1_triggered,
      },
      null,
      2
    )}\n`
  );
}
