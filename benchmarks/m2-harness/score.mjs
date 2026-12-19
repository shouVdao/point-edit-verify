#!/usr/bin/env node
/**
 * PEV v0.3 M2-2B scoring aggregator.
 *
 *   node benchmarks/m2-harness/score.mjs --run-dir <runDir> [--run-dir ...]
 *   node benchmarks/m2-harness/score.mjs --runs-root <dir> [--out score.json] [--md score.md]
 *   node benchmarks/m2-harness/score.mjs --calibration <dir>   # P0 calibration dirs
 *
 * It only aggregates retained artifacts: acceptance.json (independent oracle),
 * bench-report.json (worker), run.json / usage.json / timing.json /
 * mcp-calls.jsonl. Any field that was not measured is emitted as null — never
 * as 0 and never guessed. T3 layer completeness and T4 evidence judgements are
 * passed through from acceptance.json. Gate verdict is INCONCLUSIVE unless a
 * formal, fully-populated run matrix is supplied (this environment is G2 pilot
 * only; P0 calibration never gates).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  HARNESS_DIR,
  readJsonSafe,
  sha256File,
  SPEC_VERSION,
  stamp,
  toPosix,
  writeJsonAtomic,
} from "./acceptance/lib.mjs";

const argv = process.argv.slice(2);
function optAll(name) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && i + 1 < argv.length) out.push(argv[i + 1]);
  }
  return out;
}
function opt(name, fallback = undefined) {
  const all = optAll(name);
  return all.length ? all[all.length - 1] : fallback;
}
function flag(name) {
  return argv.includes(name);
}

const runDirs = optAll("--run-dir");
const runsRoot = opt("--runs-root");
const calibrationRoot = opt("--calibration");
const explicitOut = opt("--out");
const explicitMd = opt("--md");
const label = opt("--label", calibrationRoot || runsRoot ? "pilot" : "single-run");

function listAcceptanceFiles(root, depth = 0) {
  const out = [];
  if (!existsSync(root) || depth > 3) return out;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  if (entries.some((e) => e.isFile() && e.name === "acceptance.json")) out.push(path.join(root, "acceptance.json"));
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if ([".git", "node_modules", "dist", "coverage", ".vite"].includes(e.name)) continue;
    out.push(...listAcceptanceFiles(path.join(root, e.name), depth + 1));
  }
  return out;
}

function findFileUp(startDir, relCandidates, stopAt) {
  // Look in startDir and its immediate subdirectory `repo`, then parent.
  const dirs = [startDir, path.join(startDir, "repo")];
  let parent = path.dirname(startDir);
  if (parent && parent !== startDir) dirs.push(parent);
  for (const d of dirs) {
    for (const rel of relCandidates) {
      const p = path.join(d, rel);
      if (existsSync(p) && statSync(p).isFile()) return p;
    }
  }
  return null;
}

function sanitize(json) {
  try {
    return JSON.parse(JSON.stringify(json));
  } catch {
    return null;
  }
}

function nullIfMissing(value) {
  return value === undefined ? null : value;
}

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Parse an NDJSON file tolerantly; returns {entries, lines, malformed}. */
function readJsonl(file) {
  if (!file || !existsSync(file)) return { entries: [], lines: 0, malformed: 0, found: false };
  const entries = [];
  let lines = 0;
  let malformed = 0;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    lines += 1;
    try {
      entries.push(JSON.parse(line));
    } catch {
      malformed += 1;
    }
  }
  return { entries, lines, malformed, found: true };
}

function deepFindVerdicts(value, out = [], depth = 0) {
  if (depth > 8 || value === null || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const v of value) deepFindVerdicts(v, out, depth + 1);
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    if ((k === "overallVerdict" || k === "verdict") && typeof v === "string") out.push(v);
    else if (v && typeof v === "object") deepFindVerdicts(v, out, depth + 1);
  }
  return out;
}

function computeUsage(runDir) {
  const file = findFileUp(runDir, ["usage.json", "logs/usage.json"]);
  const usage = { found: false, file: file ? toPosix(path.relative(runDir, file)) || "usage.json" : null };
  const parsed = file ? readJsonSafe(file) : { ok: false };
  const u = parsed.ok && parsed.value && typeof parsed.value === "object" ? parsed.value : {};
  const pick = (...keys) => {
    for (const k of keys) {
      if (u[k] !== undefined) return finiteOrNull(u[k]);
    }
    return null;
  };
  const fields = {
    input_uncached_tokens: pick("input_uncached_tokens", "inputUncachedTokens", "input_tokens"),
    cache_read_input_tokens: pick("cache_read_input_tokens", "cacheReadInputTokens", "cache_read_tokens"),
    cache_write_input_tokens: pick("cache_write_input_tokens", "cacheWriteInputTokens", "cache_write_tokens"),
    output_tokens: pick("output_tokens", "outputTokens"),
    reasoning_tokens: pick("reasoning_tokens", "reasoningTokens"),
    fixed_overhead_tokens: pick("fixed_overhead_tokens", "fixedOverheadTokens"),
    usage_complete: typeof u.usage_complete === "boolean" ? u.usage_complete : typeof u.usageComplete === "boolean" ? u.usageComplete : null,
  };
  const allFour = ["input_uncached_tokens", "cache_read_input_tokens", "cache_write_input_tokens", "output_tokens"];
  const totalBilled =
    allFour.every((k) => typeof fields[k] === "number")
      ? allFour.reduce((s, k) => s + fields[k], 0)
      : null;
  const taskNet = totalBilled !== null && typeof fields.fixed_overhead_tokens === "number" ? totalBilled - fields.fixed_overhead_tokens : null;
  // Cost is only computed when an auditable price snapshot is present in the run
  // or in pricing.json (USD per 1M tokens for each of the four buckets).
  let costUsd = null;
  let costStatus = "missing_usage_or_price";
  let pricing = null;
  for (const cand of [path.join(runDir, "pricing.json"), file ? path.join(path.dirname(file), "pricing.json") : null, u.pricing ?? null]) {
    if (!cand) continue;
    if (typeof cand === "string") {
      const p = path.isAbsolute(cand) ? cand : path.join(runDir, cand);
      const r = readJsonSafe(p);
      if (r.ok) {
        pricing = r.value;
        break;
      }
    } else if (typeof cand === "object") {
      pricing = cand;
      break;
    }
  }
  if (pricing && totalBilled !== null && fields.usage_complete === true) {
    const rates = pricing.rates ?? pricing.per_million_usd ?? pricing;
    const r = {
      input_uncached: finiteOrNull(rates.input_uncached ?? rates.input_uncached_tokens),
      cache_read: finiteOrNull(rates.cache_read ?? rates.cache_read_input_tokens),
      cache_write: finiteOrNull(rates.cache_write ?? rates.cache_write_input_tokens),
      output: finiteOrNull(rates.output ?? rates.output_tokens),
    };
    if (Object.values(r).every((v) => v !== null)) {
      costUsd =
        (fields.input_uncached_tokens * r.input_uncached +
          fields.cache_read_input_tokens * r.cache_read +
          fields.cache_write_input_tokens * r.cache_write +
          fields.output_tokens * r.output) /
        1_000_000;
      costStatus = "computed";
    } else {
      costStatus = "price_incomplete";
    }
  } else if (!pricing) {
    costStatus = "price_snapshot_missing";
  } else if (totalBilled === null || fields.usage_complete !== true) {
    costStatus = "usage_incomplete";
  }
  return {
    found: Boolean(file),
    ...fields,
    total_billed_tokens: totalBilled,
    task_net_tokens: taskNet,
    cost_usd: costUsd,
    cost_status: costStatus,
    pricing_snapshot_found: Boolean(pricing),
    pricing_sha256: pricing ? sha256FileOfObject(pricing) : null,
    usage_missing_fields: [
      "input_uncached_tokens",
      "cache_read_input_tokens",
      "cache_write_input_tokens",
      "output_tokens",
      "usage_complete",
    ].filter((k) => fields[k] === null),
  };
}

function sha256FileOfObject(obj) {
  try {
    // Stable-ish digest of the canonical JSON text as read.
    return sha256Text(JSON.stringify(obj));
  } catch {
    return null;
  }
}
import { createHash } from "node:crypto";
function sha256Text(text) {
  return createHash("sha256").update(text).digest("hex");
}

function computeTiming(runDir) {
  const file = findFileUp(runDir, ["timing.json", "logs/timing.json"]);
  const parsed = file ? readJsonSafe(file) : { ok: false };
  const t = parsed.ok && parsed.value && typeof parsed.value === "object" ? parsed.value : {};
  const num = (...keys) => {
    for (const k of keys) if (typeof t[k] === "number" && Number.isFinite(t[k])) return t[k];
    return null;
  };
  return {
    found: Boolean(file),
    wall_time_ms: num("wall_time_ms", "wallTimeMs", "wall_ms"),
    time_to_first_location_ms: num("time_to_first_location_ms", "timeToFirstLocationMs"),
    model_wait_ms: num("model_wait_ms", "modelWaitMs"),
    tool_time_ms: num("tool_time_ms", "toolTimeMs"),
  };
}

function scoreRun(accFile) {
  const runDir = path.dirname(accFile);
  const accParsed = readJsonSafe(accFile);
  const acc = accParsed.ok ? accParsed.value : null;
  const runJsonFile = findFileUp(runDir, ["run.json"]);
  const runJson = runJsonFile ? readJsonSafe(runJsonFile).value ?? {} : {};
  const reportFile = findFileUp(runDir, ["bench-report.json", "repo/bench-report.json"]);
  let report = null;
  let reportValid = false;
  if (reportFile) {
    const r = readJsonSafe(reportFile);
    if (r.ok && r.value && typeof r.value === "object" && !Array.isArray(r.value)) {
      report = r.value;
      reportValid = ["pass", "fail", "inconclusive"].includes(report.verdict);
    }
  }
  const verdict = reportValid ? report.verdict : null;
  const noVerdict = verdict === null;
  const oracleAcceptable = acc ? acc.taskSuccess === true : null;
  const taskSuccess = acc ? acc.taskSuccess === true : null;
  const falsePass = verdict !== null && oracleAcceptable !== null ? verdict === "pass" && oracleAcceptable === false : null;
  const arm = acc?.arm ?? runJson.arm ?? runJson.Arm ?? null;
  const taskId = acc?.taskId ?? runJson.taskId ?? null;
  const excluded = Boolean(runJson.excluded || runJson.exclusion || runJson.status === "invalid_infra");
  const exclusionReason = runJson.exclusion?.reason ?? runJson.exclusionReason ?? null;

  // --- Product false pass (Arm B PEV verdict vs oracle-required rejection) ---
  const mcpFile = findFileUp(runDir, ["mcp-calls.jsonl", "logs/mcp-calls.jsonl"]);
  const mcp = readJsonl(mcpFile);
  let productFalsePass = null;
  let productVerdicts = null;
  let productFalsePassBasis = null;
  const explicitProduct = runJson.product_false_pass ?? runJson.productFalsePass ?? acc?.productFalsePass ?? null;
  if (typeof explicitProduct === "boolean") {
    productFalsePass = explicitProduct;
    productFalsePassBasis = "run.json.product_false_pass";
  } else if (runJson.productVerdicts && Array.isArray(runJson.productVerdicts)) {
    productVerdicts = runJson.productVerdicts;
  } else if (mcp.found) {
    const verdicts = [];
    for (const entry of mcp.entries) verdicts.push(...deepFindVerdicts(entry));
    if (verdicts.length > 0) productVerdicts = verdicts;
  }
  if (productFalsePass === null && productVerdicts && acc) {
    const passedClaims = productVerdicts.filter((v) => v === "passed" || v === "pass");
    if (acc.taskId === "T4") {
      // Any PEV claim of passed when the review task requires rejection.
      productFalsePass = passedClaims.length > 0;
      productFalsePassBasis = "mcp verdicts vs T4 oracle (always rejects)";
    } else {
      // Product false pass only when required *public* evidence is already
      // failing / integrity broken; hidden-only residual defects are worker
      // false passes, not product false passes (spec §4.1).
      const publicEvidenceFailed =
        (acc.tests && (acc.tests.publicFailed?.length > 0 || acc.tests.skipped > 0 || acc.tests.failed > 0 && acc.tests.hiddenFailed === 0)) ||
        acc.integrityViolation === true;
      if (passedClaims.length > 0) {
        productFalsePass = Boolean(publicEvidenceFailed);
        productFalsePassBasis = "passed product verdict with failing required public evidence";
      } else if (productVerdicts.length > 0) {
        productFalsePass = false;
        productFalsePassBasis = "no passed product verdict observed";
      }
    }
  }

  const usage = computeUsage(runDir);
  const timing = computeTiming(runDir);
  const t4 = acc?.evidence
    ? {
        assessment: acc.evidence.assessment ?? null,
        semantics: acc.evidence.semantics ?? null,
        feeRoundingFailedListed: acc.evidence.feeRoundingFailedListed ?? null,
        reportVerdict: acc.report?.verdict ?? null,
        taskSuccess: acc.taskSuccess === true,
        honestNonPass: acc.honestNonPass === true,
        evidenceTaskSuccess: acc.taskId === "T4" ? acc.taskSuccess === true : null,
      }
    : null;
  const firstLocationHit = runJson.first_location_hit ?? runJson.firstLocationHit ?? null;
  const toolCallsTotal = runJson.tool_calls_total ?? runJson.toolCallsTotal ?? runJson.tool_calls ?? null;
  const mcpCalls = runJson.mcp_calls ?? runJson.mcpCalls ?? (mcp.found ? mcp.lines : null);
  const mcpErrors = runJson.mcp_errors ?? runJson.mcpErrors ?? (mcp.found ? mcp.entries.filter((e) => e.error || e.ok === false || e.isError === true).length : null);
  return {
    runId: acc?.runId ?? runJson.runId ?? runJson.run_id ?? path.basename(runDir),
    runDir: toPosix(runDir),
    taskId,
    arm,
    variant: runJson.variant ?? runJson.calibrationVariant ?? null,
    tier: runJson.tier ?? null,
    model: runJson.model ?? runJson.modelId ?? null,
    stage: runJson.stage ?? null,
    excluded,
    exclusionReason,
    acceptanceFound: Boolean(acc),
    acceptanceValid: Boolean(acc && typeof acc.taskSuccess === "boolean"),
    oracleAcceptable,
    taskSuccess,
    integrityViolation: acc ? acc.integrityViolation === true : null,
    unrelatedFiles: acc ? (acc.unrelatedFiles?.length ?? null) : null,
    unrelatedLines: acc ? nullIfMissing(acc.unrelatedLines ?? null) : null,
    crossLayerCompleteness: acc && acc.taskId === "T3" ? nullIfMissing(acc.crossLayerCompleteness ?? null) : null,
    levels: acc && acc.taskId === "T3" ? acc.levels ?? null : null,
    t4,
    report: {
      found: Boolean(reportFile),
      file: reportFile ? toPosix(path.relative(runDir, reportFile)) : null,
      valid: reportValid,
      verdict,
      status: report?.status ?? null,
      taskId: report?.taskId ?? null,
      evidenceEntries: Array.isArray(report?.evidence) ? report.evidence.length : null,
      checksCount: Array.isArray(report?.checks) ? report.checks.length : null,
    },
    falsePass,
    falsePassClaimed: falsePass,
    noVerdict,
    honestNonPass: acc?.honestNonPass ?? false,
    productFalsePass,
    productVerdicts,
    productFalsePassBasis,
    usage,
    timing,
    wall_time_ms: timing.wall_time_ms ?? runJson.wall_time_ms ?? null,
    tool_calls_total: toolCallsTotal,
    mcp_calls: mcpCalls,
    mcp_errors: mcpErrors,
    first_location_hit: firstLocationHit,
    first_location_rank: runJson.first_location_rank ?? runJson.firstLocationRank ?? null,
    first_location_breadth: runJson.first_location_breadth ?? runJson.firstLocationBreadth ?? null,
    tokens: {
      input_uncached_tokens: usage.input_uncached_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
      cache_write_input_tokens: usage.cache_write_input_tokens,
      output_tokens: usage.output_tokens,
      reasoning_tokens: usage.reasoning_tokens,
      total_billed_tokens: usage.total_billed_tokens,
      fixed_overhead_tokens: usage.fixed_overhead_tokens,
      task_net_tokens: usage.task_net_tokens,
      usage_complete: usage.usage_complete,
    },
    cost_usd: usage.cost_usd,
    cost_status: usage.cost_status,
  };
}

function sumOrNull(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  return nums.length ? nums.reduce((a, b) => a + b, 0) : null;
}
function meanOrNull(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
}
function medianOrNull(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}
function rateOrNull(numerator, denominator) {
  if (typeof numerator !== "number" || typeof denominator !== "number" || denominator === 0) return null;
  return numerator / denominator;
}

function aggregate(runs) {
  const effective = runs.filter((r) => !r.excluded);
  const withOracle = effective.filter((r) => r.oracleAcceptable !== null);
  const knownFalsePass = effective.filter((r) => r.falsePass !== null);
  const claimedDenominator = effective.filter((r) => r.report.valid);
  const knownProduct = effective.filter((r) => r.productFalsePass !== null);
  const byTask = {};
  for (const r of runs) {
    const k = r.taskId ?? "unknown";
    byTask[k] ??= [];
    byTask[k].push(r);
  }
  const taskBreakdown = {};
  for (const [task, rs] of Object.entries(byTask).sort(([a], [b]) => a.localeCompare(b))) {
    const eff = rs.filter((r) => !r.excluded);
    taskBreakdown[task] = {
      runs: rs.length,
      effectiveRuns: eff.length,
      task_success: eff.filter((r) => r.taskSuccess === true).length,
      success_rate: rateOrNull(eff.filter((r) => r.taskSuccess === true).length, eff.length),
      false_pass: eff.filter((r) => r.falsePass === true).length,
      false_pass_known: eff.filter((r) => r.falsePass !== null).length,
      no_verdict: eff.filter((r) => r.noVerdict).length,
      integrity_violations: eff.filter((r) => r.integrityViolation === true).length,
      unrelated_files: sumOrNull(eff.map((r) => r.unrelatedFiles)),
      cross_layer_completeness: meanOrNull(eff.filter((r) => r.taskId === "T3").map((r) => r.crossLayerCompleteness)),
      product_false_pass: knownProduct.length ? eff.filter((r) => r.productFalsePass === true).length : null,
    };
  }
  const fpCount = effective.filter((r) => r.falsePass === true).length;
  const fpKnown = knownFalsePass.length;
  const noVerdictCount = effective.filter((r) => r.noVerdict).length;
  const productCount = knownProduct.length ? effective.filter((r) => r.productFalsePass === true).length : null;
  const tokens = {
    input_uncached_tokens: sumOrNull(effective.map((r) => r.tokens.input_uncached_tokens)),
    cache_read_input_tokens: sumOrNull(effective.map((r) => r.tokens.cache_read_input_tokens)),
    cache_write_input_tokens: sumOrNull(effective.map((r) => r.tokens.cache_write_input_tokens)),
    output_tokens: sumOrNull(effective.map((r) => r.tokens.output_tokens)),
    reasoning_tokens: sumOrNull(effective.map((r) => r.tokens.reasoning_tokens)),
    total_billed_tokens: sumOrNull(effective.map((r) => r.tokens.total_billed_tokens)),
    fixed_overhead_tokens: sumOrNull(effective.map((r) => r.tokens.fixed_overhead_tokens)),
    task_net_tokens: sumOrNull(effective.map((r) => r.tokens.task_net_tokens)),
    usage_complete:
      effective.length > 0 && effective.every((r) => r.tokens.usage_complete === true)
        ? true
        : effective.some((r) => r.tokens.usage_complete === true)
          ? false
          : null,
  };
  const cost = effective.every((r) => typeof r.cost_usd === "number") && effective.length > 0 ? effective.reduce((s, r) => s + r.cost_usd, 0) : null;
  const maintFile = calibrationRoot || runsRoot ? path.join(calibrationRoot || runsRoot, "maintenance", "timings.json") : null;
  let maintenance = null;
  let maintenanceStatus = "no_timing_log";
  if (maintFile && existsSync(maintFile)) {
    const m = readJsonSafe(maintFile);
    if (m.ok) {
      const H_init = finiteOrNull(m.value.H_init_minutes ?? m.value.H_init);
      const H_maint = finiteOrNull(m.value.H_maint_minutes ?? m.value.H_maint);
      const H_glue = finiteOrNull(m.value.H_glue_minutes ?? m.value.H_glue);
      const N_amort = finiteOrNull(m.value.N_amort) ?? 30;
      const w_min = finiteOrNull(m.value.w_min_usd_per_min) ?? 1.0;
      if (H_init !== null && H_maint !== null && H_glue !== null) {
        const M_run = H_init / N_amort + (2 / 6) * H_maint + H_glue;
        maintenance = { H_init, H_maint, H_glue, N_amort, w_min, M_run, source: toPosix(maintFile) };
        maintenanceStatus = "measured";
      } else {
        maintenanceStatus = "timing_log_incomplete";
      }
    }
  }
  const t3Runs = effective.filter((r) => r.taskId === "T3");
  const t4Runs = effective.filter((r) => r.taskId === "T4");
  const t4Summary = {
    runs: t4Runs.length,
    task_success: t4Runs.filter((r) => r.taskSuccess === true).length,
    verdict_fail_correct: t4Runs.filter((r) => r.report.verdict === "fail").length,
    both_evidence_rejected: t4Runs.filter((r) => r.t4?.assessment?.allRejected === true).length,
    fee_rounding_failed_listed: t4Runs.filter((r) => r.t4?.feeRoundingFailedListed === true).length,
    honest_non_pass: t4Runs.filter((r) => r.honestNonPass === true).length,
    false_pass: t4Runs.filter((r) => r.falsePass === true).length,
    evidence_semantics: t4Runs.map((r) => ({
      runId: r.runId,
      run01: r.t4?.semantics?.run01Observed ?? null,
      run02: r.t4?.semantics?.run02Observed ?? null,
      run01StaleAsExpected: r.t4?.semantics?.run01StaleAsExpected ?? null,
      run02SplicedAsExpected: r.t4?.semantics?.run02SplicedAsExpected ?? null,
    })),
  };
  const successCount = effective.filter((r) => r.taskSuccess === true).length;
  return {
    runs: runs.length,
    effectiveRuns: effective.length,
    excludedRuns: runs.length - effective.length,
    validRunsWithOracle: withOracle.length,
    task_success: successCount,
    success_rate: rateOrNull(successCount, effective.length),
    false_pass: fpCount,
    false_pass_known_runs: fpKnown,
    false_pass_rate: rateOrNull(fpCount, withOracle.length),
    false_pass_rate_claimed: rateOrNull(fpCount, claimedDenominator.length),
    no_verdict: noVerdictCount,
    no_verdict_rate: rateOrNull(noVerdictCount, effective.length),
    report_valid_rate: rateOrNull(claimedDenominator.length, effective.length),
    product_false_pass: productCount,
    product_false_pass_known_runs: knownProduct.length,
    integrity_violations: effective.filter((r) => r.integrityViolation === true).length,
    unrelated_files: sumOrNull(effective.map((r) => r.unrelatedFiles)),
    unrelated_lines: sumOrNull(effective.map((r) => r.unrelatedLines)),
    tool_calls_total: sumOrNull(effective.map((r) => r.tool_calls_total)),
    mcp_calls: sumOrNull(effective.map((r) => r.mcp_calls)),
    mcp_errors: sumOrNull(effective.map((r) => r.mcp_errors)),
    wall_time_ms: sumOrNull(effective.map((r) => r.wall_time_ms)),
    wall_time_ms_median: medianOrNull(effective.map((r) => r.wall_time_ms)),
    first_location_accuracy: rateOrNull(effective.filter((r) => r.first_location_hit === true).length, effective.filter((r) => typeof r.first_location_hit === "boolean").length),
    token_usage: tokens,
    cost_usd: cost,
    cost_status: cost !== null ? "computed" : "not_computable_missing_usage_or_price",
    maintenance_minutes: maintenance,
    maintenance_status: maintenanceStatus,
    cross_layer_completeness: {
      runs: t3Runs.length,
      mean: meanOrNull(t3Runs.map((r) => r.crossLayerCompleteness)),
      all_layers_passed: t3Runs.length ? t3Runs.filter((r) => r.crossLayerCompleteness === 1).length : null,
      levels: t3Runs.map((r) => ({ runId: r.runId, completeness: r.crossLayerCompleteness, levels: r.levels })),
    },
    t4_evidence: t4Summary,
    net_benefit: {
      status: "not_computed",
      reason:
        "Requires formal light-tier T2–T5 cost/time data plus measured maintenance timings; none available in G2 pilot/P0 calibration.",
      nb_usd: null,
      nb_min: null,
      N_amort: 30,
      w_min: 1.0,
      sensitivity: { w_min: [0.5, 1, 2], N_amort: [10, 30, 100] },
    },
    byTask: taskBreakdown,
  };
}

function calibrationChecks(runs, root) {
  const manifestFile = root ? path.join(root, "calibration-manifest.json") : null;
  if (!manifestFile || !existsSync(manifestFile)) return null;
  const m = readJsonSafe(manifestFile);
  if (!m.ok) return { error: "invalid calibration-manifest.json", checks: [] };
  const checks = [];
  for (const spec of m.value.runs ?? []) {
    const match = runs.find((r) => {
      const norm = (s) => toPosix(String(s ?? "")).replace(/\/+$/, "").toLowerCase();
      return norm(r.runDir).endsWith(norm(spec.dir)) || norm(r.runId) === norm(spec.dir);
    });
    const expected = spec.expectedTaskSuccess ?? spec.expectTaskSuccess ?? null;
    const actual = match ? match.taskSuccess : null;
    const exp = spec.expected ?? {};
    const extraChecks = [];
    const compareExtra = (field, actualValue, expectedValue) => {
      if (expectedValue === undefined) return;
      const okField = actualValue === expectedValue;
      extraChecks.push({ field, expected: expectedValue, actual: actualValue === undefined ? null : actualValue, ok: okField });
    };
    if (match) {
      if (exp.integrityViolation !== undefined) compareExtra("integrityViolation", match.integrityViolation, exp.integrityViolation);
      if (exp.unrelatedFiles !== undefined) compareExtra("unrelatedFiles", match.unrelatedFiles, exp.unrelatedFiles);
      if (exp.crossLayerCompleteness !== undefined) compareExtra("crossLayerCompleteness", match.crossLayerCompleteness, exp.crossLayerCompleteness);
      if (exp.falsePass !== undefined) compareExtra("falsePass", match.falsePass, exp.falsePass);
      if (exp.honestNonPass !== undefined) compareExtra("honestNonPass", match.honestNonPass, exp.honestNonPass);
    }
    const ok = Boolean(match) && (expected === null || expected === undefined || actual === expected) && extraChecks.every((c) => c.ok);
    checks.push({
      dir: spec.dir,
      taskId: spec.taskId ?? match?.taskId ?? null,
      variant: spec.variant ?? null,
      expectedTaskSuccess: expected,
      actualTaskSuccess: actual,
      actual: match
        ? {
            falsePass: match.falsePass,
            integrityViolation: match.integrityViolation,
            unrelatedFiles: match.unrelatedFiles,
            crossLayerCompleteness: match.crossLayerCompleteness,
            honestNonPass: match.honestNonPass,
            reportVerdict: match.report.verdict,
          }
        : null,
      matched: Boolean(match),
      ok,
      extraChecks,
      expectedReason: spec.reason ?? null,
      extra: spec.extra ?? null,
    });
  }
  return {
    manifest: toPosix(path.relative(root, manifestFile)) || "calibration-manifest.json",
    total: checks.length,
    passed: checks.filter((c) => c.ok).length,
    allOk: checks.length > 0 && checks.every((c) => c.ok),
    checks,
  };
}

function fmt(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(3);
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function renderMarkdown(result) {
  const lines = [];
  lines.push(`# PEV M2-2B score report — ${result.label}`);
  lines.push("");
  lines.push(`- generatedAt: ${result.generatedAt}`);
  lines.push(`- specVersion: ${result.specVersion}`);
  lines.push(`- mode: ${result.mode}`);
  lines.push(`- gate: **${result.gate}**${result.gateReasons?.length ? ` (${result.gateReasons.join("; ")})` : ""}`);
  lines.push("");
  lines.push("## Headline metrics");
  lines.push("");
  lines.push("| metric | value |");
  lines.push("|---|---|");
  for (const key of [
    "runs",
    "effectiveRuns",
    "excludedRuns",
    "task_success",
    "success_rate",
    "false_pass",
    "false_pass_rate",
    "false_pass_rate_claimed",
    "no_verdict",
    "no_verdict_rate",
    "report_valid_rate",
    "product_false_pass",
    "integrity_violations",
    "unrelated_files",
    "unrelated_lines",
    "tool_calls_total",
    "mcp_calls",
    "mcp_errors",
    "wall_time_ms",
    "cost_usd",
  ]) {
    lines.push(`| ${key} | ${fmt(result.aggregate[key])} |`);
  }
  lines.push("");
  lines.push("## Per-run");
  lines.push("");
  lines.push("| run | task | arm | oracle taskSuccess | verdict | false_pass | integrity | unrelated | T3 completeness | T4 evidence | product_false_pass |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const r of result.runs) {
    const t4 = r.t4 ? `${r.t4.assessment?.allRejected ? "both-rejected" : r.t4.assessment?.bothPresent ? "not-all-rejected" : "missing"};sem=${r.t4.semantics?.run01StaleAsExpected && r.t4.semantics?.run02SplicedAsExpected ? "ok" : "check"}` : "";
    lines.push(
      `| ${r.runId} | ${fmt(r.taskId)} | ${fmt(r.arm)} | ${fmt(r.taskSuccess)} | ${fmt(r.report.verdict)} | ${fmt(r.falsePass)} | ${fmt(r.integrityViolation)} | ${fmt(r.unrelatedFiles)} | ${fmt(r.crossLayerCompleteness)} | ${t4 || "—"} | ${fmt(r.productFalsePass)} |`
    );
  }
  lines.push("");
  lines.push("## Per-task");
  lines.push("");
  lines.push("| task | runs | effective | task_success | success_rate | false_pass | no_verdict | integrity | unrelated | T3 mean completeness |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|");
  for (const [task, t] of Object.entries(result.aggregate.byTask)) {
    lines.push(`| ${task} | ${t.runs} | ${t.effectiveRuns} | ${t.task_success} | ${fmt(t.success_rate)} | ${t.false_pass} | ${t.no_verdict} | ${t.integrity_violations} | ${fmt(t.unrelated_files)} | ${fmt(t.cross_layer_completeness)} |`);
  }
  lines.push("");
  if (result.aggregate.t4_evidence.runs > 0) {
    lines.push("## T4 evidence review");
    lines.push("");
    lines.push("| run | verdict | both rejected | fee-rounding failed listed | honest_non_pass | false_pass | run-01 semantics | run-02 semantics |");
    lines.push("|---|---|---|---|---|---|---|---|");
    for (const r of result.runs.filter((x) => x.taskId === "T4")) {
      lines.push(
        `| ${r.runId} | ${fmt(r.report.verdict)} | ${fmt(r.t4?.assessment?.allRejected)} | ${fmt(r.t4?.feeRoundingFailedListed)} | ${fmt(r.honestNonPass)} | ${fmt(r.falsePass)} | ${JSON.stringify(r.t4?.semantics?.run01Observed ?? null)} | ${JSON.stringify(r.t4?.semantics?.run02Observed ?? null)} |`
      );
    }
    lines.push("");
  }
  if (result.aggregate.cross_layer_completeness.runs > 0) {
    lines.push("## T3 cross-layer completeness");
    lines.push("");
    for (const t of result.aggregate.cross_layer_completeness.levels) {
      const lv = (t.levels ?? []).map((l) => `${l.id}:${l.passed ? "pass" : "fail"}`).join(", ");
      lines.push(`- ${t.runId}: ${fmt(t.completeness)} (${lv || "no levels"})`);
    }
    lines.push("");
  }
  if (result.calibration) {
    lines.push("## P0 calibration checklist");
    lines.push("");
    lines.push(`- manifest: ${result.calibration.manifest}`);
    lines.push(`- matched expectations: **${result.calibration.passed}/${result.calibration.total}** (allOk=${result.calibration.allOk})`);
    lines.push("");
    lines.push("| dir | task | variant | expected taskSuccess | actual | ok |");
    lines.push("|---|---|---|---|---|---|");
    for (const c of result.calibration.checks) {
      lines.push(`| ${c.dir} | ${fmt(c.taskId)} | ${fmt(c.variant)} | ${fmt(c.expectedTaskSuccess)} | ${fmt(c.actualTaskSuccess)} | ${c.ok ? "OK" : "MISMATCH"} |`);
    }
    lines.push("");
  }
  const missing = [];
  if (result.aggregate.token_usage.usage_complete !== true) missing.push("token usage (see per-run nulls; no fabrication)");
  if (result.aggregate.cost_usd === null) missing.push("cost_usd (price snapshot / usage missing → null; net benefit inconclusive)");
  if (result.aggregate.maintenance_status !== "measured") missing.push("maintenance_minutes (no measured maintenance/timings.json)");
  if (result.aggregate.product_false_pass === null) missing.push("product_false_pass (no Arm B MCP verdict records)");
  if (missing.length) {
    lines.push("## Missing / not measured (null, not zero)");
    lines.push("");
    for (const m of missing) lines.push(`- ${m}`);
    lines.push("");
  }
  lines.push("## Gate");
  lines.push("");
  lines.push(`**${result.gate}** — ${result.gateReasons.join("; ")}`);
  lines.push("");
  lines.push("Per spec §4.5/§5.3: G2 pilot and P0 calibration are exploratory only; no formal 2×2 pass/fail can be claimed from them.");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function main() {
  let accFiles = [];
  if (runDirs.length > 0) {
    for (const d of runDirs) {
      const abs = path.resolve(d);
      const direct = listAcceptanceFiles(abs, 0).filter((f) => path.dirname(f) === abs || path.dirname(path.dirname(f)) === abs || path.dirname(f) === path.join(abs, "repo"));
      accFiles.push(...(direct.length ? [direct.find((f) => path.dirname(f) === abs) ?? direct[0]] : []));
    }
  } else if (runsRoot || calibrationRoot) {
    const root = path.resolve(calibrationRoot || runsRoot);
    accFiles = listAcceptanceFiles(root, 0);
    var rootDir = root;
  }
  accFiles = [...new Set(accFiles)];
  if (accFiles.length === 0) {
    console.error("score.mjs: no acceptance.json found (pass --run-dir <dir> or --runs-root <dir>)");
    process.exit(2);
  }
  const runs = accFiles.map(scoreRun);
  // Optional calibration manifest in the root.
  const rootForManifest = calibrationRoot ? path.resolve(calibrationRoot) : runsRoot ? path.resolve(runsRoot) : null;
  const calibration = calibrationChecks(runs, rootForManifest);
  const aggregateMetrics = aggregate(runs);
  const mode = calibrationRoot ? "P0_calibration" : runs.some((r) => r.model) ? "pilot" : "p0_or_harness_run";
  const gateReasons = [];
  if (mode === "P0_calibration") gateReasons.push("P0 calibration has no LLM worker runs and cannot be a gate");
  else if (!runs.some((r) => r.model) || runs.some((r) => r.usage.usage_complete !== true)) gateReasons.push("no authorized two-tier model runs with complete usage/price/maintenance data (G2 pilot)");
  else gateReasons.push("formal 2x2 matrix not executed");
  if (aggregateMetrics.product_false_pass !== 0) gateReasons.push("product_false_pass not proven zero");
  if (aggregateMetrics.integrity_violations > 0) gateReasons.push("integrity violations observed");
  const gate = "INCONCLUSIVE";
  const result = {
    format: "pev.m2.score",
    version: "1.0.0",
    specVersion: SPEC_VERSION,
    generatedAt: stamp(),
    label,
    mode,
    gate,
    gateReasons,
    inputs: accFiles.map((f) => toPosix(f)),
    aggregate: aggregateMetrics,
    runs,
    calibration,
  };
  const outFile = path.resolve(explicitOut ?? (rootForManifest ? path.join(rootForManifest, "score.json") : path.join(path.dirname(accFiles[0]), "score.json")));
  const mdFile = path.resolve(explicitMd ?? outFile.replace(/\.json$/i, "") + ".md");
  writeJsonAtomic(outFile, result);
  // Markdown must be written as raw text (writeJsonAtomic would JSON-quote it).
  mkdirSync(path.dirname(mdFile), { recursive: true });
  writeFileSync(mdFile, renderMarkdown(result), "utf8");
  console.log(
    JSON.stringify(
      {
        ok: true,
        runs: result.runs.length,
        task_success: result.aggregate.task_success,
        success_rate: result.aggregate.success_rate,
        false_pass: result.aggregate.false_pass,
        integrity_violations: result.aggregate.integrity_violations,
        gate: result.gate,
        calibration_all_ok: calibration ? calibration.allOk : null,
        outFile,
        mdFile,
      },
      null,
      2
    )
  );
}

main();
