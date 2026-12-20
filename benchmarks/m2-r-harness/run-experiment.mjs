#!/usr/bin/env node
/**
 * Batch Experiment Runner for PEV v0.3 M2-R-3 (3-Arm Reference Skill Evaluation).
 *
 * Supports:
 * - `--out-dir <dir>`
 * - `--models <json-file | spec1,spec2>` OR `--model <name> [--tier <tier>] [--endpoint <url>] [--api-key-env <VAR>]`
 *   Model spec format for `--models`: `tier=model@apiKeyEnv@endpoint` (or `tier=model`, or JSON array/file)
 * - `--arms A,B,C` (default `A,B,C`)
 * - `--tasks MR-A1,MR-A2,MR-A3,MR-C1,MR-C2,MR-C3` (default all 6)
 * - `--replicates <N>` (default 2)
 * - `--concurrency <K>` (default 1)
 * - `--resume` (skips already completed slots cleanly)
 * - `--dry-run` (generates deterministic balanced run plan, validates catalog/tasks/preregistration, ZERO API calls!)
 * - Pre-first-token infra retry cooldown (<=1 retry) + billing/auth immediate circuit breaker +
 *   consecutive infra failure circuit breaker.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_LLM_ENDPOINT, resolveApiKeyFromEnv } from "../m2-harness/worker/llm-client.mjs";
import { assertNoSecretCliArgs } from "../m2-harness/worker/redactor.mjs";
import { TASK_IDS, getTaskById } from "./lib/tasks.mjs";
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_MAX_TURNS,
  DEFAULT_TEMPERATURE,
  DEFAULT_WALL_CLOCK_MS,
  executeM2RWorkerRun,
  normalizeArm,
} from "./worker.mjs";

export const DEFAULT_ARMS = Object.freeze(["A", "B", "C"]);
export const DEFAULT_SEED = "pev-m2-r-3-formal-20261220";

const PERMUTATIONS_3 = Object.freeze([
  ["A", "B", "C"],
  ["A", "C", "B"],
  ["B", "A", "C"],
  ["B", "C", "A"],
  ["C", "A", "B"],
  ["C", "B", "A"],
]);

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

function writeJsonAtomic(filePath, obj) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Generates a deterministic, Latin-square / permutation-balanced 3-arm run schedule.
 */
export function buildBalancedM2RSchedule({
  models,
  tasks = [...TASK_IDS],
  arms = [...DEFAULT_ARMS],
  replicates = 2,
  seed = DEFAULT_SEED,
}) {
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error("At least one model configuration is required.");
  }
  const normArms = arms.map((a) => normalizeArm(a).code);
  const normTasks = tasks.map((t) => getTaskById(t).taskId);
  if (!Number.isInteger(replicates) || replicates < 1) {
    throw new Error(`replicates must be a positive integer (got ${replicates})`);
  }

  const slots = [];
  let orderIndex = 0;

  for (const modelCfg of models) {
    const tier = modelCfg.tier;
    for (let rep = 1; rep <= replicates; rep += 1) {
      for (let tIdx = 0; tIdx < normTasks.length; tIdx += 1) {
        const taskId = normTasks[tIdx];
        let orderedArms = [...normArms];
        if (normArms.length === 3 && normArms.includes("A") && normArms.includes("B") && normArms.includes("C")) {
          const rng = seededRng(`${seed}|${tier}|${taskId}`);
          const offset = Math.floor(rng() * PERMUTATIONS_3.length);
          orderedArms = [...PERMUTATIONS_3[(offset + rep - 1 + tIdx) % PERMUTATIONS_3.length]];
        } else if (normArms.length === 2) {
          const flip = ((rep + tIdx) & 1) === 1;
          if (flip) orderedArms.reverse();
        }

        for (const arm of orderedArms) {
          orderIndex += 1;
          const repStr = String(rep).padStart(2, "0");
          const runId = `${tier}-${taskId}-${arm}-r${repStr}`;
          slots.push({
            orderIndex,
            runId,
            tier,
            model: modelCfg.model,
            endpoint: modelCfg.endpoint ?? DEFAULT_LLM_ENDPOINT,
            apiKeyEnv: modelCfg.apiKeyEnv ?? null,
            taskId,
            arm,
            armName: normalizeArm(arm).name,
            replicate: rep,
            relDir: `${tier}/${runId}`,
          });
        }
      }
    }
  }

  return {
    format: "pev.m2r.schedule",
    version: 1,
    seed,
    models: models.map((m) => ({
      tier: m.tier,
      model: m.model,
      endpoint: m.endpoint ?? DEFAULT_LLM_ENDPOINT,
      apiKeyEnv: m.apiKeyEnv ?? null,
    })),
    tasks: normTasks,
    arms: normArms,
    replicates,
    plannedRuns: slots.length,
    generatedAt: new Date().toISOString(),
    runs: slots,
  };
}

function isSlotCompleted(runDir) {
  const run = readJsonSafe(path.join(runDir, "run.json"));
  if (!run) return false;
  if (run.excluded === true || run.status === "invalid_infra") return true;
  const oracle = readJsonSafe(path.join(runDir, "oracle.json"));
  return Boolean(oracle && typeof oracle.oraclePassed === "boolean" && run.secret_scan?.ok === true);
}

/**
 * Parses `--models` flag (JSON file path, JSON array string, or comma-separated specs
 * like `lightweight=deepseek-chat,strong=deepseek-reasoner` or `tier=model@ENV@https://...`).
 */
export function parseModelsOption(args) {
  if (args.models) {
    const raw = String(args.models).trim();
    if (existsSync(raw)) {
      const loaded = JSON.parse(readFileSync(raw, "utf8"));
      if (!Array.isArray(loaded)) throw new Error("--models JSON file must contain an array.");
      return loaded;
    }
    if (raw.startsWith("[")) {
      const loaded = JSON.parse(raw);
      if (!Array.isArray(loaded)) throw new Error("--models JSON must be an array.");
      return loaded;
    }
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((spec, idx) => {
        const eqIdx = spec.indexOf("=");
        const tier = eqIdx > 0 ? spec.slice(0, eqIdx).trim() : `tier${idx + 1}`;
        const rest = eqIdx > 0 ? spec.slice(eqIdx + 1).trim() : spec;
        const parts = rest.split("@");
        return {
          tier,
          model: parts[0].trim(),
          apiKeyEnv: parts[1]?.trim() || args["api-key-env"] || null,
          endpoint: parts[2]?.trim() || args.endpoint || DEFAULT_LLM_ENDPOINT,
        };
      });
  }

  if (args.model) {
    return [
      {
        tier: args.tier ?? "default",
        model: String(args.model).trim(),
        apiKeyEnv: args["api-key-env"] ?? null,
        endpoint: args.endpoint ?? DEFAULT_LLM_ENDPOINT,
      },
    ];
  }

  // Dry-run fallback placeholder when user omits --model in --dry-run mode
  if (args["dry-run"] === "true" || args["dry-run"] === true) {
    return [
      {
        tier: args.tier ?? "dryrun",
        model: "dryrun-placeholder-model",
        apiKeyEnv: args["api-key-env"] ?? null,
        endpoint: args.endpoint ?? DEFAULT_LLM_ENDPOINT,
      },
    ];
  }

  throw new Error("Missing --model or --models configuration.");
}

/**
 * Executes a full M2-R-3 batch experiment (or dry-run plan validation).
 */
export async function runM2RExperiment(options) {
  const outDir = path.resolve(options.outDir);
  const dryRun = Boolean(options.dryRun);
  const resume = Boolean(options.resume);
  const concurrency = Math.max(1, Number(options.concurrency ?? 1));
  const maxInfraRetries = Math.min(1, Math.max(0, options.maxInfraRetries ?? 1));
  const infraRetryDelayMs = Math.max(0, options.infraRetryDelayMs ?? 15_000);
  const maxConsecutiveInfraFailures = Math.max(1, options.maxConsecutiveInfraFailures ?? 3);
  const workerExecutor = options.workerExecutor ?? executeM2RWorkerRun;

  mkdirSync(outDir, { recursive: true });

  const schedulePath = path.join(outDir, "run-schedule.json");
  let schedule = null;
  if (resume && existsSync(schedulePath)) {
    schedule = readJsonSafe(schedulePath);
  }
  if (!schedule) {
    schedule = buildBalancedM2RSchedule({
      models: options.models,
      tasks: options.tasks ?? [...TASK_IDS],
      arms: options.arms ?? [...DEFAULT_ARMS],
      replicates: options.replicates ?? 2,
      seed: options.seed ?? DEFAULT_SEED,
    });
    writeJsonAtomic(schedulePath, schedule);
  }

  if (dryRun) {
    const summary = {
      mode: "dry-run",
      outDir,
      schedulePath,
      plannedRuns: schedule.plannedRuns,
      models: schedule.models,
      tasks: schedule.tasks,
      arms: schedule.arms,
      replicates: schedule.replicates,
      apiCallsAttempted: 0,
      sampleSlots: schedule.runs.slice(0, 6),
    };
    writeJsonAtomic(path.join(outDir, "dry-run-summary.json"), summary);
    return summary;
  }

  // Fail fast before launching runs if live API key env vars are missing
  if (!options.workerExecutor) {
    for (const m of schedule.models) {
      resolveApiKeyFromEnv(m.apiKeyEnv);
    }
  }

  const progressPath = path.join(outDir, "progress.json");
  const exclusionsPath = path.join(outDir, "exclusions.jsonl");
  const retriesRoot = path.join(outDir, "infra-retries");

  const slotStates = new Map();
  for (const s of schedule.runs) {
    slotStates.set(s.runId, {
      runId: s.runId,
      tier: s.tier,
      taskId: s.taskId,
      arm: s.arm,
      replicate: s.replicate,
      state: "pending",
      attempts: 0,
      oraclePassed: null,
      excluded: false,
      wallTimeMs: null,
    });
  }

  let circuitBroken = false;
  let circuitBreakReason = null;
  let consecutiveInfraFailures = 0;

  const flushProgress = () => {
    const entries = [...slotStates.values()];
    writeJsonAtomic(progressPath, {
      format: "pev.m2r.progress",
      version: 1,
      updatedAt: new Date().toISOString(),
      plannedRuns: entries.length,
      completedRuns: entries.filter((e) => e.state === "done" || e.state === "skipped_resumed").length,
      excludedRuns: entries.filter((e) => e.excluded).length,
      circuitBroken,
      circuitBreakReason,
      slots: entries,
    });
  };
  flushProgress();

  const runSingleSlot = async (slot) => {
    const st = slotStates.get(slot.runId);
    const runDir = path.join(outDir, slot.relDir);

    if (resume && isSlotCompleted(runDir)) {
      const existing = readJsonSafe(path.join(runDir, "run.json"));
      st.state = "skipped_resumed";
      st.oraclePassed = existing?.oracle?.oraclePassed ?? null;
      st.excluded = Boolean(existing?.excluded);
      st.wallTimeMs = existing?.wall_time_ms ?? null;
      flushProgress();
      return;
    }

    if (circuitBroken) {
      st.state = "aborted_circuit_breaker";
      flushProgress();
      return;
    }

    st.state = "running";
    flushProgress();

    for (let attempt = 1; attempt <= 1 + maxInfraRetries; attempt += 1) {
      st.attempts = attempt;
      if (attempt > 1) {
        // Archive attempt 1 before retry
        const archiveDir = path.join(retriesRoot, `${slot.runId}-attempt${attempt - 1}`);
        if (existsSync(archiveDir)) rmSync(archiveDir, { recursive: true, force: true });
        mkdirSync(retriesRoot, { recursive: true });
        if (existsSync(runDir)) renameSync(runDir, archiveDir);
        if (infraRetryDelayMs > 0) {
          await sleep(infraRetryDelayMs);
        }
      }

      const res = await workerExecutor({
        runDir,
        runId: slot.runId,
        taskId: slot.taskId,
        arm: slot.arm,
        model: slot.model,
        tier: slot.tier,
        replicate: slot.replicate,
        orderIndex: slot.orderIndex,
        endpoint: slot.endpoint,
        apiKeyEnv: slot.apiKeyEnv,
        temperature: options.temperature ?? DEFAULT_TEMPERATURE,
        maxTokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
        maxToolCalls: options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
        maxTurns: options.maxTurns ?? DEFAULT_MAX_TURNS,
        wallClockMs: options.wallClockMs ?? DEFAULT_WALL_CLOCK_MS,
      });

      const isPreFirstTokenInfra = res.run.status === "invalid_infra";
      if (!isPreFirstTokenInfra) {
        consecutiveInfraFailures = 0;
        st.state = "done";
        st.oraclePassed = res.oracle?.oraclePassed ?? false;
        st.excluded = false;
        st.wallTimeMs = res.run.wall_time_ms;
        flushProgress();
        return;
      }

      const fatalBilling = res.run.infraClassification?.fatalCircuitBreak === true;
      const canRetry = !fatalBilling && attempt <= maxInfraRetries && res.run.infraClassification?.retryable !== false;

      appendFileSync(
        exclusionsPath,
        `${JSON.stringify({
          ts: new Date().toISOString(),
          runId: slot.runId,
          attempt,
          willRetry: canRetry,
          category: res.run.infraClassification?.category ?? "unknown",
          error: res.run.infraError ?? null,
        })}\n`,
        "utf8"
      );

      if (fatalBilling) {
        circuitBroken = true;
        circuitBreakReason = `Billing/Auth error on ${slot.runId}: ${res.run.infraError}`;
        st.state = "done";
        st.excluded = true;
        st.oraclePassed = false;
        flushProgress();
        return;
      }

      if (canRetry) {
        continue;
      }

      consecutiveInfraFailures += 1;
      st.state = "done";
      st.excluded = true;
      st.oraclePassed = false;
      if (consecutiveInfraFailures >= maxConsecutiveInfraFailures) {
        circuitBroken = true;
        circuitBreakReason = `${consecutiveInfraFailures} consecutive pre-first-token infra failures (last: ${slot.runId})`;
      }
      flushProgress();
      return;
    }
  };

  // Bounded worker pool
  const limit = Math.max(1, Math.min(concurrency, schedule.runs.length || 1));
  let cursor = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      if (circuitBroken) break;
      const idx = cursor;
      cursor += 1;
      if (idx >= schedule.runs.length) break;
      await runSingleSlot(schedule.runs[idx]);
    }
  });
  await Promise.all(runners);
  flushProgress();

  return {
    mode: "live",
    outDir,
    plannedRuns: schedule.plannedRuns,
    circuitBroken,
    circuitBreakReason,
    slots: [...slotStates.values()],
  };
}

function parseCliArgs(argv) {
  assertNoSecretCliArgs(argv);
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq >= 0) {
      args[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      args[a.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      args[a.slice(2)] = "true";
    }
  }
  return args;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(err?.exitCode ?? 2);
  }
  if (!args["out-dir"]) {
    console.error(
      "Usage: node run-experiment.mjs --out-dir <dir> [--model <m> --tier <t> | --models <spec>] [--arms A,B,C] [--tasks MR-A1,...] [--replicates 2] [--concurrency 1] [--resume] [--dry-run]"
    );
    process.exit(2);
  }
  const models = parseModelsOption(args);
  const arms = args.arms ? String(args.arms).split(",").map((s) => s.trim()).filter(Boolean) : [...DEFAULT_ARMS];
  const tasks = args.tasks ? String(args.tasks).split(",").map((s) => s.trim()).filter(Boolean) : [...TASK_IDS];
  const replicates = args.replicates ? Number(args.replicates) : 2;
  const concurrency = args.concurrency ? Number(args.concurrency) : 1;

  runM2RExperiment({
    outDir: args["out-dir"],
    models,
    arms,
    tasks,
    replicates,
    concurrency,
    resume: args.resume === "true",
    dryRun: args["dry-run"] === "true",
    seed: args.seed ?? DEFAULT_SEED,
    temperature: args.temperature ? Number(args.temperature) : DEFAULT_TEMPERATURE,
    maxTokens: args["max-tokens"] ? Number(args["max-tokens"]) : DEFAULT_MAX_TOKENS,
    maxToolCalls: args["max-tool-calls"] ? Number(args["max-tool-calls"]) : DEFAULT_MAX_TOOL_CALLS,
    maxTurns: args["max-turns"] ? Number(args["max-turns"]) : DEFAULT_MAX_TURNS,
    wallClockMs: args["wall-clock-ms"] ? Number(args["wall-clock-ms"]) : DEFAULT_WALL_CLOCK_MS,
    infraRetryDelayMs: args["infra-retry-delay-ms"] ? Number(args["infra-retry-delay-ms"]) : 15_000,
  })
    .then((res) => {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(err?.exitCode ?? 1);
    });
}
