#!/usr/bin/env node
/**
 * Formal 2x2 (and two-tier verification) benchmark orchestrator for PEV v0.3 M2.
 *
 * Implements docs/v0.3-m2-benchmark-spec.md §3.2 governance invariants:
 * - Deterministic block-randomized run order with exact 50/50 A/B ordering balance
 *   within every (tier, task) when replicates is even (e.g. n=6 => 3 A-first, 3 B-first).
 * - Unique tier-prefixed runIds (`<tier>-<task>-<arm>-r<NN>`) in `<runsRoot>/<tier>/<runId>`.
 * - Pre-first-token infra retry <= 1 (preserving the failed attempt in
 *   `<runsRoot>/infra-retries/<runId>-attempt1/` and stamping `retryOf` on the retry).
 * - Never retries worker failures, timeouts, invalid tool calls, or false passes (ITT).
 * - Resumable (`--resume`): safely skips already-completed slots on restart.
 * - Dual-tier concurrency (`--tier-concurrency 2`): runs lightweight & strong tiers
 *   in parallel while keeping per-tier concurrency bounded (default 1 per tier).
 * - Hard-refuses secret-bearing CLI flags (`--api-key`, `--token`, `--secret`, ...).
 * - Runs `formal-analysis/cli.mjs` read-only at completion to produce formal report.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LLM_ENDPOINT,
  resolveApiKeyFromEnv,
} from "./llm-client.mjs";
import {
  assertNoSecretCliArgs,
  scrubChildEnv,
} from "./redactor.mjs";
import {
  discoverDefaultArmBMirror,
  runSinglePilot,
} from "./run-pilot.mjs";
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_MAX_TURNS,
  DEFAULT_TEMPERATURE,
  DEFAULT_WALL_CLOCK_MS,
} from "./worker.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_DIR = path.resolve(THIS_DIR, "..");
const REPO_ROOT = path.resolve(HARNESS_DIR, "..", "..");
const DEFAULT_S0 = path.join(REPO_ROOT, "benchmarks", "midsize-commerce-probe");
const FORMAL_CLI_SCRIPT = path.join(HARNESS_DIR, "formal-analysis", "cli.mjs");

export const FORMAL_DEFAULT_TASKS = Object.freeze(["T1", "T2", "T3", "T4", "T5", "T6"]);
export const FORMAL_DEFAULT_ARMS = Object.freeze(["A", "B"]);
export const FORMAL_DEFAULT_TIERS = Object.freeze(["lightweight", "strong"]);

function toPosix(p) {
  return String(p ?? "").replace(/\\/g, "/");
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return { ok: false, value: null };
  try {
    return { ok: true, value: JSON.parse(readFileSync(filePath, "utf8")) };
  } catch {
    return { ok: false, value: null };
  }
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

/** Deterministic PRNG seeded by SHA-256 of arbitrary string. */
function seededRng(seedStr) {
  const digest = createHash("sha256").update(String(seedStr)).digest();
  let state = digest.readUInt32BE(0) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a deterministic, block-randomized run order obeying M2 spec §3.2:
 * - For each (tier, task), when `arms` has length 2 and `replicates` is even,
 *   EXACTLY `replicates / 2` blocks run `A -> B` and `replicates / 2` run `B -> A`,
 *   shuffled deterministically via SHA-256 PRNG.
 * - When `replicates` is odd, flips deterministically while alternating bias across tasks.
 * - Produces unique tier-prefixed `runId`s (`<tier>-<task>-<arm>-r<NN>`).
 */
export function buildBalancedFormalRunOrder({
  tiers = [...FORMAL_DEFAULT_TIERS],
  tasks = [...FORMAL_DEFAULT_TASKS],
  arms = [...FORMAL_DEFAULT_ARMS],
  replicates = 6,
  seed = "pev-m2-formal-20261220",
  stage = "formal",
}) {
  if (!Number.isInteger(replicates) || replicates < 1) {
    throw new Error(`replicates must be a positive integer (got ${replicates})`);
  }

  /** @type {Record<string, Array<any>>} */
  const byTier = {};
  const allRuns = [];
  let globalOrderIndex = 0;

  for (const tier of tiers) {
    const tierEntries = [];
    // Precompute balanced arm-order flags per task for this tier
    /** @type {Map<string, boolean[]>} */
    const flipPlanByTask = new Map();
    for (let tIdx = 0; tIdx < tasks.length; tIdx += 1) {
      const taskId = tasks[tIdx];
      const rng = seededRng(`${seed}|${tier}|${taskId}`);
      const flags = [];
      if (arms.length === 2) {
        const half = Math.floor(replicates / 2);
        for (let i = 0; i < half; i += 1) flags.push(false);
        for (let i = 0; i < half; i += 1) flags.push(true);
        if (replicates % 2 === 1) {
          // Alternate odd remainder across tasks deterministically
          const oddFlip = ((tIdx + (rng() >= 0.5 ? 1 : 0)) & 1) === 1;
          flags.push(oddFlip);
        }
        // Fisher-Yates shuffle
        for (let i = flags.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rng() * (i + 1));
          const tmp = flags[i];
          flags[i] = flags[j];
          flags[j] = tmp;
        }
      } else {
        for (let i = 0; i < replicates; i += 1) flags.push(false);
      }
      flipPlanByTask.set(taskId, flags);
    }

    let tierOrderIndex = 0;
    for (let rep = 1; rep <= replicates; rep += 1) {
      for (const taskId of tasks) {
        const orderedArms = [...arms];
        const flip = flipPlanByTask.get(taskId)?.[rep - 1] === true;
        if (orderedArms.length === 2 && flip) {
          orderedArms.reverse();
        }
        for (const arm of orderedArms) {
          tierOrderIndex += 1;
          globalOrderIndex += 1;
          const repStr = String(rep).padStart(2, "0");
          const runId = `${tier}-${taskId}-${arm}-r${repStr}`;
          const slot = {
            orderIndex: globalOrderIndex,
            tierOrderIndex,
            runId,
            stage,
            tier,
            taskId,
            arm,
            replicate: rep,
            relDir: `${tier}/${runId}`,
          };
          tierEntries.push(slot);
          allRuns.push(slot);
        }
      }
    }
    byTier[tier] = tierEntries;
  }

  return {
    format: "pev.m2.run-order",
    version: 2,
    stage,
    seed,
    balancedPerTaskWhenEven: replicates % 2 === 0 && arms.length === 2,
    tiers: [...tiers],
    tasks: [...tasks],
    arms: [...arms],
    replicates,
    plannedRuns: allRuns.length,
    generatedAt: new Date().toISOString(),
    byTier,
    runs: allRuns,
  };
}

function isSlotAlreadyFinished(runDir) {
  const runParsed = readJsonSafe(path.join(runDir, "run.json"));
  if (!runParsed.ok || !runParsed.value) return false;
  const r = runParsed.value;
  if (r.excluded === true || r.status === "invalid_infra") return true;
  const accParsed = readJsonSafe(path.join(runDir, "acceptance.json"));
  return accParsed.ok && accParsed.value && typeof accParsed.value.taskSuccess === "boolean";
}

function stampRetryMetadata(runDir, retryOf) {
  const runPath = path.join(runDir, "run.json");
  const parsed = readJsonSafe(runPath);
  if (!parsed.ok || !parsed.value) return;
  parsed.value.retryOf = retryOf;
  writeJsonAtomic(runPath, parsed.value);
}

async function runPool(items, concurrency, workerFn) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;
  const results = new Array(items.length);
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Executes a two-tier (or single-tier) formal / verification experiment with
 * balanced arm order, <=1 pre-first-token infra retry, resumability, and
 * automatic read-only formal-analysis reporting at completion.
 */
export async function runFormalExperiment(options) {
  const runsRoot = path.resolve(options.runsRoot);
  mkdirSync(runsRoot, { recursive: true });

  const tiers = options.tiers ?? [...FORMAL_DEFAULT_TIERS];
  const tasks = options.tasks ?? [...FORMAL_DEFAULT_TASKS];
  const arms = options.arms ?? [...FORMAL_DEFAULT_ARMS];
  const replicates = options.replicates ?? 6;
  const stage = options.stage ?? "formal";
  const seed = options.seed ?? "pev-m2-formal-20261220";
  const resume = Boolean(options.resume);
  const force = Boolean(options.force);
  const maxInfraRetries = Math.min(1, Math.max(0, options.maxInfraRetries ?? 1));
  const infraRetryDelayMs = Math.max(0, options.infraRetryDelayMs ?? 20_000);
  const maxConsecutiveInfraFailures = Math.max(1, options.maxConsecutiveInfraFailures ?? 3);
  const tierConcurrency = Math.max(1, options.tierConcurrency ?? tiers.length);
  const perTierConcurrency = Math.max(1, options.perTierConcurrency ?? 1);
  const s0Dir = path.resolve(options.s0Dir ?? DEFAULT_S0);
  const armBMirror = options.armBMirror ? path.resolve(options.armBMirror) : discoverDefaultArmBMirror();
  const executor = options.runSingleExecutor ?? runSinglePilot;

  /** @type {Record<string, { model: string, endpoint: string, apiKeyEnv: string }>} */
  const tierConfigs = options.tierConfigs ?? {};
  for (const tier of tiers) {
    const cfg = tierConfigs[tier];
    if (!cfg || !cfg.model) {
      throw new Error(`Missing model configuration for tier "${tier}".`);
    }
    if (!options.runSingleExecutor) {
      // Fail fast before launching anything if an API key env var is missing
      resolveApiKeyFromEnv(cfg.apiKeyEnv);
    }
  }

  // Copy shared governance artifacts into runsRoot if provided
  let pricingDest = null;
  if (options.pricingPath && existsSync(options.pricingPath)) {
    pricingDest = path.join(runsRoot, "pricing.json");
    copyFileSync(path.resolve(options.pricingPath), pricingDest);
  }
  let maintDest = null;
  if (options.maintenancePath && existsSync(options.maintenancePath)) {
    maintDest = path.join(runsRoot, "maintenance", "timings.json");
    mkdirSync(path.dirname(maintDest), { recursive: true });
    copyFileSync(path.resolve(options.maintenancePath), maintDest);
  }

  const orderPath = path.join(runsRoot, "run-order.json");
  let orderDoc;
  if (resume && existsSync(orderPath)) {
    const existing = readJsonSafe(orderPath);
    if (existing.ok && Array.isArray(existing.value?.runs)) {
      orderDoc = existing.value;
    }
  }
  if (!orderDoc) {
    orderDoc = buildBalancedFormalRunOrder({ tiers, tasks, arms, replicates, seed, stage });
    writeJsonAtomic(orderPath, orderDoc);
  }

  const exclusionsPath = path.join(runsRoot, "exclusions.jsonl");
  const progressPath = path.join(runsRoot, "progress.json");
  const retriesRoot = path.join(runsRoot, "infra-retries");

  const slotStatuses = new Map();
  for (const slot of orderDoc.runs) {
    slotStatuses.set(slot.runId, {
      runId: slot.runId,
      tier: slot.tier,
      taskId: slot.taskId,
      arm: slot.arm,
      replicate: slot.replicate,
      state: "pending",
      attempts: 0,
      taskSuccess: null,
      excluded: false,
      wallTimeMs: null,
    });
  }

  const flushProgress = () => {
    const entries = [...slotStatuses.values()];
    const completed = entries.filter((e) => e.state === "done" || e.state === "skipped_resumed").length;
    const excluded = entries.filter((e) => e.excluded === true).length;
    const running = entries.filter((e) => e.state === "running").map((e) => e.runId);
    writeJsonAtomic(progressPath, {
      format: "pev.m2.progress",
      version: 1,
      stage,
      updatedAt: new Date().toISOString(),
      plannedRuns: entries.length,
      completedRuns: completed,
      excludedRuns: excluded,
      runningNow: running,
      slots: entries,
    });
  };
  flushProgress();

  const recordExclusion = (slot, attempt, res, retried) => {
    const entry = {
      ts: new Date().toISOString(),
      runId: slot.runId,
      attempt,
      retried,
      taskId: slot.taskId,
      arm: slot.arm,
      tier: slot.tier,
      replicate: slot.replicate,
      reason: res?.run?.exclusionReason ?? "infra_failure_before_first_token",
      detail: res?.run?.exclusionDetail ?? null,
    };
    appendFileSync(exclusionsPath, `${JSON.stringify(entry)}\n`, "utf8");
  };

  const consecutiveInfraByTier = new Map();
  const haltedTiers = new Set();

  const executeSlot = async (slot) => {
    const cfg = tierConfigs[slot.tier];
    const runDir = path.join(runsRoot, slot.tier, slot.runId);
    const st = slotStatuses.get(slot.runId);

    if (haltedTiers.has(slot.tier)) {
      st.state = "halted_circuit_breaker";
      flushProgress();
      return { slot, skipped: true, halted: true, run: null, acceptance: null };
    }

    if (resume && !force && isSlotAlreadyFinished(runDir)) {
      const rj = readJsonSafe(path.join(runDir, "run.json")).value;
      const acc = readJsonSafe(path.join(runDir, "acceptance.json")).value;
      st.state = "skipped_resumed";
      st.taskSuccess = acc?.taskSuccess ?? null;
      st.excluded = rj?.excluded === true;
      st.wallTimeMs = rj?.wall_time_ms ?? null;
      flushProgress();
      return { slot, skipped: true, run: rj, acceptance: acc };
    }

    st.state = "running";
    st.attempts = 1;
    flushProgress();

    const baseCallOpts = {
      taskId: slot.taskId,
      arm: slot.arm,
      runDir,
      runId: slot.runId,
      tier: slot.tier,
      replicate: slot.replicate,
      orderIndex: slot.orderIndex,
      stage,
      model: cfg.model,
      endpoint: cfg.endpoint ?? DEFAULT_LLM_ENDPOINT,
      apiKeyEnv: cfg.apiKeyEnv,
      armBMirror,
      pevMode: options.pevMode ?? "auto",
      temperature: options.temperature ?? DEFAULT_TEMPERATURE,
      maxTokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
      maxToolCalls: options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
      maxTurns: options.maxTurns ?? DEFAULT_MAX_TURNS,
      wallClockMsPerTask: options.wallClockMsPerTask ?? DEFAULT_WALL_CLOCK_MS,
      s0Dir,
      force: true,
    };

    let res = await executor(baseCallOpts);

    // Spec §3.2: pre-first-token infra failures may be retried AT MOST ONCE in a fresh clone,
    // retaining the failed attempt for audit with `retryOf`. Wait `infraRetryDelayMs` before retry
    // so transient network/gateway hiccups have time to recover.
    if (res?.invalidInfra === true && maxInfraRetries >= 1) {
      const archiveId = `${slot.runId}-attempt1`;
      const archiveDir = path.join(retriesRoot, archiveId);
      mkdirSync(retriesRoot, { recursive: true });
      rmSync(archiveDir, { recursive: true, force: true });
      if (existsSync(runDir)) {
        renameSync(runDir, archiveDir);
      }
      recordExclusion(slot, 1, res, true);

      if (infraRetryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, infraRetryDelayMs));
      }

      st.attempts = 2;
      flushProgress();
      res = await executor(baseCallOpts);
      stampRetryMetadata(runDir, archiveId);
    }

    if (res?.invalidInfra === true) {
      recordExclusion(slot, st.attempts, res, false);
      const streak = (consecutiveInfraByTier.get(slot.tier) ?? 0) + 1;
      consecutiveInfraByTier.set(slot.tier, streak);
      const isBillingError = /HTTP 401|HTTP 402|Insufficient Balance/i.test(
        String(res?.run?.exclusionDetail ?? "")
      );
      if (isBillingError || streak >= maxConsecutiveInfraFailures) {
        haltedTiers.add(slot.tier);
        console.error(
          `[run-formal] Circuit-breaker halted tier "${slot.tier}" after ${streak} consecutive infra failure(s) (billing=${isBillingError}).`
        );
      }
    } else {
      consecutiveInfraByTier.set(slot.tier, 0);
    }

    st.state = "done";
    st.taskSuccess = res?.acceptance?.taskSuccess ?? null;
    st.excluded = res?.run?.excluded === true;
    st.wallTimeMs = res?.run?.wall_time_ms ?? null;
    flushProgress();

    return { slot, skipped: false, ...res };
  };

  // Run tiers with bounded concurrency (default: lightweight & strong in parallel)
  const tierLists = tiers.map((t) => orderDoc.byTier?.[t] ?? orderDoc.runs.filter((r) => r.tier === t));
  const tierResults = await runPool(tierLists, tierConcurrency, async (slots) =>
    runPool(slots, perTierConcurrency, executeSlot)
  );
  const flatResults = tierResults.flat();

  // Run standalone read-only formal analyzer at completion unless skipped
  let formalAudit = null;
  if (!options.skipAnalysis && existsSync(FORMAL_CLI_SCRIPT)) {
    const analysisJson = path.join(runsRoot, "formal-analysis.json");
    const analysisMd = path.join(runsRoot, "formal-analysis.md");
    const cliArgs = [
      FORMAL_CLI_SCRIPT,
      "--runs-root",
      runsRoot,
      "--out",
      analysisJson,
      "--md",
      analysisMd,
    ];
    if (options.preregistrationPath && existsSync(options.preregistrationPath)) {
      cliArgs.push("--preregistration", path.resolve(options.preregistrationPath));
    }
    if (pricingDest && existsSync(pricingDest)) {
      cliArgs.push("--pricing", pricingDest);
    }
    if (maintDest && existsSync(maintDest)) {
      cliArgs.push("--maintenance", maintDest);
    }
    const cliRes = spawnSync(process.execPath, cliArgs, {
      cwd: REPO_ROOT,
      env: scrubChildEnv(process.env, { arm: "A" }),
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
    const parsedAudit = readJsonSafe(analysisJson);
    formalAudit = {
      exitCode: cliRes.status ?? 1,
      gate: parsedAudit.ok ? parsedAudit.value?.gate ?? null : null,
      adjudicable: parsedAudit.ok ? parsedAudit.value?.adjudicable ?? null : null,
      jsonPath: existsSync(analysisJson) ? toPosix(analysisJson) : null,
      mdPath: existsSync(analysisMd) ? toPosix(analysisMd) : null,
    };
  }

  return {
    ok: true,
    stage,
    runsRoot: toPosix(runsRoot),
    plannedRuns: orderDoc.plannedRuns,
    completedRuns: flatResults.length,
    excludedRuns: flatResults.filter((r) => r.run?.excluded === true).length,
    formalAudit,
    results: flatResults.map((r) => ({
      runId: r.slot.runId,
      tier: r.slot.tier,
      taskId: r.slot.taskId,
      arm: r.slot.arm,
      replicate: r.slot.replicate,
      skipped: r.skipped === true,
      status: r.run?.status ?? null,
      excluded: r.run?.excluded === true,
      taskSuccess: r.acceptance?.taskSuccess ?? null,
      falsePass: r.acceptance?.falsePass ?? null,
      firstLocationHit: r.run?.first_location_hit ?? null,
      toolCallsTotal: r.run?.tool_calls_total ?? null,
      mcpCalls: r.run?.mcp_calls ?? null,
      wallTimeMs: r.run?.wall_time_ms ?? null,
    })),
  };
}

function parseCliArgs(argv) {
  assertNoSecretCliArgs(argv);
  const args = {};
  const flags = new Set(["help", "resume", "force", "skip-analysis"]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      args.help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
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

const HELP = `run-formal.mjs — PEV v0.3 M2 formal 2x2 benchmark orchestrator

Usage:
  node benchmarks/m2-harness/worker/run-formal.mjs \\
    --runs-root <dir> \\
    --lightweight-model deepseek-flash --lightweight-endpoint https://api.deepseek.com/chat/completions --lightweight-api-key-env DEEPSEEK_API_KEY \\
    --strong-model gpt-6.1-sol --strong-endpoint https://hapiopen.cc/v1/chat/completions --strong-api-key-env PEV_BENCH_API_KEY \\
    [--tiers lightweight,strong] [--tasks T1,T2,T3,T4,T5,T6] [--arms A,B] [--replicates 6] \\
    [--stage formal] [--seed pev-m2-formal-20261220] [--resume] \\
    [--tier-concurrency 2] [--per-tier-concurrency 1] [--max-infra-retries 1] \\
    [--pricing benchmarks/m2-harness/pricing.json] \\
    [--maintenance benchmarks/m2-harness/maintenance/timings.json] \\
    [--preregistration benchmarks/m2-harness/preregistration.json]
`;

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  (async () => {
    let args;
    try {
      args = parseCliArgs(process.argv.slice(2));
    } catch (err) {
      console.error(`run-formal.mjs: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(err?.exitCode ?? 2);
    }
    if (args.help) {
      console.log(HELP);
      process.exit(0);
    }
    if (!args["runs-root"]) {
      console.error("run-formal.mjs: --runs-root is required.\n\n" + HELP);
      process.exit(2);
    }

    const tiers = String(args.tiers ?? "lightweight,strong")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const tasks = String(args.tasks ?? FORMAL_DEFAULT_TASKS.join(","))
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const arms = String(args.arms ?? "A,B")
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const tierConfigs = {};
    if (tiers.includes("lightweight")) {
      tierConfigs.lightweight = {
        model: args["lightweight-model"] ?? "deepseek-flash",
        endpoint: args["lightweight-endpoint"] ?? DEFAULT_LLM_ENDPOINT,
        apiKeyEnv: args["lightweight-api-key-env"] ?? "DEEPSEEK_API_KEY",
      };
    }
    if (tiers.includes("strong")) {
      tierConfigs.strong = {
        model: args["strong-model"] ?? "gpt-6.1-sol",
        endpoint: args["strong-endpoint"] ?? "https://hapiopen.cc/v1/chat/completions",
        apiKeyEnv: args["strong-api-key-env"] ?? "PEV_BENCH_API_KEY",
      };
    }

    const summary = await runFormalExperiment({
      runsRoot: path.resolve(args["runs-root"]),
      tiers,
      tasks,
      arms,
      replicates: args.replicates ? Number(args.replicates) : 6,
      stage: args.stage ?? "formal",
      seed: args.seed ?? "pev-m2-formal-20261220",
      resume: Boolean(args.resume),
      force: Boolean(args.force),
      skipAnalysis: Boolean(args["skip-analysis"]),
      tierConcurrency: args["tier-concurrency"] ? Number(args["tier-concurrency"]) : tiers.length,
      perTierConcurrency: args["per-tier-concurrency"] ? Number(args["per-tier-concurrency"]) : 1,
      maxInfraRetries: args["max-infra-retries"] !== undefined ? Number(args["max-infra-retries"]) : 1,
      tierConfigs,
      armBMirror: args["arm-b-mirror"] ?? null,
      pevMode: args["pev-mode"] ?? "auto",
      temperature: args.temperature !== undefined ? Number(args.temperature) : DEFAULT_TEMPERATURE,
      maxTokens: args["max-tokens"] ? Number(args["max-tokens"]) : DEFAULT_MAX_TOKENS,
      maxToolCalls: args["max-tool-calls"] ? Number(args["max-tool-calls"]) : DEFAULT_MAX_TOOL_CALLS,
      maxTurns: args["max-turns"] ? Number(args["max-turns"]) : DEFAULT_MAX_TURNS,
      wallClockMsPerTask: args["timeout-ms"] ? Number(args["timeout-ms"]) : DEFAULT_WALL_CLOCK_MS,
      s0Dir: args.s0 ? path.resolve(args.s0) : DEFAULT_S0,
      pricingPath: args.pricing ? path.resolve(args.pricing) : null,
      maintenancePath: args.maintenance ? path.resolve(args.maintenance) : null,
      preregistrationPath: args.preregistration ? path.resolve(args.preregistration) : null,
    });
    console.log(JSON.stringify(summary, null, 2));
  })().catch((err) => {
    console.error(`run-formal.mjs FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
