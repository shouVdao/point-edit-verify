#!/usr/bin/env node
/**
 * Aggregates completed M2-5 A/B symbol-routing worker pilot runs into:
 *   - benchmarks/symbol-routing-probe/results/worker-pilot-summary.json
 *   - benchmarks/symbol-routing-probe/results/worker-pilot-summary.md
 *
 * Computes Arm A (`file_baseline`) vs Arm B (`symbol_routed`) deltas across:
 *   - Initial context size (estTokens) vs real API prompt / cached / completion / total tokens
 *   - Tool call breakdown (`read_file`, `search_text`, `list_files`, `total`) + brief hit/miss reads
 *   - First-Location Accuracy (`FLA`) and tool-calls-to-FLA
 *   - Independent M2 oracle `task_success`, `product_false_pass`, `scope_violations`
 *   - Wall-clock latency
 *   - Honest pre-specified decision verdict (`adopt` | `keep_exploratory` | `do_not_adopt` | `insufficient_data`)
 *
 * Usage:
 *   node benchmarks/symbol-routing-probe/pilot/analyze-pilot.mjs --runs-dir <dir> \
 *     [--out-json <path>] [--out-md <path>]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROBE_DIR } from "./lib/workspace.mjs";

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function nums(arr) {
  return arr.filter((v) => typeof v === "number" && Number.isFinite(v));
}

function mean(arr) {
  const v = nums(arr);
  if (v.length === 0) return null;
  return Number((v.reduce((a, b) => a + b, 0) / v.length).toFixed(2));
}

function median(arr) {
  const v = nums(arr).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return Number((v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2).toFixed(2));
}

function sum(arr) {
  const v = nums(arr);
  if (v.length === 0) return null;
  return v.reduce((a, b) => a + b, 0);
}

function rate(bools) {
  const valid = bools.filter((b) => typeof b === "boolean");
  if (valid.length === 0) return null;
  return Number((valid.filter(Boolean).length / valid.length).toFixed(4));
}

function pctDelta(a, b) {
  if (typeof a !== "number" || typeof b !== "number" || a === 0) return null;
  return Number((((b - a) / a) * 100).toFixed(1));
}

function pctSavings(a, b) {
  if (typeof a !== "number" || typeof b !== "number" || a === 0) return null;
  return Number((((a - b) / a) * 100).toFixed(1));
}

function discoverRuns(runsDir) {
  const found = [];
  if (!existsSync(runsDir)) return found;
  const visit = (dir, depth = 0) => {
    if (depth > 3) return;
    const runFile = path.join(dir, "run.json");
    if (existsSync(runFile)) {
      const run = readJsonSafe(runFile);
      if (run && run.format === "pev.m2_5.pilot.run") {
        found.push({
          dir,
          run,
          usage: readJsonSafe(path.join(dir, "usage.json")),
          accept: readJsonSafe(path.join(dir, "accept.json")),
        });
        return;
      }
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (["repo", "logs", "node_modules", ".git"].includes(entry.name)) continue;
      visit(path.join(dir, entry.name), depth + 1);
    }
  };
  visit(runsDir, 0);
  found.sort((a, b) => String(a.run.runId ?? "").localeCompare(String(b.run.runId ?? "")));
  return found;
}

function summarizeArm(records) {
  const runs = records.map((r) => r.run);
  return {
    count: runs.length,
    initialContextEstTokens: {
      mean: mean(runs.map((r) => r.initial_context_est_tokens)),
      median: median(runs.map((r) => r.initial_context_est_tokens)),
      total: sum(runs.map((r) => r.initial_context_est_tokens)),
    },
    apiTokens: {
      promptMean: mean(runs.map((r) => r.prompt_tokens)),
      promptTotal: sum(runs.map((r) => r.prompt_tokens)),
      cachedMean: mean(runs.map((r) => r.cached_tokens)),
      cachedTotal: sum(runs.map((r) => r.cached_tokens)),
      uncachedMean: mean(runs.map((r) => r.uncached_input_tokens)),
      completionMean: mean(runs.map((r) => r.completion_tokens)),
      completionTotal: sum(runs.map((r) => r.completion_tokens)),
      totalMean: mean(runs.map((r) => r.total_tokens)),
      totalMedian: median(runs.map((r) => r.total_tokens)),
      totalSum: sum(runs.map((r) => r.total_tokens)),
      usageCompleteRate: rate(runs.map((r) => r.usage_complete)),
    },
    tools: {
      readFileMean: mean(runs.map((r) => r.read_file_calls)),
      searchTextMean: mean(runs.map((r) => r.search_text_calls)),
      listFilesMean: mean(runs.map((r) => r.list_files_calls)),
      totalCallsMean: mean(runs.map((r) => r.total_tool_calls)),
      totalCallsMedian: median(runs.map((r) => r.total_tool_calls)),
      uniqueFilesReadMean: mean(runs.map((r) => r.unique_files_read_count)),
      filesReadInBriefMean: mean(runs.map((r) => r.files_read_in_brief_count)),
      filesReadOutsideBriefMean: mean(runs.map((r) => r.files_read_outside_brief_count)),
    },
    fla: {
      eligibleCount: runs.filter((r) => typeof r.fla_hit === "boolean").length,
      hitRate: rate(runs.map((r) => r.fla_hit)),
      toolIndexMean: mean(runs.map((r) => r.fla_tool_index)),
      toolIndexMedian: median(runs.map((r) => r.fla_tool_index)),
      timeToFlaMsMean: mean(runs.map((r) => r.time_to_fla_ms)),
    },
    oracle: {
      taskSuccessCount: runs.filter((r) => r.task_success === true).length,
      taskSuccessRate: rate(runs.map((r) => r.task_success)),
      productFalsePassCount: runs.filter((r) => r.product_false_pass === true).length,
      productFalsePassRate: rate(runs.map((r) => r.product_false_pass)),
      scopeViolationsTotal: sum(runs.map((r) => r.scope_violations ?? 0)) ?? 0,
      integrityViolationsCount: runs.filter((r) => r.integrity_violation === true).length,
    },
    wallTimeMs: {
      mean: mean(runs.map((r) => r.wall_time_ms)),
      median: median(runs.map((r) => r.wall_time_ms)),
    },
  };
}

function decideVerdict({ armA, armB, pairedTaskCount }) {
  const reasons = [];
  if (pairedTaskCount < 3 || armA.count === 0 || armB.count === 0) {
    reasons.push(`Only ${pairedTaskCount} paired task(s) available (need >= 3 paired tasks for preliminary verdict, >= 6 for adoption).`);
    return { decision: "insufficient_data", reasons };
  }
  const successDelta =
    armA.oracle.taskSuccessRate !== null && armB.oracle.taskSuccessRate !== null
      ? Number((armB.oracle.taskSuccessRate - armA.oracle.taskSuccessRate).toFixed(4))
      : null;
  const falsePassDelta = armB.oracle.productFalsePassCount - armA.oracle.productFalsePassCount;
  const realTokenSavings = pctSavings(armA.apiTokens.totalSum, armB.apiTokens.totalSum);
  const wallDeltaPct = pctDelta(armA.wallTimeMs.mean, armB.wallTimeMs.mean);

  if (successDelta !== null && successDelta < -0.1) {
    reasons.push(`Arm B task_success regressed by ${(successDelta * 100).toFixed(1)} pp vs Arm A (>10 pp regression threshold).`);
  }
  if (falsePassDelta > 0) {
    reasons.push(`Arm B introduced +${falsePassDelta} product_false_pass regression(s) vs Arm A.`);
  }
  if (realTokenSavings !== null && realTokenSavings <= 0) {
    reasons.push(`Arm B did not save real API total tokens vs Arm A (${realTokenSavings}% savings; multi-turn read_file follow-ups erased upfront savings).`);
  }
  if (reasons.length > 0) {
    return { decision: "do_not_adopt", reasons };
  }

  if (
    pairedTaskCount >= 6 &&
    (successDelta === null || successDelta >= 0) &&
    falsePassDelta <= 0 &&
    realTokenSavings !== null &&
    realTokenSavings >= 15 &&
    (wallDeltaPct === null || wallDeltaPct <= 15)
  ) {
    reasons.push(`Arm B preserved/improved task_success (${armB.oracle.taskSuccessRate} vs ${armA.oracle.taskSuccessRate}), avoided false-pass regressions, and saved ${realTokenSavings}% real API total tokens across ${pairedTaskCount} paired tasks.`);
    return { decision: "adopt_candidate", reasons };
  }

  reasons.push(
    `Mixed or small-sample signal across ${pairedTaskCount} paired task(s): task_success delta=${successDelta}, real API total token savings=${realTokenSavings}%, wall-clock delta=${wallDeltaPct}%. Keep exploratory.`
  );
  return { decision: "keep_exploratory", reasons };
}

export function analyzePilotRuns({ runsDir, outJsonPath, outMdPath }) {
  const discovered = discoverRuns(runsDir);
  const excluded = discovered.filter((d) => d.run.excluded === true || d.run.status === "invalid_infra");
  const valid = discovered.filter((d) => d.run.excluded !== true && d.run.status !== "invalid_infra");

  const armARecords = valid.filter((d) => d.run.pilot_arm === "A");
  const armBRecords = valid.filter((d) => d.run.pilot_arm === "B");

  const armA = summarizeArm(armARecords);
  const armB = summarizeArm(armBRecords);

  const taskIds = [...new Set(valid.map((d) => d.run.taskId))].sort();
  const perTask = {};
  let pairedTaskCount = 0;
  for (const taskId of taskIds) {
    const aRecs = armARecords.filter((d) => d.run.taskId === taskId);
    const bRecs = armBRecords.filter((d) => d.run.taskId === taskId);
    if (aRecs.length > 0 && bRecs.length > 0) pairedTaskCount += 1;
    const sumA = summarizeArm(aRecs);
    const sumB = summarizeArm(bRecs);
    perTask[taskId] = {
      armA: sumA,
      armB: sumB,
      deltas: {
        initialBriefSavingsPct: pctSavings(sumA.initialContextEstTokens.mean, sumB.initialContextEstTokens.mean),
        realPromptTokenSavingsPct: pctSavings(sumA.apiTokens.promptMean, sumB.apiTokens.promptMean),
        realTotalTokenSavingsPct: pctSavings(sumA.apiTokens.totalMean, sumB.apiTokens.totalMean),
        readFileDelta:
          sumA.tools.readFileMean !== null && sumB.tools.readFileMean !== null
            ? Number((sumB.tools.readFileMean - sumA.tools.readFileMean).toFixed(2))
            : null,
        totalToolsDelta:
          sumA.tools.totalCallsMean !== null && sumB.tools.totalCallsMean !== null
            ? Number((sumB.tools.totalCallsMean - sumA.tools.totalCallsMean).toFixed(2))
            : null,
        wallTimeDeltaPct: pctDelta(sumA.wallTimeMs.mean, sumB.wallTimeMs.mean),
      },
    };
  }

  const deltas = {
    initialContextSavingsPct: pctSavings(armA.initialContextEstTokens.total, armB.initialContextEstTokens.total),
    realPromptTokenSavingsPct: pctSavings(armA.apiTokens.promptTotal, armB.apiTokens.promptTotal),
    realCompletionTokenSavingsPct: pctSavings(armA.apiTokens.completionTotal, armB.apiTokens.completionTotal),
    realTotalTokenSavingsPct: pctSavings(armA.apiTokens.totalSum, armB.apiTokens.totalSum),
    readFileCallsDeltaMean:
      armA.tools.readFileMean !== null && armB.tools.readFileMean !== null
        ? Number((armB.tools.readFileMean - armA.tools.readFileMean).toFixed(2))
        : null,
    searchTextCallsDeltaMean:
      armA.tools.searchTextMean !== null && armB.tools.searchTextMean !== null
        ? Number((armB.tools.searchTextMean - armA.tools.searchTextMean).toFixed(2))
        : null,
    totalToolCallsDeltaMean:
      armA.tools.totalCallsMean !== null && armB.tools.totalCallsMean !== null
        ? Number((armB.tools.totalCallsMean - armA.tools.totalCallsMean).toFixed(2))
        : null,
    flaHitRateDelta:
      armA.fla.hitRate !== null && armB.fla.hitRate !== null
        ? Number((armB.fla.hitRate - armA.fla.hitRate).toFixed(4))
        : null,
    taskSuccessRateDelta:
      armA.oracle.taskSuccessRate !== null && armB.oracle.taskSuccessRate !== null
        ? Number((armB.oracle.taskSuccessRate - armA.oracle.taskSuccessRate).toFixed(4))
        : null,
    productFalsePassDelta: armB.oracle.productFalsePassCount - armA.oracle.productFalsePassCount,
    wallTimeMeanDeltaPct: pctDelta(armA.wallTimeMs.mean, armB.wallTimeMs.mean),
  };

  const verdict = decideVerdict({ armA, armB, pairedTaskCount });
  const summary = {
    schemaVersion: "pev-symbol-routing-worker-pilot-summary/v1",
    generatedAt: new Date().toISOString(),
    runsDir: path.resolve(runsDir),
    totalDiscoveredRuns: discovered.length,
    validRuns: valid.length,
    excludedInfraRuns: excluded.length,
    pairedTaskCount,
    models: [...new Set(valid.map((d) => d.run.model).filter(Boolean))],
    armA_file_baseline: armA,
    armB_symbol_routed: armB,
    deltas_B_vs_A: deltas,
    verdict,
    perTask,
    runs: valid.map((d) => ({
      runId: d.run.runId,
      taskId: d.run.taskId,
      arm: d.run.pilot_arm,
      armLabel: d.run.pilot_arm_label,
      model: d.run.model,
      status: d.run.status,
      initialContextEstTokens: d.run.initial_context_est_tokens,
      promptTokens: d.run.prompt_tokens,
      cachedTokens: d.run.cached_tokens,
      completionTokens: d.run.completion_tokens,
      totalTokens: d.run.total_tokens,
      readFileCalls: d.run.read_file_calls,
      searchTextCalls: d.run.search_text_calls,
      totalToolCalls: d.run.total_tool_calls,
      filesReadInBrief: d.run.files_read_in_brief_count,
      filesReadOutsideBrief: d.run.files_read_outside_brief_count,
      flaHit: d.run.fla_hit,
      flaToolIndex: d.run.fla_tool_index,
      taskSuccess: d.run.task_success,
      productFalsePass: d.run.product_false_pass,
      scopeViolations: d.run.scope_violations,
      wallTimeMs: d.run.wall_time_ms,
    })),
  };

  const fmt = (v, suffix = "") => (v === null || v === undefined ? "n/a" : `${v}${suffix}`);
  const mdLines = [
    "# M2-5 Real LLM A/B Symbol-Routing Worker Pilot Summary",
    "",
    `- Generated: ${summary.generatedAt}`,
    `- Runs discovered: **${summary.totalDiscoveredRuns}** (valid: **${summary.validRuns}**, excluded infra: **${summary.excludedInfraRuns}**, paired tasks: **${summary.pairedTaskCount}**)`,
    `- Models: ${summary.models.join(", ") || "none"}`,
    `- **Verdict**: \`${verdict.decision}\` — ${verdict.reasons.join(" ")}`,
    "",
    "## Aggregate Arm A (`file_baseline`) vs Arm B (`symbol_routed`)",
    "",
    "| Metric | Arm A (file_baseline) | Arm B (symbol_routed) | Delta / Savings (B vs A) |",
    "|---|---:|---:|---:|",
    `| Initial context estTokens (total / mean) | ${fmt(armA.initialContextEstTokens.total)} / ${fmt(armA.initialContextEstTokens.mean)} | ${fmt(armB.initialContextEstTokens.total)} / ${fmt(armB.initialContextEstTokens.mean)} | ${fmt(deltas.initialContextSavingsPct, "% saved")} |`,
    `| Real API prompt tokens (total / mean) | ${fmt(armA.apiTokens.promptTotal)} / ${fmt(armA.apiTokens.promptMean)} | ${fmt(armB.apiTokens.promptTotal)} / ${fmt(armB.apiTokens.promptMean)} | ${fmt(deltas.realPromptTokenSavingsPct, "% saved")} |`,
    `| Real API cached tokens (total / mean) | ${fmt(armA.apiTokens.cachedTotal)} / ${fmt(armA.apiTokens.cachedMean)} | ${fmt(armB.apiTokens.cachedTotal)} / ${fmt(armB.apiTokens.cachedMean)} | — |`,
    `| Real API completion tokens (total / mean) | ${fmt(armA.apiTokens.completionTotal)} / ${fmt(armA.apiTokens.completionMean)} | ${fmt(armB.apiTokens.completionTotal)} / ${fmt(armB.apiTokens.completionMean)} | ${fmt(deltas.realCompletionTokenSavingsPct, "% saved")} |`,
    `| **Real API total tokens (total / mean)** | **${fmt(armA.apiTokens.totalSum)} / ${fmt(armA.apiTokens.totalMean)}** | **${fmt(armB.apiTokens.totalSum)} / ${fmt(armB.apiTokens.totalMean)}** | **${fmt(deltas.realTotalTokenSavingsPct, "% saved")}** |`,
    `| \`read_file\` calls (mean) | ${fmt(armA.tools.readFileMean)} | ${fmt(armB.tools.readFileMean)} | ${fmt(deltas.readFileCallsDeltaMean)} |`,
    `| \`search_files\` calls (mean) | ${fmt(armA.tools.searchTextMean)} | ${fmt(armB.tools.searchTextMean)} | ${fmt(deltas.searchTextCallsDeltaMean)} |`,
    `| Total tool calls (mean / median) | ${fmt(armA.tools.totalCallsMean)} / ${fmt(armA.tools.totalCallsMedian)} | ${fmt(armB.tools.totalCallsMean)} / ${fmt(armB.tools.totalCallsMedian)} | ${fmt(deltas.totalToolCallsDeltaMean)} |`,
    `| Files read in brief / outside brief (mean) | ${fmt(armA.tools.filesReadInBriefMean)} / ${fmt(armA.tools.filesReadOutsideBriefMean)} | ${fmt(armB.tools.filesReadInBriefMean)} / ${fmt(armB.tools.filesReadOutsideBriefMean)} | — |`,
    `| FLA hit rate / tool-index (mean) | ${fmt(armA.fla.hitRate)} / ${fmt(armA.fla.toolIndexMean)} | ${fmt(armB.fla.hitRate)} / ${fmt(armB.fla.toolIndexMean)} | ${fmt(deltas.flaHitRateDelta)} |`,
    `| Independent Oracle \`task_success\` | ${armA.oracle.taskSuccessCount}/${armA.count} (${fmt(armA.oracle.taskSuccessRate)}) | ${armB.oracle.taskSuccessCount}/${armB.count} (${fmt(armB.oracle.taskSuccessRate)}) | ${fmt(deltas.taskSuccessRateDelta)} |`,
    `| \`product_false_pass\` count | ${armA.oracle.productFalsePassCount} | ${armB.oracle.productFalsePassCount} | ${deltas.productFalsePassDelta} |`,
    `| Scope violations (total) | ${armA.oracle.scopeViolationsTotal} | ${armB.oracle.scopeViolationsTotal} | — |`,
    `| Wall-clock latency ms (mean / median) | ${fmt(armA.wallTimeMs.mean)} / ${fmt(armA.wallTimeMs.median)} | ${fmt(armB.wallTimeMs.mean)} / ${fmt(armB.wallTimeMs.median)} | ${fmt(deltas.wallTimeMeanDeltaPct, "%")} |`,
    "",
    "## Per-Task Breakdown",
    "",
    "| Task | Init estTok (A → B) | Real Total Tok (A → B) | Real Savings | `read_file` (A → B) | Success (A / B) | FalsePass (A / B) |",
    "|---|---:|---:|---:|---:|---:|---:|",
  ];
  for (const taskId of taskIds) {
    const t = perTask[taskId];
    mdLines.push(
      `| ${taskId} | ${fmt(t.armA.initialContextEstTokens.mean)} → ${fmt(t.armB.initialContextEstTokens.mean)} | ${fmt(t.armA.apiTokens.totalMean)} → ${fmt(t.armB.apiTokens.totalMean)} | ${fmt(t.deltas.realTotalTokenSavingsPct, "%")} | ${fmt(t.armA.tools.readFileMean)} → ${fmt(t.armB.tools.readFileMean)} | ${t.armA.oracle.taskSuccessCount}/${t.armA.count} / ${t.armB.oracle.taskSuccessCount}/${t.armB.count} | ${t.armA.oracle.productFalsePassCount} / ${t.armB.oracle.productFalsePassCount} |`
    );
  }
  mdLines.push(
    "",
    "## Verdict Criteria (Pre-Specified)",
    "- `adopt_candidate`: >= 6 paired tasks, Arm B `task_success >= Arm A`, no `product_false_pass` regression, real API total token savings >= 15%, wall-clock regression <= 15%.",
    "- `do_not_adopt`: Arm B `task_success` regresses > 10 pp, OR introduces any `product_false_pass` regression, OR real API total token savings <= 0% (follow-up `read_file` calls wipe out upfront savings).",
    "- `keep_exploratory`: positive but < 15% net savings or small sample size (3–5 paired tasks).",
    "- `insufficient_data`: fewer than 3 paired tasks."
  );

  const mdText = `${mdLines.join("\n")}\n`;
  if (outJsonPath) {
    mkdirSync(path.dirname(outJsonPath), { recursive: true });
    writeFileSync(outJsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
  if (outMdPath) {
    mkdirSync(path.dirname(outMdPath), { recursive: true });
    writeFileSync(outMdPath, mdText, "utf8");
  }
  return { summary, mdText };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const argv = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  const runsDir = opt("runs-dir", null);
  if (!runsDir) {
    console.error("Usage: node analyze-pilot.mjs --runs-dir <dir> [--out-json <path>] [--out-md <path>]");
    process.exit(2);
  }
  const outJsonPath = path.resolve(
    opt("out-json", path.join(PROBE_DIR, "results", "worker-pilot-summary.json"))
  );
  const outMdPath = path.resolve(
    opt("out-md", path.join(PROBE_DIR, "results", "worker-pilot-summary.md"))
  );
  const { summary } = analyzePilotRuns({ runsDir, outJsonPath, outMdPath });
  console.log(`wrote ${outJsonPath}`);
  console.log(`wrote ${outMdPath}`);
  console.log(`verdict: ${summary.verdict.decision} (${summary.validRuns} valid runs, ${summary.pairedTaskCount} paired tasks)`);
}
