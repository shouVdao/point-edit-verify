#!/usr/bin/env node
/**
 * Symbol-level context router CLI.
 *
 * Single query:
 *   node cli.mjs --repo benchmarks/midsize-commerce-probe --query "server/domains/inventory/service.ts"
 *   node cli.mjs --repo benchmarks/midsize-commerce-probe --query "/api/refunds/rf-0001/complete" --method POST
 *   node cli.mjs --repo benchmarks/midsize-commerce-probe --query "refund.transaction-boundary"
 *   node cli.mjs --repo benchmarks/midsize-commerce-probe --query "OrderSummary component" --domain checkout
 *   node cli.mjs ... --json
 *
 * Batch:
 *   node cli.mjs --repo benchmarks/midsize-commerce-probe --batch queries.json [--out out.jsonl]
 *
 * Query keys (JSON batch or --query): input (or query), optional kind
 * (file|route|invariant|component|text), domain hint, method (route).
 * Output is deterministic compact text; every symbol carries file + line span
 * + source signature, every test carries file + line + full public title.
 */

import fs from "node:fs";
import path from "node:path";
import { buildIndex } from "./lib/load.mjs";
import { createRouter } from "./lib/router.mjs";
import { renderContext } from "./lib/render.mjs";
import { estimateText } from "./lib/measure.mjs";

function usage() {
  console.error(`Usage:
  node cli.mjs --repo <s0-dir> --query <file|route|invariant|text> [--kind <kind>] [--domain <d>] [--method <M>] [--json]
  node cli.mjs --repo <s0-dir> --batch <queries.json> [--out <file.jsonl>] [--json]
Options:
  --kind     force query kind: file | route | invariant | component | text (auto-detected otherwise)
  --domain   domain hint used only to disambiguate (checkout|inventory|billing|refund|notifications)
  --method   HTTP method for route queries (e.g. POST)
  --json     emit JSON {query, result, render, measurement} instead of text context
  --batch    run every query in a queries JSON file ({queries:[...]}) and emit JSONL
  --out      write batch JSONL to a file instead of stdout`);
}

const args = process.argv.slice(2);
function arg(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--") ? args[idx + 1] : fallback;
}
const hasFlag = (name) => args.includes(`--${name}`);

if (hasFlag("help") || args.length === 0) {
  usage();
  process.exit(args.length === 0 ? 2 : 0);
}
const repoArg = arg("repo", undefined);
const index = await buildIndex({ repoArg });
if (index.featureMapValidation.issues.length > 0) {
  console.error(`FeatureMap validation issues: ${index.featureMapValidation.issues.join("; ")}`);
  process.exit(1);
}
const router = createRouter(index);
const repoLabel = index.roots.s0Rel;

function runOne(query) {
  const { context } = router.build(query);
  const render = renderContext(context, { repoLabel });
  return { query, result: context, render, measurement: estimateText(render) };
}

const batchPath = arg("batch", undefined);
if (batchPath) {
  const file = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), batchPath), "utf8"));
  const list = Array.isArray(file) ? file : file.queries ?? [];
  const lines = [];
  for (const entry of list) {
    const q = entry.query ?? { kind: entry.kind, input: entry.input, domain: entry.domain, method: entry.method };
    const { context } = router.build(q);
    const render = renderContext(context, { repoLabel });
    lines.push(JSON.stringify({ id: entry.id ?? null, query: q, result: context, render, measurement: estimateText(render) }));
  }
  const out = `${lines.join("\n")}\n`;
  const outPath = arg("out", undefined);
  if (outPath) {
    fs.writeFileSync(path.resolve(process.cwd(), outPath), out, "utf8");
    console.error(`wrote ${lines.length} routed queries to ${outPath}`);
  } else {
    process.stdout.write(out);
  }
  process.exit(0);
}

const input = arg("query", undefined);
if (!input) {
  usage();
  process.exit(2);
}
const query = {
  input,
  ...(arg("kind", undefined) ? { kind: arg("kind") } : {}),
  ...(arg("domain", undefined) ? { domain: arg("domain") } : {}),
  ...(arg("method", undefined) ? { method: arg("method") } : {}),
};
const out = runOne(query);
if (hasFlag("json")) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
else process.stdout.write(out.render);
