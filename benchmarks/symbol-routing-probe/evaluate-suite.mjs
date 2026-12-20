#!/usr/bin/env node
/**
 * Runs the full static symbol-routing evaluation suite:
 *   1. Frozen Dev Set (queries.json on S0 benchmarks/midsize-commerce-probe)
 *   2. Held-Out Natural-Language Set (queries-heldout.json on S0)
 *   3. Second-Repository Generalization Set (queries-second-repo.json on PEV monorepo '.')
 *
 * Checks two-process byte-level determinism for every set and writes:
 *   - results/result.json & results/summary.json (dev v2)
 *   - results/heldout-result.json & results/heldout-summary.json
 *   - results/second-repo-result.json & results/second-repo-summary.json
 *   - results/static-suite-summary.json (side-by-side comparison vs frozen v1 dev baseline)
 *
 * Usage: node benchmarks/symbol-routing-probe/evaluate-suite.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const probeDir = import.meta.dirname;
const repoRoot = path.resolve(probeDir, "../..");
const evaluatePath = path.join(probeDir, "evaluate.mjs");
const resultsDir = path.join(probeDir, "results");
fs.mkdirSync(resultsDir, { recursive: true });

// Frozen v1 baseline metrics recorded in docs/v0.3-m2-5-symbol-routing.md (commit before v2 upgrade)
const DEV_V1_BASELINE = {
  routerVersion: "symbol-routing-probe-router/1",
  queries: 20,
  primaryCount: 10,
  adversarialCount: 10,
  weightedCompressionRatio: 4.505,
  weightedSavingsPct: 77.8,
  totalBaselineEstTokens: 124958,
  totalSymbolEstTokens: 27739,
  symbolRecallAt5: 0.7774,
  symbolRecallAt10: 0.9298,
  symbolRecallAt20: 1.0,
  contractRecallAt10: 1.0,
  testRecallAt10: 1.0,
  importRecall: 1.0,
  goldItemCoverage: 1.0,
  firstFileAt1Rate: 1.0,
  firstSymbolAt1Rate: 0.8,
  firstSymbolInTop3Rate: 1.0,
  symbolNoiseRatioMean: 0.5096,
  mustPurityMean: 0.2575,
  usableContextRate: 1.0,
  strictPassRate: 1.0,
  adversarialPassRate: 1.0,
  p01Symbols: 17,
  p01EstTokens: 2622,
  p01NoiseRatio: 0.8824,
};

const SUITES = [
  {
    id: "dev_v2",
    label: "S0 Frozen Dev Set (v2 router)",
    repo: "benchmarks/midsize-commerce-probe",
    queries: path.join(probeDir, "queries.json"),
    out: path.join(resultsDir, "result.json"),
    summary: path.join(resultsDir, "summary.json"),
  },
  {
    id: "s0_heldout",
    label: "S0 Held-Out Natural-Language Set (0 symbol/file names)",
    repo: "benchmarks/midsize-commerce-probe",
    queries: path.join(probeDir, "queries-heldout.json"),
    out: path.join(resultsDir, "heldout-result.json"),
    summary: path.join(resultsDir, "heldout-summary.json"),
  },
  {
    id: "pev_monorepo",
    label: "Second Repo: PEV Monorepo (7 FeatureMap rules, dir prefixes, 0 OpenAPI)",
    repo: ".",
    queries: path.join(probeDir, "queries-second-repo.json"),
    out: path.join(resultsDir, "second-repo-result.json"),
    summary: path.join(resultsDir, "second-repo-summary.json"),
  },
];

function runEvaluate(suite, outPath, summaryPath) {
  const args = [
    evaluatePath,
    "--repo", suite.repo,
    "--queries", suite.queries,
    "--out", outPath,
    "--summary", summaryPath,
  ];
  const res = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`evaluate.mjs failed for ${suite.id} (exit ${res.status}):\n${res.stderr || res.stdout}`);
  }
  return { stdout: res.stdout.trim(), stderr: res.stderr.trim() };
}

function summarizeRun(suite, summaryDoc, deterministic) {
  const p = summaryDoc.metrics.primary;
  const a = summaryDoc.metrics.adversarial;
  const comp = p.compression.ruleFileBaseline;
  const p01 = summaryDoc.queryTable.find((q) => q.id === "P01-T1-checkout-actionbar-padding") ?? null;
  return {
    id: suite.id,
    label: suite.label,
    repo: summaryDoc.meta.repo,
    queriesFile: summaryDoc.meta.queriesFile,
    routerVersion: summaryDoc.meta.routerVersion,
    queries: summaryDoc.meta.queryCount,
    primaryCount: p.count,
    adversarialCount: a.count,
    deterministic,
    contextDigest: summaryDoc.digest.contextDigest,
    resultDigest: summaryDoc.digest.resultDigest,
    weightedCompressionRatio: comp?.weightedCompressionRatio ?? null,
    weightedSavingsPct: comp?.weightedSavingsPct ?? null,
    totalBaselineEstTokens: comp?.totalBaselineEstTokens ?? null,
    totalSymbolEstTokens: comp?.totalSymbolEstTokens ?? null,
    symbolRecallAt5: p.symbolRecall.at5,
    symbolRecallAt10: p.symbolRecall.at10,
    symbolRecallAt20: p.symbolRecall.at20,
    contractRecallAt10: p.contractRecallAt10,
    testRecallAt10: p.testRecallAt10,
    importRecall: p.importRecall,
    goldItemCoverage: p.goldItemCoverage,
    firstFileAt1Rate: p.firstFileAt1Rate,
    focusFileInTop3Rate: p.focusFileInTop3Rate,
    firstSymbolAt1Rate: p.firstSymbolAt1Rate,
    firstSymbolInTop3Rate: p.firstSymbolInTop3Rate,
    symbolNoiseRatioMean: p.noise.symbolNoiseRatioMean,
    mustPurityMean: p.noise.mustPurityMean,
    usableContextRate: p.usableContextRate,
    usableQueries: `${p.usableQueries}/${p.count}`,
    strictPassRate: p.strictPassRate,
    strictPassQueries: `${p.strictPassQueries}/${p.count}`,
    adversarialPassRate: a.passRate,
    adversarialPassed: `${a.passed}/${a.count}`,
    adversarialFailures: a.failures,
    ...(p01 ? { p01Symbols: p01.symbolCount, p01EstTokens: p01.symbolEstTokens, p01NoiseRatio: p01.noiseRatio } : {}),
    primaryMisses: summaryDoc.queryTable
      .filter((q) => q.category === "primary" && !q.passed)
      .map((q) => ({
        id: q.id,
        rule: q.rule,
        status: q.status,
        symbolRecallAt10: q.symbolRecallAt10,
        missingSymbols: q.missingSymbols,
        missingContracts: q.missingContracts,
        missingTests: q.missingTests,
        missingImports: q.missingImports,
      })),
  };
}

const suiteSummaries = {};
let allDeterministic = true;

for (const suite of SUITES) {
  // Run 1 -> canonical outputs
  runEvaluate(suite, suite.out, suite.summary);
  // Run 2 -> temp outputs for strict two-process byte comparison
  const tmpOut = path.join(resultsDir, `_suite-det-${suite.id}.json`);
  const tmpSum = path.join(resultsDir, `_suite-det-${suite.id}-summary.json`);
  runEvaluate(suite, tmpOut, tmpSum);

  const bytes1 = fs.readFileSync(suite.out, "utf8");
  const bytes2 = fs.readFileSync(tmpOut, "utf8");
  const sum1 = fs.readFileSync(suite.summary, "utf8");
  const sum2 = fs.readFileSync(tmpSum, "utf8");
  const deterministic = bytes1 === bytes2 && sum1 === sum2;
  if (!deterministic) allDeterministic = false;

  for (const tmp of [tmpOut, tmpSum]) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }

  const summaryDoc = JSON.parse(sum1);
  suiteSummaries[suite.id] = summarizeRun(suite, summaryDoc, deterministic);
}

const staticSuiteSummary = {
  schemaVersion: "pev-symbol-routing-static-suite/v1",
  staticMetricsOnly: true,
  workerPilot: {
    status: "not_run_in_static_suite",
    note: "This file reports deterministic zero-LLM static routing metrics only. Live LLM A/B worker results are analyzed separately by pilot/analyze-pilot.mjs.",
  },
  allDeterministic,
  comparison: {
    dev_v1_baseline: DEV_V1_BASELINE,
    dev_v2: suiteSummaries.dev_v2,
    s0_heldout: suiteSummaries.s0_heldout,
    pev_monorepo: suiteSummaries.pev_monorepo,
  },
};

const outSummaryPath = path.join(resultsDir, "static-suite-summary.json");
fs.writeFileSync(outSummaryPath, `${JSON.stringify(staticSuiteSummary, null, 2)}\n`, "utf8");

console.log(`wrote ${path.relative(repoRoot, outSummaryPath)}`);
console.log("");
console.log("| Suite | Queries | Determinism | Comp (Rule) | Recall@5 | Recall@10 | Recall@20 | Sym@1 | Noise | Usable | Adv |");
console.log("|---|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|");
for (const [key, s] of Object.entries(staticSuiteSummary.comparison)) {
  const det = key === "dev_v1_baseline" ? "frozen" : s.deterministic ? "PASS" : "FAIL";
  const comp = s.weightedCompressionRatio ? `${s.weightedCompressionRatio}x (-${s.weightedSavingsPct}%)` : "n/a";
  const usable = s.usableQueries ?? `${Math.round((s.usableContextRate ?? 0) * s.primaryCount)}/${s.primaryCount}`;
  const adv = s.adversarialPassed ?? `${Math.round((s.adversarialPassRate ?? 0) * s.adversarialCount)}/${s.adversarialCount}`;
  console.log(
    `| ${key} | ${s.queries} | ${det} | ${comp} | ${s.symbolRecallAt5} | ${s.symbolRecallAt10} | ${s.symbolRecallAt20} | ${s.firstSymbolAt1Rate} | ${s.symbolNoiseRatioMean} | ${usable} | ${adv} |`
  );
}

if (!allDeterministic) {
  console.error("FAIL: non-deterministic output detected across two fresh processes!");
  process.exit(1);
}
