#!/usr/bin/env node
/**
 * Runs the 20-query gold set through the symbol router and writes raw results
 * plus aggregate metrics. Deterministic: no timestamps, no randomness, no LLM.
 *
 * Usage: node evaluate.mjs [--repo <dir>] [--queries queries.json] [--out results/result.json] [--summary results/summary.json]
 */

import fs from "node:fs";
import path from "node:path";
import { buildIndex, sha256, PROBE_SCHEMA } from "./lib/load.mjs";
import { createRouter, ROUTER_VERSION, MIN_RULE_SCORE, RULE_DOMINANCE } from "./lib/router.mjs";
import { renderContext } from "./lib/render.mjs";
import { evaluatePrimary, evaluateAdversarial, aggregate, estimateText } from "./lib/measure.mjs";
import { schemaClosure } from "./lib/contracts.mjs";
import { byPath } from "./lib/tokens.mjs";

const probeDir = import.meta.dirname;
const args = process.argv.slice(2);
function arg(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}
const repoArg = arg("repo", undefined);
const queriesPath = path.resolve(process.cwd(), arg("queries", path.join(probeDir, "queries.json")));
const outPath = path.resolve(process.cwd(), arg("out", path.join(probeDir, "results/result.json")));
const summaryPath = path.resolve(process.cwd(), arg("summary", path.join(probeDir, "results/summary.json")));

const queryFileText = fs.readFileSync(queriesPath, "utf8");
const queriesFile = JSON.parse(queryFileText);
const queries = queriesFile.queries;
if (!Array.isArray(queries) || queries.length < 12 || queries.length > 20) throw new Error(`Expected 12-20 queries, got ${queries?.length}`);
const adversarial = queries.filter((q) => q.category === "adversarial");
if (adversarial.length < 4) throw new Error("At least 4 adversarial queries are required");
const ids = new Set(queries.map((q) => q.id));
if (ids.size !== queries.length) throw new Error("Duplicate query ids");

const index = await buildIndex({ repoArg });
if (index.parseFailures.length > 0) throw new Error(`Oxc parse failures: ${JSON.stringify(index.parseFailures)}`);
if (index.featureMapValidation.issues.length > 0) throw new Error(`FeatureMap validation issues: ${index.featureMapValidation.issues.join("; ")}`);

const advTypes = new Set(adversarial.map((q) => q.adversarialType));
const requiredAdvTypes = index.scanned.layout === "monorepo"
  ? ["same-name-file", "test-only", "not-found"]
  : ["same-name-file", "test-only", "cross-domain-route", "not-found"];
for (const required of requiredAdvTypes) {
  if (!advTypes.has(required)) throw new Error(`Missing adversarial type: ${required}`);
}

// ---- validate every gold expectation against real source / contracts / tests ----
const goldProblems = [];
const goldChecks = [];
function checkGold(cond, message) {
  if (!cond) goldProblems.push(message);
}
for (const entry of queries) {
  const gold = entry.gold;
  checkGold(typeof entry.id === "string" && entry.id.length > 0, `${entry.id}: missing id`);
  if (gold.expectedRule) checkGold(index.featureMap.rules.some((r) => r.id === gold.expectedRule), `${entry.id}: unknown expectedRule ${gold.expectedRule}`);
  for (const file of gold.focusFiles ?? []) checkGold(index.scanned.all.includes(file), `${entry.id}: focusFile not found ${file}`);
  for (const sym of gold.mustSymbols ?? []) {
    const hit = (index.symbolsByFile.get(sym.file) ?? []).find((s) => s.qualifiedName === sym.name);
    checkGold(Boolean(hit), `${entry.id}: mustSymbol not found ${sym.file}#${sym.name}`);
    if (hit) goldChecks.push({ id: entry.id, kind: "symbol", target: `${sym.file}#${sym.name}`, line: hit.startLine });
  }
  for (const imp of gold.mustImports ?? []) {
    const info = index.extracted.byFile.get(imp.from);
    const resolved = info?.importsResolved?.find((i) => i.resolved === imp.to);
    const names = new Set(resolved?.specifiers.map((s) => s.imported) ?? []);
    for (const name of imp.names) checkGold(names.has(name), `${entry.id}: import ${imp.from}->${imp.to} does not import ${name}`);
  }
  for (const c of gold.mustContracts ?? []) {
    const contract = index.contracts.get(c.contract);
    checkGold(Boolean(contract), `${entry.id}: contract not found ${c.contract}`);
    if (!contract) continue;
    if (c.kind === "operation") {
      checkGold(contract.operations.some((op) => op.method === c.method && op.path === c.path), `${entry.id}: operation not found ${c.method} ${c.path}`);
    } else if (c.kind === "schema") {
      const schema = contract.schemaMap[c.name];
      checkGold(Boolean(schema), `${entry.id}: schema not found ${c.name}`);
      for (const field of c.fields ?? []) checkGold(Boolean(schema?.fields.some((f) => f.name === field)), `${entry.id}: schema ${c.name} has no field ${field}`);
    }
  }
  for (const t of gold.mustTests ?? []) {
    const tests = index.extracted.byFile.get(t.file)?.tests ?? [];
    const hit = tests.some((x) => (t.testId ? x.testId === t.testId || x.name.startsWith(`${t.testId}:`) : t.nameIncludes ? x.name.includes(t.nameIncludes) : false));
    checkGold(hit, `${entry.id}: test not found ${t.file}::${t.testId ?? t.nameIncludes}`);
  }
  for (const file of gold.expectedCandidateFiles ?? []) checkGold(index.scanned.all.includes(file), `${entry.id}: candidate file not found ${file}`);
  for (const rule of gold.expectedCandidateRules ?? []) checkGold(index.featureMap.rules.some((r) => r.id === rule), `${entry.id}: candidate rule not found ${rule}`);
  if (gold.expectedTargetFile) checkGold(index.scanned.all.includes(gold.expectedTargetFile), `${entry.id}: target file not found ${gold.expectedTargetFile}`);
  if (gold.expectedOwnerRule) checkGold(index.featureMap.rules.some((r) => r.id === gold.expectedOwnerRule), `${entry.id}: owner rule not found ${gold.expectedOwnerRule}`);
}
if (goldProblems.length > 0) throw new Error(`Gold validation failed:\n- ${goldProblems.join("\n- ")}`);

// ---- run ----
const router = createRouter(index);
const results = [];
for (const entry of queries) {
  const { decision, context } = router.build(entry.query);
  const render = renderContext(context, { repoLabel: index.roots.s0Rel });
  const isPrimary = entry.category === "primary";
  const evaluation = isPrimary ? evaluatePrimary(index, entry, context, render) : evaluateAdversarial(index, entry, context, render);
  results.push({
    id: entry.id,
    category: entry.category,
    adversarialType: entry.adversarialType ?? null,
    taskBucket: entry.taskBucket,
    title: entry.title,
    query: entry.query,
    gold: entry.gold,
    goldBasis: entry.goldBasis,
    goldSources: entry.goldSources,
    result: context,
    render,
    diagnostics: decision.ruleScores ? { ruleScores: decision.ruleScores } : {},
    measurements: {
      symbolOutput: estimateText(render),
      baselineRule: evaluation.baseline?.rule ?? { fileCount: 0, chars: 0, estTokens: 0 },
      baselineMatched: evaluation.baseline?.matched ?? null,
      compression: evaluation.compression ?? null,
    },
    evaluation,
  });
}

const metrics = aggregate(results);
const contextDigest = sha256(JSON.stringify(results.map((r) => r.result)));
const resultDigest = sha256(JSON.stringify(results.map((r) => ({ id: r.id, result: r.result, render: r.render }))));

const meta = {
  schemaVersion: PROBE_SCHEMA,
  tool: "benchmarks/symbol-routing-probe/evaluate.mjs",
  routerVersion: ROUTER_VERSION,
  repo: index.roots.s0Rel,
  sourceDigest: index.sourceDigest,
  queriesFile: path.relative(probeDir, queriesPath).replaceAll("\\", "/"),
  queriesSha256: sha256(queryFileText),
  queryCount: queries.length,
  primaryQueryCount: queries.filter((q) => q.category === "primary").length,
  adversarialQueryCount: adversarial.length,
  routerConstants: {
    minRuleScore: MIN_RULE_SCORE,
    ruleDominance: RULE_DOMINANCE,
    maxTargetSymbols: 14,
    maxNonTargetSymbols: 20,
    primaryFileCap: 6,
    relatedFileCap: 2,
    relatedMinQueryScore: 6.5,
    primaryMinQueryScore: 4.5,
    primaryMinTotal: 5.0,
    relatedMinTotal: 7.5,
    hubReferrerThreshold: 25,
    maxTests: 10,
    maxImportedSymbols: 14,
  },
  tokenEstimator: {
    name: "ceil(utf8ByteLength / 4)",
    unit: "estimated tokens",
    warning: "Heuristic estimate only, NOT a tokenizer count; chars are JS UTF-16 code units. Chinese text would need a different estimator; all rendered text here is ASCII/English.",
  },
  runtime: {
    node: process.version,
    oxcParserVersion: index.runtime.oxcVersion,
    coreDist: index.runtime.coreDist,
  },
  workerPilot: {
    status: "not_run",
    reason: "No worker/LLM calls were made. Completion rate, agent first-location accuracy and real LLM token usage are NOT measured; this probe reports static localization coverage/availability instead.",
  },
  staticMetricsOnly: true,
  limitations: [
    "Self-authored 20-query set on one self-built 79-file repo; not held out, small n, same author as router.",
    "Gold rules/files/contracts/tests derive from the same FeatureMap/OpenAPI/test files the router reads; these are fidelity-to-declared-map metrics, not independent ground truth.",
    "Symbols are manually annotated as essential; a different annotator could choose a different must set.",
    "Token figures are byte/4 estimates, not tokenizer counts; compression compares rendered text against plain full-file text.",
    "No LLM/worker pilot: no completion rate, no first-location-by-agent, no downstream success measurement.",
  ],
};

const output = {
  schemaVersion: PROBE_SCHEMA,
  meta,
  index: {
    stats: index.stats,
    featureMap: { file: index.featureMapFile, version: index.featureMap.version, rules: index.featureMap.rules.map((r) => r.id), validation: index.featureMapValidation },
    contracts: index.contractValidation,
    goldValidation: { ok: true, checkedItems: goldChecks.length, problems: [] },
    routerVersions: { router: ROUTER_VERSION, oxcParser: index.runtime.oxcVersion },
  },
  metrics,
  determinism: {
    contextDigest,
    resultDigest,
    note: "No timestamps/timings/randomness are stored. verify.mjs re-runs evaluate.mjs twice and byte-compares the output.",
  },
  queries: results,
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
const json = `${JSON.stringify(output, null, 2)}\n`;
fs.writeFileSync(outPath, json, "utf8");

const summary = {
  schemaVersion: PROBE_SCHEMA,
  meta,
  digest: { contextDigest, resultDigest },
  metrics,
  queryTable: results.map((r) => {
    const comp = r.category === "primary" ? r.evaluation.compression?.rule ?? null : r.measurements.compression ?? null;
    return {
    id: r.id,
    category: r.category,
    adversarialType: r.adversarialType,
    bucket: r.taskBucket,
    status: r.result.status,
    rule: r.result.rules[0]?.id ?? null,
    symbolCount: r.result.symbols.length,
    ...(comp
      ? {
          symbolEstTokens: comp.symbolEstTokens,
          baselineRuleEstTokens: comp.baselineEstTokens,
          compressionRatio: comp.ratio,
          savingsPct: comp.savingsPct,
        }
      : {}),
    passed: r.evaluation.passed,
    ...(r.category === "primary"
      ? {
          corePass: r.evaluation.corePass,
          symbolRecallAt5: r.evaluation.symbolRecallAt5,
          symbolRecallAt10: r.evaluation.symbolRecallAt10,
          symbolRecallAt20: r.evaluation.symbolRecallAt20,
          firstSymbolAt1: r.evaluation.firstSymbolAt1,
          firstSymbolInTop3: r.evaluation.firstSymbolInTop3,
          focusFileAt1: r.evaluation.firstFileAt1,
          focusFileInTop3: r.evaluation.focusFileInTop3,
          noiseRatio: r.evaluation.noise.symbolNoiseRatio,
          mustSymbolRanks: r.evaluation.mustSymbolRanks,
          missingSymbols: r.evaluation.missingSymbols.map((s) => `${s.file}#${s.name}`),
          missingContracts: r.evaluation.missingContracts,
          missingTests: r.evaluation.missingTests,
          missingImports: r.evaluation.missingImports.map((i) => `${i.from}->${i.to}`),
        }
      : { failedChecks: r.evaluation.failedChecks }),
    };
  }),
};
fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

console.log(`wrote ${path.relative(process.cwd(), outPath)} and ${path.relative(process.cwd(), summaryPath)}`);
console.log(`queries: ${queries.length} (primary ${meta.primaryQueryCount}, adversarial ${meta.adversarialQueryCount})`);
console.log(`primary: usableContext ${metrics.primary.usableQueries}/${metrics.primary.count}, strictPass ${metrics.primary.strictPassQueries}/${metrics.primary.count}`);
console.log(`compression vs rule-file baseline: total ${metrics.primary.compression.ruleFileBaseline.totalBaselineEstTokens} -> ${metrics.primary.compression.ruleFileBaseline.totalSymbolEstTokens} est tokens (${metrics.primary.compression.ruleFileBaseline.weightedCompressionRatio}x, -${metrics.primary.compression.ruleFileBaseline.weightedSavingsPct}%); median ${metrics.primary.compression.ruleFileBaseline.medianCompressionRatio}x`);
console.log(`symbol recall@5/@10/@20: ${metrics.primary.symbolRecall.at5} / ${metrics.primary.symbolRecall.at10} / ${metrics.primary.symbolRecall.at20}`);
console.log(`first file @1: ${metrics.primary.firstFileAt1Rate}; first symbol in top3: ${metrics.primary.firstSymbolInTop3Rate}; noise mean: ${metrics.primary.noise.symbolNoiseRatioMean}`);
console.log(`adversarial isolation: ${metrics.adversarial.passed}/${metrics.adversarial.count} (${metrics.adversarial.passRate})`);
if (metrics.adversarial.failures.length) console.log("adversarial failures:", JSON.stringify(metrics.adversarial.failures, null, 2));
