#!/usr/bin/env node
/**
 * Batch runner for the M2-5 Real LLM A/B Symbol-Routing Worker Pilot.
 *
 * Features:
 *   - Deterministic block-randomized Arm A / Arm B execution order per (task, replicate)
 *   - --dry-run mode (zero API calls): prints exact Arm A vs Arm B brief sizes & schedule
 *   - --resume mode: skips runs with completed non-infra run.json + accept.json
 *   - Bounded concurrency pool (--concurrency)
 *   - Transient infra retry with cooldown (--retry-cooldown-ms, --max-run-retries)
 *   - Billing/auth error & consecutive-infra circuit breaker
 *   - Hard refusal of secret-bearing CLI flags (assertNoSecretCliArgs)
 *
 * Usage:
 *   node benchmarks/symbol-routing-probe/pilot/run-pilot.mjs \
 *     --out-dir <dir> --tasks T1,T2,T3,T4,T5,T6 --arms A,B --replicates 1 \
 *     --model <id> [--tier pilot] [--endpoint <url>] [--api-key-env DEEPSEEK_API_KEY] \
 *     [--concurrency 1] [--resume] [--dry-run] [--cleanup-repo]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_LLM_ENDPOINT, resolveApiKeyFromEnv } from "../../m2-harness/worker/llm-client.mjs";
import { assertNoSecretCliArgs } from "../../m2-harness/worker/redactor.mjs";
import { computeAllTaskBriefs } from "./lib/context-brief.mjs";
import { executeSymbolPilotRun } from "./worker-pilot.mjs";

const ALL_TASKS = ["T1", "T2", "T3", "T4", "T5", "T6"];
const BILLING_OR_AUTH_RE =
  /(?:HTTP\s*(?:401|402)|insufficient[_\s-]*balance|quota[_\s-]*exceeded|billing|invalid[_\s-]*api[_\s-]*key|unauthorized|credit[_\s-]*balance)/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function buildSchedule({ tasks, arms, replicates, tier, seed }) {
  const entries = [];
  let orderIndex = 0;
  for (let rep = 1; rep <= replicates; rep += 1) {
    for (const taskId of tasks) {
      const orderedArms = [...arms];
      if (orderedArms.length === 2) {
        const digest = createHash("sha256").update(`${seed}|${tier}|${taskId}|${rep}`).digest();
        if ((digest[0] & 1) === 1) orderedArms.reverse();
      }
      for (const arm of orderedArms) {
        orderIndex += 1;
        const repStr = String(rep).padStart(2, "0");
        entries.push({
          orderIndex,
          runId: `${taskId}-${arm}-r${repStr}`,
          taskId,
          arm,
          replicate: rep,
          tier,
        });
      }
    }
  }
  return {
    format: "pev.m2_5.pilot.schedule",
    version: 1,
    seed,
    tier,
    generatedAt: new Date().toISOString(),
    totalRuns: entries.length,
    entries,
  };
}

function isRunAlreadyCompleted(runDir) {
  const runDoc = readJsonSafe(path.join(runDir, "run.json"));
  const acceptDoc = readJsonSafe(path.join(runDir, "accept.json"));
  if (!runDoc || !acceptDoc) return false;
  if (runDoc.excluded === true || runDoc.status === "invalid_infra") return false;
  return ["completed", "max_turns", "max_tool_calls", "timeout"].includes(runDoc.status);
}

function isBillingOrAuthFatal(runDoc, err) {
  const status = runDoc?.apiErrorStatus ?? err?.status ?? null;
  if (status === 401 || status === 402) return true;
  const msg = `${runDoc?.apiErrorDetail ?? ""} ${err instanceof Error ? err.message : String(err ?? "")}`;
  return BILLING_OR_AUTH_RE.test(msg);
}

function parseCliArgs(argv) {
  assertNoSecretCliArgs(argv);
  const args = {};
  const flags = new Set(["help", "resume", "dry-run", "force", "cleanup-repo"]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      args.help = true;
      continue;
    }
    if (!token.startsWith("--")) throw new Error(`Unexpected positional argument: ${token}`);
    const eqIdx = token.indexOf("=");
    const key = (eqIdx === -1 ? token : token.slice(0, eqIdx)).slice(2);
    if (flags.has(key)) {
      args[key] = true;
      continue;
    }
    const val = eqIdx === -1 ? argv[++i] : token.slice(eqIdx + 1);
    if (val === undefined || (eqIdx === -1 && val.startsWith("--"))) {
      throw new Error(`Missing value for --${key}`);
    }
    args[key] = val;
  }
  return args;
}

const HELP = `run-pilot.mjs — batch A/B runner for M2-5 symbol-routing worker pilot

Usage:
  node benchmarks/symbol-routing-probe/pilot/run-pilot.mjs --out-dir <dir> --model <id> [options]

Options:
  --out-dir <dir>              Output directory for runs (default required unless --dry-run)
  --tasks <list>               Comma-separated task IDs (default T1,T2,T3,T4,T5,T6)
  --arms <list>                Comma-separated arms A,B (default A,B)
  --replicates <N>             Replicates per (task, arm) (default 1)
  --model <id>                 LLM model identifier (required unless --dry-run)
  --tier <name>                Tier label (default pilot)
  --endpoint <url>             OpenAI-compatible Chat Completions URL (default ${DEFAULT_LLM_ENDPOINT})
  --api-key-env <VAR>          Env var NAME holding API key (default DEEPSEEK_API_KEY / PEV_BENCH_API_KEY)
  --concurrency <N>            Max concurrent runs (default 1)
  --resume                     Skip already completed valid runs in --out-dir
  --force                      Overwrite existing workspace dirs on fresh runs
  --cleanup-repo               Safely remove <runDir>/repo after accept.mjs finishes
  --retry-cooldown-ms <ms>     Cooldown before retrying transient invalid_infra (default 15000)
  --max-run-retries <N>        Retries per run on transient invalid_infra (default 1)
  --max-consecutive-infra <N>  Consecutive infra failures before circuit-breaker trips (default 3)
  --seed <str>                 Block-randomization seed (default m2-5-pilot-v1)
  --dry-run                    Print schedule and Arm A vs Arm B static brief table; zero API calls
`;

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }

  const tasks = String(args.tasks ?? ALL_TASKS.join(","))
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  for (const t of tasks) {
    if (!ALL_TASKS.includes(t)) throw new Error(`Invalid task "${t}". Expected T1..T6.`);
  }

  const arms = String(args.arms ?? "A,B")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  for (const a of arms) {
    if (a !== "A" && a !== "B") throw new Error(`Invalid arm "${a}". Expected A or B.`);
  }

  const replicates = Math.max(1, Number(args.replicates ?? 1));
  const concurrency = Math.max(1, Number(args.concurrency ?? 1));
  const tier = String(args.tier ?? "pilot");
  const seed = String(args.seed ?? "m2-5-pilot-v1");
  const dryRun = Boolean(args["dry-run"]);
  const resume = Boolean(args.resume);
  const retryCooldownMs = Math.max(0, Number(args["retry-cooldown-ms"] ?? 15_000));
  const maxRunRetries = Math.max(0, Number(args["max-run-retries"] ?? 1));
  const maxConsecutiveInfra = Math.max(1, Number(args["max-consecutive-infra"] ?? 3));
  const model = args.model ?? (dryRun ? "dry-run" : null);
  const endpoint = args.endpoint ?? DEFAULT_LLM_ENDPOINT;

  const schedule = buildSchedule({ tasks, arms, replicates, tier, seed });

  if (dryRun) {
    const briefs = await computeAllTaskBriefs({ tasks });
    const summary = {
      dryRun: true,
      model,
      tier,
      tasks,
      arms,
      replicates,
      totalScheduledRuns: schedule.totalRuns,
      schedule: schedule.entries.map((e) => `${e.orderIndex}:${e.runId}`),
      briefs: briefs.map((b) => ({
        taskId: b.taskId,
        routingStatus: b.routing.status,
        mapping: b.routing.mapping,
        matchedRules: b.routing.matchedRuleIds,
        primaryFiles: b.routing.primaryFiles,
        armA: {
          files: b.arms.A.fileCount,
          chars: b.arms.A.estimate.chars,
          estTokens: b.arms.A.estimate.estTokens,
        },
        armB: {
          files: b.arms.B.fileCount,
          symbols: b.routing.symbolCount,
          contracts: b.routing.contractCount,
          tests: b.routing.testCount,
          chars: b.arms.B.estimate.chars,
          estTokens: b.arms.B.estimate.estTokens,
        },
        compressionRatio: b.staticComparison.compressionRatio,
        savingsPct: b.staticComparison.savingsPct,
        note: b.routing.note,
      })),
    };
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (!model) throw new Error("--model <id> is required for live runs (or pass --dry-run).");
  if (!args["out-dir"]) throw new Error("--out-dir <dir> is required for live runs.");
  // Verify API key exists upfront before preparing workspaces
  const { envName: apiKeyEnvName } = resolveApiKeyFromEnv(args["api-key-env"]);

  const outDir = path.resolve(args["out-dir"]);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "schedule.json"), `${JSON.stringify(schedule, null, 2)}\n`, "utf8");

  let cursor = 0;
  let consecutiveInfra = 0;
  let circuitTripped = false;
  let circuitReason = null;
  const results = [];

  async function runOneEntry(entry) {
    const runDir = path.join(outDir, entry.runId);
    if (resume && isRunAlreadyCompleted(runDir)) {
      const existing = readJsonSafe(path.join(runDir, "run.json"));
      console.log(`[resume] skip ${entry.runId} (status=${existing?.status}, task_success=${existing?.task_success})`);
      return { runId: entry.runId, skipped: true, status: existing?.status, task_success: existing?.task_success };
    }

    let lastOutcome = null;
    for (let attempt = 0; attempt <= maxRunRetries; attempt += 1) {
      if (circuitTripped) {
        return { runId: entry.runId, aborted: true, reason: circuitReason };
      }
      if (attempt > 0) {
        console.log(`[retry] ${entry.runId} attempt ${attempt + 1} after ${retryCooldownMs}ms cooldown...`);
        await sleep(retryCooldownMs);
      }
      try {
        const res = await executeSymbolPilotRun({
          taskId: entry.taskId,
          arm: entry.arm,
          runDir,
          runId: entry.runId,
          model,
          apiKeyEnv: apiKeyEnvName,
          endpoint,
          tier,
          replicate: entry.replicate,
          orderIndex: entry.orderIndex,
          force: Boolean(args.force) || attempt > 0,
          cleanupRepo: Boolean(args["cleanup-repo"]),
        });
        lastOutcome = res;
        if (res.run.status === "invalid_infra") {
          if (isBillingOrAuthFatal(res.run, null)) {
            circuitTripped = true;
            circuitReason = `billing_or_auth_error on ${entry.runId}: ${res.run.apiErrorDetail ?? "unknown"}`;
            console.error(`[circuit-breaker] ${circuitReason}`);
            break;
          }
          continue;
        }
        consecutiveInfra = 0;
        console.log(
          `[done] ${entry.runId} (${res.run.pilot_arm_label}) status=${res.run.status} success=${res.run.task_success} falsePass=${res.run.product_false_pass} initTok=${res.run.initial_context_est_tokens} apiTok=${res.run.total_tokens} tools=${res.run.total_tool_calls} wall=${res.run.wall_time_ms}ms`
        );
        return {
          runId: entry.runId,
          status: res.run.status,
          task_success: res.run.task_success,
          product_false_pass: res.run.product_false_pass,
          total_tokens: res.run.total_tokens,
        };
      } catch (err) {
        if (isBillingOrAuthFatal(null, err)) {
          circuitTripped = true;
          circuitReason = `fatal_error on ${entry.runId}: ${err instanceof Error ? err.message : String(err)}`;
          console.error(`[circuit-breaker] ${circuitReason}`);
          return { runId: entry.runId, error: circuitReason };
        }
        lastOutcome = { error: err instanceof Error ? err.message : String(err) };
      }
    }

    consecutiveInfra += 1;
    if (consecutiveInfra >= maxConsecutiveInfra && !circuitTripped) {
      circuitTripped = true;
      circuitReason = `consecutive_infra_failures (${consecutiveInfra} >= ${maxConsecutiveInfra})`;
      console.error(`[circuit-breaker] ${circuitReason}`);
    }
    return {
      runId: entry.runId,
      status: lastOutcome?.run?.status ?? "error",
      error: lastOutcome?.error ?? lastOutcome?.run?.apiErrorDetail ?? "infra_failure",
    };
  }

  async function workerLoop() {
    while (true) {
      if (circuitTripped) return;
      const idx = cursor;
      if (idx >= schedule.entries.length) return;
      cursor += 1;
      const entry = schedule.entries[idx];
      const r = await runOneEntry(entry);
      results.push(r);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, schedule.entries.length) }, () => workerLoop());
  await Promise.all(workers);

  const manifest = {
    format: "pev.m2_5.pilot.batch_manifest",
    version: 1,
    finishedAt: new Date().toISOString(),
    model,
    tier,
    endpoint,
    circuitTripped,
    circuitReason,
    completedCount: results.length,
    results,
  };
  writeFileSync(path.join(outDir, "batch-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`Batch finished: ${results.length}/${schedule.totalRuns} entries processed (circuitTripped=${circuitTripped})`);
  if (circuitTripped) process.exitCode = 1;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    console.error(`run-pilot error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(err?.exitCode ?? 1);
  });
}
