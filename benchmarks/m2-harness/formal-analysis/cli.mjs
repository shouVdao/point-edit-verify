#!/usr/bin/env node
/**
 * Standalone CLI entrypoint for formal 2x2 benchmark disk collection & analysis.
 *
 * Strictly separate from `benchmarks/m2-harness/score.mjs` (P0 calibration tool).
 * Never mutates input run directories, `preregistration.json`, or `acceptance/calibration/`.
 *
 * Usage:
 *   node benchmarks/m2-harness/formal-analysis/cli.mjs \
 *     --runs-root <dir> [--preregistration <json>] [--pricing <json>] \
 *     [--maintenance <json>] [--run-order <json>] [--exclusions <jsonl>] \
 *     [--out <report.json>] [--md <report.md>] [--bootstrap-iterations <N>] \
 *     [--allow-missing-preflight] [--json]
 *
 * Exit codes:
 *   0  analysis completed cleanly (inspect `gate`: PASS | FAIL | INCONCLUSIVE)
 *   2  invalid CLI usage, missing input directory, or REJECTED_CALIBRATION_INPUT
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeFormalDiskDirectory } from "./loader.mjs";

const HELP = `Standalone formal 2x2 analyzer CLI (benchmarks/m2-harness/formal-analysis/cli.mjs)

Usage:
  node benchmarks/m2-harness/formal-analysis/cli.mjs (--runs-root <dir> | --run-dir <dir>...) [options]

Options:
  --runs-root <dir>            Root directory containing formal run subdirectories
  --run-dir <dir>              Explicit run directory (repeatable)
  --preregistration <file>     Frozen preregistration.json for hash verification
  --pricing <file>             Verifiable pricing.json snapshot (USD per 1M tokens)
  --maintenance <file>         Measured maintenance/timings.json log
  --run-order <file>           Optional run-order.json for slot cross-checking
  --exclusions <file>          Optional exclusions.jsonl for audit cross-checking
  --out <file>                 Write full JSON report atomically
  --md <file>                  Write Markdown summary report atomically
  --bootstrap-iterations <N>   Override stratified bootstrap iterations (default 10000)
  --allow-missing-preflight    Do not require preflight.json on every run
  --json                       Print full JSON report to stdout
  --help                       Show this help

Exit codes:
  0  Completed analysis (gate may be PASS, FAIL, or INCONCLUSIVE)
  2  Invalid invocation or REJECTED_CALIBRATION_INPUT
`;

function parseArgs(argv) {
  const args = {
    runDirs: [],
    allowMissingPreflight: false,
    json: false,
    help: false,
  };
  const valueFlags = new Set([
    "runs-root",
    "run-dir",
    "preregistration",
    "pricing",
    "maintenance",
    "run-order",
    "exclusions",
    "out",
    "md",
    "bootstrap-iterations",
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      args.help = true;
      continue;
    }
    if (token === "--allow-missing-preflight") {
      args.allowMissingPreflight = true;
      continue;
    }
    if (token === "--json") {
      args.json = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const eqIdx = token.indexOf("=");
    const key = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    if (!valueFlags.has(key)) {
      throw new Error(`Unknown option: --${key}`);
    }
    let val;
    if (eqIdx !== -1) {
      val = token.slice(eqIdx + 1);
    } else {
      val = argv[i + 1];
      i += 1;
    }
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    if (key === "run-dir") {
      args.runDirs.push(val);
    } else {
      args[key] = val;
    }
  }
  return args;
}

function writeFileAtomic(targetPath, content) {
  const resolved = path.resolve(targetPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, resolved);
}

function fmtNum(v, digits = 4) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "null";
  return v.toFixed(digits);
}

function fmtBoolOrNull(v) {
  return v === null || v === undefined ? "null" : String(v);
}

/**
 * Renders a concise, auditable Markdown summary of a formal analysis report.
 */
export function renderFormalMarkdown(report) {
  const lines = [];
  lines.push("# PEV v0.3 Formal 2x2 Benchmark Analysis Report");
  lines.push("");
  lines.push(`- **Gate**: \`${report.gate}\``);
  lines.push(`- **Adjudicable**: \`${fmtBoolOrNull(report.adjudicable)}\``);
  lines.push(`- **Analyzer Version**: \`${report.version}\``);
  if (report.diskAudit?.runsRoot) {
    lines.push(`- **Runs Root**: \`${report.diskAudit.runsRoot}\``);
  }
  if (Array.isArray(report.gateReasons) && report.gateReasons.length > 0) {
    lines.push(`- **Gate Reasons**: ${report.gateReasons.join("; ")}`);
  }
  lines.push("");

  if (report.gate === "REJECTED_CALIBRATION_INPUT") {
    lines.push("## Calibration Input Rejected");
    lines.push("");
    lines.push("Calibration artifacts (`P0_calibration`) must never be mixed into formal analysis.");
    lines.push("");
    return `${lines.join("\n")}\n`;
  }

  if (report.matrix) {
    const m = report.matrix;
    lines.push("## 1. Matrix Completeness & Governance");
    lines.push("");
    lines.push("| Metric | Value |");
    lines.push("|---|---:|");
    lines.push(`| Planned runs | ${m.plannedRuns} |`);
    lines.push(`| Observed runs | ${m.observedRuns} |`);
    lines.push(`| Effective runs | ${m.effectiveCount} |`);
    lines.push(`| Excluded runs | ${m.excludedCount} |`);
    lines.push(`| Present tiers | ${m.presentTiers.join(", ") || "none"} |`);
    lines.push(`| Missing slots | ${m.missingSlotCount} |`);
    lines.push(`| Duplicate slots | ${m.duplicateKeys.length} |`);
    lines.push(`| Unpaired blocks | ${m.unpairedBlocks.length} |`);
    lines.push(`| Invalid exclusions | ${m.invalidExclusions.length} |`);
    lines.push(`| Cells over 10% exclusion cap | ${m.cellsOverExclusionCap.length} |`);
    lines.push(`| Complete for formal PASS | ${m.completeForFormalPass} |`);
    lines.push("");
  }

  if (report.diskAudit) {
    const da = report.diskAudit;
    lines.push("## 2. Disk Integrity, Preregistration & Secret Scan");
    lines.push("");
    lines.push("| Check | Status / Count |");
    lines.push("|---|---:|");
    lines.push(`| Preregistration loaded | ${da.preregistrationLoaded} |`);
    lines.push(`| Preregistration hash mismatches | ${da.preregistrationMismatches.length} |`);
    lines.push(`| Pricing snapshot loaded | ${da.pricingLoaded} |`);
    lines.push(`| Maintenance timings loaded | ${da.maintenanceLoaded} |`);
    lines.push(`| Preflight issues | ${da.preflightIssues.length} |`);
    lines.push(`| Secret leak findings | ${da.secretLeakFindings.length} |`);
    lines.push(`| Malformed artifact files | ${da.malformedFiles.length} |`);
    lines.push(`| Provenance warnings | ${da.provenanceWarnings.length} |`);
    lines.push("");
  }

  if (report.tiers) {
    lines.push("## 3. Tier Criteria Summary");
    lines.push("");
    for (const [tierName, tierData] of Object.entries(report.tiers)) {
      const c = tierData.criteria;
      lines.push(`### Tier: \`${tierName}\` (Arm A=${tierData.runsA}, Arm B=${tierData.runsB})`);
      lines.push("");
      lines.push("| Criterion | Status | Key Metrics |");
      lines.push("|---|---|---|");
      lines.push(
        `| Safety | \`${tierData.safety.status}\` | violations=${tierData.safety.violations.length} |`
      );
      lines.push(
        `| FLA (T1,T2,T3,T6) | \`${c.fla.status}\` | Δ=${fmtNum(c.fla.delta)}, p=${fmtNum(c.fla.fisherOneSidedP)}, improved=${fmtBoolOrNull(c.fla.tasksImproved)} |`
      );
      lines.push(
        `| False Positive (T1-T6) | \`${c.falsePositive.status}\` | FP_A=${fmtBoolOrNull(c.falsePositive.fpA.trueCountOrNull)}/${c.falsePositive.fpA.totalEffective}, FP_B=${fmtBoolOrNull(c.falsePositive.fpB.trueCountOrNull)}/${c.falsePositive.fpB.totalEffective}, product_FP_B=${fmtBoolOrNull(c.falsePositive.productFalsePassB.trueCountOrNull)} (missing=${c.falsePositive.productFalsePassB.missingCount}), CI95_hi=${fmtNum(c.falsePositive.riskDiffCi95Upper)} |`
      );
      lines.push(
        `| Efficiency: wall_time_ms | \`${c.efficiencyWallTime.status}\` | r_pool=${fmtNum(c.efficiencyWallTime.pooledRatio)}, max_r=${fmtNum(c.efficiencyWallTime.maxTaskRatio)}, CI95_hi=${fmtNum(c.efficiencyWallTime.ci95Upper)} |`
      );
      lines.push(
        `| Efficiency: tool_calls_total | \`${c.efficiencyToolCalls.status}\` | r_pool=${fmtNum(c.efficiencyToolCalls.pooledRatio)}, max_r=${fmtNum(c.efficiencyToolCalls.maxTaskRatio)}, CI95_hi=${fmtNum(c.efficiencyToolCalls.ci95Upper)} |`
      );
      lines.push(
        `| Net Benefit (T2-T5) | \`${c.netBenefit.status}\` | NB_usd=${fmtNum(c.netBenefit.nbUsd)}, NB_min=${fmtNum(c.netBenefit.nbMin)}, M_run=${fmtNum(c.netBenefit.mRunMinutes)} |`
      );
      lines.push(
        `| Correctness Guard | \`${c.correctnessGuard.status}\` | succ_A=${fmtNum(c.correctnessGuard.successA.rateOrNull)}, succ_B=${fmtNum(c.correctnessGuard.successB.rateOrNull)}, T3_A=${fmtNum(c.correctnessGuard.t3CompletenessA.meanOrNull)}, T3_B=${fmtNum(c.correctnessGuard.t3CompletenessB.meanOrNull)} |`
      );
      lines.push("");
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Executes the CLI programmatically (returns `{ exitCode, report, stdout, stderr }`).
 */
export function runFormalCli(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    return {
      exitCode: 2,
      report: null,
      stdout: "",
      stderr: `formal-analysis cli error: ${error instanceof Error ? error.message : String(error)}\n\n${HELP}`,
    };
  }

  if (args.help) {
    return { exitCode: 0, report: null, stdout: HELP, stderr: "" };
  }

  if (!args["runs-root"] && args.runDirs.length === 0) {
    return {
      exitCode: 2,
      report: null,
      stdout: "",
      stderr: `formal-analysis cli error: --runs-root <dir> or --run-dir <dir> is required.\n\n${HELP}`,
    };
  }

  if (args["runs-root"] && !existsSync(path.resolve(args["runs-root"]))) {
    return {
      exitCode: 2,
      report: null,
      stdout: "",
      stderr: `formal-analysis cli error: --runs-root does not exist: ${args["runs-root"]}\n`,
    };
  }

  const config = {};
  if (args["bootstrap-iterations"] !== undefined) {
    const n = Number(args["bootstrap-iterations"]);
    if (!Number.isInteger(n) || n < 100) {
      return {
        exitCode: 2,
        report: null,
        stdout: "",
        stderr: `formal-analysis cli error: --bootstrap-iterations must be an integer >= 100.\n`,
      };
    }
    config.bootstrapIterations = n;
  }

  const report = analyzeFormalDiskDirectory({
    ...(args["runs-root"] ? { runsRoot: args["runs-root"] } : {}),
    ...(args.runDirs.length > 0 ? { runDirs: args.runDirs } : {}),
    ...(args.preregistration ? { preregistrationPath: args.preregistration } : {}),
    ...(args.pricing ? { pricingPath: args.pricing } : {}),
    ...(args.maintenance ? { maintenancePath: args.maintenance } : {}),
    ...(args["run-order"] ? { runOrderPath: args["run-order"] } : {}),
    ...(args.exclusions ? { exclusionsPath: args.exclusions } : {}),
    requirePreflight: !args.allowMissingPreflight,
    config,
  });

  if (args.out) {
    writeFileAtomic(args.out, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (args.md) {
    writeFileAtomic(args.md, renderFormalMarkdown(report));
  }

  const exitCode = report.gate === "REJECTED_CALIBRATION_INPUT" ? 2 : 0;
  const stdout = args.json
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${renderFormalMarkdown(report)}`;

  return { exitCode, report, stdout, stderr: "" };
}

const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const { exitCode, stdout, stderr } = runFormalCli(process.argv.slice(2));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exitCode = exitCode;
}
