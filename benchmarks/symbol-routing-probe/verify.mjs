#!/usr/bin/env node
/**
 * Reproducibility / anti-fabrication verifier for the symbol-routing probe.
 *
 *   1. Re-builds the index from S0 and checks source/query digests.
 *   2. Re-renders every stored context and re-computes every gold evaluation
 *      and aggregate metric; compares with results/result.json.
 *   3. Checks every returned symbol/test/contract item against a fresh Oxc /
 *      OpenAPI extraction (exact file, line span, signature, test title).
 *   4. Runs evaluate.mjs twice in fresh processes and byte-compares the outputs
 *      with each other and with the committed result.json (determinism).
 *
 * Usage: node verify.mjs
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { buildIndex } from "./lib/load.mjs";
import { renderContext } from "./lib/render.mjs";
import { evaluatePrimary, evaluateAdversarial, aggregate, estimateText } from "./lib/measure.mjs";

const probeDir = import.meta.dirname;
const resultPath = path.join(probeDir, "results/result.json");
const summaryPath = path.join(probeDir, "results/summary.json");
const queriesPath = path.join(probeDir, "queries.json");
const failures = [];
function check(cond, message) {
  if (!cond) failures.push(message);
}
const sha256 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

const resultText = fs.readFileSync(resultPath, "utf8");
const result = JSON.parse(resultText);
const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
const queryText = fs.readFileSync(queriesPath, "utf8");
const queriesFile = JSON.parse(queryText);
const index = await buildIndex();
const freshRouter = (await import("./lib/router.mjs")).createRouter(index);

// ---- 1. digests / scope ----
check(result.meta.sourceDigest === index.sourceDigest, "sourceDigest mismatch vs fresh index (S0 changed since result.json was generated?)");
check(result.meta.queriesSha256 === sha256(queryText), "queriesSha256 mismatch vs queries.json");
check(result.meta.queryCount === queriesFile.queries.length, "queryCount mismatch");
check(queriesFile.queries.length >= 12 && queriesFile.queries.length <= 20, "query count outside 12-20");
check(queriesFile.queries.filter((q) => q.category === "adversarial").length >= 4, "fewer than 4 adversarial queries");
check(result.meta.workerPilot?.status === "not_run", "workerPilot must be explicitly not_run");
check(result.meta.staticMetricsOnly === true, "staticMetricsOnly must be true");
check(index.parseFailures.length === 0, "fresh Oxc parse failures");
check(index.featureMapValidation.issues.length === 0, "fresh FeatureMap validation issues");
check(resultText === `${JSON.stringify(result, null, 2)}\n`, "result.json is not canonical pretty JSON");
for (const forbidden of ["completionRate", "firstLocationAccuracy", "taskSuccessRate"]) {
  check(!resultText.includes(forbidden), `result.json must not contain fabricated worker metric "${forbidden}"`);
}

// ---- helpers to compare stored vs fresh ----
const symbolKey = (s) => `${s.file}#${s.qualifiedName}`;
let checkedSymbols = 0;
let checkedTests = 0;
let checkedContracts = 0;
const recomputedEvaluations = [];

for (const stored of result.queries) {
  const entry = queriesFile.queries.find((q) => q.id === stored.id);
  check(Boolean(entry), `stored query ${stored.id} missing from queries.json`);
  if (!entry) continue;
  check(JSON.stringify(entry.gold) === JSON.stringify(stored.gold), `${stored.id}: stored gold differs from queries.json`);

  // fresh routing must reproduce the stored context and render exactly
  const { context } = freshRouter.build(entry.query);
  const freshRender = renderContext(context, { repoLabel: index.roots.s0Rel });
  check(JSON.stringify(context) === JSON.stringify(stored.result), `${stored.id}: fresh routing context differs from stored result`);
  check(freshRender === stored.render, `${stored.id}: fresh render differs from stored render`);
  check(estimateText(stored.render).estTokens === estimateText(freshRender).estTokens, `${stored.id}: token estimate mismatch`);

  const ctx = stored.result;
  // every returned symbol must exist in the fresh Oxc extraction with identical span/signature
  for (const sym of [...ctx.symbols, ...ctx.oneHop.importedSymbols]) {
    const fresh = (index.symbolsByFile.get(sym.file) ?? []).find((s) => s.qualifiedName === sym.qualifiedName);
    check(Boolean(fresh), `${stored.id}: returned symbol ${symbolKey(sym)} is not in fresh Oxc extraction`);
    if (fresh) {
      check(sym.startLine === fresh.startLine && sym.endLine === fresh.endLine, `${stored.id}: symbol ${symbolKey(sym)} line span differs from fresh Oxc extraction`);
      check(sym.signature === fresh.signature, `${stored.id}: symbol ${symbolKey(sym)} signature differs from fresh Oxc extraction`);
      check(sym.kind === fresh.kind, `${stored.id}: symbol ${symbolKey(sym)} kind differs from fresh Oxc extraction`);
      const span = index.read(sym.file).slice(fresh.start, fresh.end);
      check(span.length > 0, `${stored.id}: empty source span for ${symbolKey(sym)}`);
      checkedSymbols += 1;
    }
  }
  // every returned test must exist in the fresh Oxc extraction
  for (const test of ctx.tests) {
    const fresh = (index.extracted.byFile.get(test.file)?.tests ?? []).find((t) => t.line === test.line && t.name === test.name);
    check(Boolean(fresh), `${stored.id}: returned test ${test.file}:${test.line} "${test.name}" is not in fresh Oxc extraction`);
    if (fresh) {
      check(fresh.fullName === test.fullName, `${stored.id}: test fullName mismatch ${test.file}:${test.line}`);
      checkedTests += 1;
    }
  }
  // every contract operation/schema field must exist in the fresh contract projection
  for (const contract of ctx.contracts) {
    const fresh = index.contracts.get(contract.file);
    check(Boolean(fresh), `${stored.id}: returned contract file ${contract.file} is not in fresh OpenAPI loading`);
    if (!fresh) continue;
    for (const op of contract.operations) {
      check(fresh.operations.some((o) => o.method === op.method && o.path === op.path && o.operationId === op.operationId), `${stored.id}: returned operation ${op.method} ${op.path} not in fresh contract projection`);
      checkedContracts += 1;
    }
    for (const schema of contract.schemas) {
      const freshSchema = fresh.schemaMap[schema.name];
      check(Boolean(freshSchema), `${stored.id}: returned schema ${schema.name} not in fresh contract projection`);
      if (freshSchema) {
        check(JSON.stringify(freshSchema.fields) === JSON.stringify(schema.fields), `${stored.id}: schema ${schema.name} fields differ from fresh contract projection`);
        checkedContracts += 1;
      }
    }
  }
  // recompute evaluation and require exact match
  const recomputed = entry.category === "primary" ? evaluatePrimary(index, entry, ctx, stored.render) : evaluateAdversarial(index, entry, ctx, stored.render);
  check(JSON.stringify(recomputed) === JSON.stringify(stored.evaluation), `${stored.id}: stored evaluation does not match recomputation`);
  recomputedEvaluations.push({ ...stored, evaluation: recomputed });
}

// ---- 2. aggregate metrics recomputed ----
const recomputedMetrics = aggregate(recomputedEvaluations);
check(JSON.stringify(recomputedMetrics) === JSON.stringify(result.metrics), "aggregate metrics do not match recomputation");
check(JSON.stringify(summary.metrics) === JSON.stringify(result.metrics), "summary.json metrics differ from result.json metrics");
check(
  summary.digest.contextDigest === result.determinism.contextDigest && summary.digest.resultDigest === result.determinism.resultDigest,
  "summary digest differs from result.json determinism block"
);

// ---- 3. determinism: two fresh processes must byte-match each other and result.json ----
const tmpA = path.join(probeDir, "results/_verify-a.json");
const tmpB = path.join(probeDir, "results/_verify-b.json");
const tmpAS = path.join(probeDir, "results/_verify-a-summary.json");
const tmpBS = path.join(probeDir, "results/_verify-b-summary.json");
const evaluatePath = path.join(probeDir, "evaluate.mjs");
for (const [out, sum] of [[tmpA, tmpAS], [tmpB, tmpBS]]) {
  const run = spawnSync(process.execPath, [evaluatePath, "--out", out, "--summary", sum], { cwd: probeDir, encoding: "utf8" });
  check(run.status === 0, `fresh evaluate run failed (${run.status}): ${(run.stderr ?? "").slice(0, 300)}`);
}
let deterministic = false;
if (fs.existsSync(tmpA) && fs.existsSync(tmpB)) {
  const a = fs.readFileSync(tmpA, "utf8");
  const b = fs.readFileSync(tmpB, "utf8");
  deterministic = a === b && a === resultText;
  check(a === b, "two fresh evaluate runs produced different bytes (non-deterministic)");
  check(a === resultText, "fresh evaluate output differs from committed results/result.json (re-run evaluate.mjs and re-verify)");
  check(fs.readFileSync(tmpAS, "utf8") === fs.readFileSync(tmpBS, "utf8"), "two fresh summary outputs differ");
} else {
  failures.push("determinism temp outputs missing");
}
for (const f of [tmpA, tmpB, tmpAS, tmpBS]) {
  try {
    fs.unlinkSync(f);
  } catch {
    // ignore
  }
}

// ---- report ----
const nPrimary = result.queries.filter((q) => q.category === "primary").length;
const nAdv = result.queries.length - nPrimary;
if (failures.length === 0) {
  console.log(`PASS verify.mjs`);
  console.log(`  queries: ${result.queries.length} (${nPrimary} primary, ${nAdv} adversarial), counts by adversarial type: ${JSON.stringify(recomputedMetrics.adversarial.byType)}`);
  console.log(`  fresh Oxc/OpenAPI provenance: ${checkedSymbols} symbol instances, ${checkedTests} test instances, ${checkedContracts} contract items matched exactly`);
  console.log(`  fresh routing + render reproduced all ${result.queries.length} contexts; evaluations and aggregate metrics recomputed identically`);
  console.log(`  determinism: two fresh evaluate.mjs processes byte-identical and equal to results/result.json`);
  console.log(`  workerPilot: not_run (no completion rate / agent localization claimed)`);
  process.exit(0);
} else {
  console.error(`FAIL verify.mjs (${failures.length} problems)`);
  for (const f of failures) console.error(` - ${f}`);
  process.exit(1);
}
