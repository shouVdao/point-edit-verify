#!/usr/bin/env node
/**
 * End-to-end single-run & batch pilot orchestrator for the PEV v0.3 M2
 * isomorphic native-MCP benchmark worker.
 *
 * Single run:
 *   node benchmarks/m2-harness/worker/run-pilot.mjs \
 *     --task T2 --arm A|B --run-dir <dir> --model deepseek-flash \
 *     --api-key-env DEEPSEEK_API_KEY [--endpoint https://api.deepseek.com/chat/completions] \
 *     [--arm-b-mirror <dir>] [--tier lightweight] [--replicate 1] [--stage pilot]
 *
 * Batch pilot:
 *   node benchmarks/m2-harness/worker/run-pilot.mjs \
 *     --tasks T2,T4 --arms A,B --replicates 1 --runs-root <dir> --model deepseek-flash \
 *     --api-key-env DEEPSEEK_API_KEY
 *
 * Governance & safety:
 * - Pilot runs are explicitly tagged `stage: "pilot"` and NEVER claim to satisfy
 *   the M2 formal 2x2 gate.
 * - Secret-bearing CLI flags (`--api-key`, `--token`, `--secret`, ...) are
 *   hard-refused (exit code 2).
 * - Child processes (`prepare-run.mjs`, `preflight.mjs`, `accept.mjs`, `score.mjs`,
 *   MCP bridge, worker `run_command`) run with scrubbed environments.
 * - If preflight fails or `runtimeReady !== true`, the Arm B session is stopped
 *   cleanly and the run is marked `invalid_infra` (worker never runs on dirty env).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_LLM_ENDPOINT,
  resolveApiKeyFromEnv,
} from "./llm-client.mjs";
import {
  SecretLeakAbortError,
  assertNoSecretCliArgs,
  normalizeExtraSecrets,
  readDaemonSecretsForAuditOnly,
  redactObject,
  redactSecrets,
  scanRunArtifactsForSecrets,
  scrubChildEnv,
} from "./redactor.mjs";
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_MAX_TURNS,
  DEFAULT_TEMPERATURE,
  DEFAULT_WALL_CLOCK_MS,
  executeWorkerRun,
} from "./worker.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_DIR = path.resolve(THIS_DIR, "..");
const REPO_ROOT = path.resolve(HARNESS_DIR, "..", "..");
const DEFAULT_S0 = path.join(REPO_ROOT, "benchmarks", "midsize-commerce-probe");
const PREPARE_SCRIPT = path.join(HARNESS_DIR, "prepare-run.mjs");
const PREFLIGHT_SCRIPT = path.join(HARNESS_DIR, "preflight.mjs");
const ACCEPT_SCRIPT = path.join(HARNESS_DIR, "acceptance", "accept.mjs");
const SCORE_SCRIPT = path.join(HARNESS_DIR, "score.mjs");
const ARM_B_SESSION_MODULE = path.join(HARNESS_DIR, "runtime", "arm-b-session.mjs");
const PILOT_DISCLAIMER =
  "Exploratory pilot run only (stage=pilot); does NOT satisfy M2 formal 2x2 gate.";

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

function writeJsonRedacted(filePath, value, extraSecrets) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const text = redactSecrets(`${JSON.stringify(redactObject(value, extraSecrets), null, 2)}\n`, extraSecrets);
  writeFileSync(filePath, text, "utf8");
}

/**
 * Discovers the newest valid Arm B runtime mirror under
 * `benchmarks/m2-harness/.cache/arm-b-runtime/<commit>/mirror-manifest.json`.
 */
export function discoverDefaultArmBMirror() {
  const cacheRoot = path.join(HARNESS_DIR, ".cache", "arm-b-runtime");
  if (!existsSync(cacheRoot)) return null;
  let candidates = [];
  try {
    for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(cacheRoot, entry.name);
      const manifestPath = path.join(dir, "mirror-manifest.json");
      if (!existsSync(manifestPath)) continue;
      const parsed = readJsonSafe(manifestPath);
      if (parsed.ok && parsed.value?.format === "pev.m2.arm-b-runtime-mirror") {
        const mtimeMs = statSync(manifestPath).mtimeMs;
        candidates.push({ dir, mtimeMs });
      }
    }
  } catch {
    return null;
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.dir ?? null;
}

function resolveMirrorBinPev(mirrorDir) {
  if (!mirrorDir) return null;
  const binDir = path.join(mirrorDir, "bin");
  const candidate = path.join(binDir, process.platform === "win32" ? "pev.cmd" : "pev");
  return existsSync(candidate) ? candidate : null;
}

function runNodeSubprocess(scriptPath, args, { arm, cwd = REPO_ROOT, timeoutMs = 420_000, extraSecrets = [] }) {
  const startMs = Date.now();
  const env = scrubChildEnv(process.env, { arm });
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  const elapsedMs = Math.max(0, Date.now() - startMs);
  return {
    exitCode: res.status ?? (res.error ? 1 : 0),
    stdout: redactSecrets(res.stdout ?? "", extraSecrets),
    stderr: redactSecrets(res.stderr ?? "", extraSecrets),
    error: res.error ? redactSecrets(String(res.error.message ?? res.error), extraSecrets) : null,
    elapsedMs,
  };
}

/**
 * Fallback headless Arm B daemon launcher used only when
 * `benchmarks/m2-harness/runtime/arm-b-session.mjs` is not present.
 * Loads real `PevDaemon` from the Arm B mirror (or built repo dist) with
 * `headlessContext: true` and `contractAndTestEvidence: true`.
 */
async function startFallbackHeadlessArmBSession({ cloneDir, mirrorDir, logsDir }) {
  const daemonModuleCandidates = [];
  if (mirrorDir) {
    const manifest = readJsonSafe(path.join(mirrorDir, "mirror-manifest.json"));
    if (manifest.ok && typeof manifest.value?.daemonCli === "string") {
      daemonModuleCandidates.push(path.join(path.dirname(manifest.value.daemonCli), "index.js"));
    }
    daemonModuleCandidates.push(
      path.join(mirrorDir, "workspace", "node_modules", "@pev", "daemon", "dist", "index.js")
    );
  }
  daemonModuleCandidates.push(path.join(REPO_ROOT, "packages", "daemon", "dist", "index.js"));

  const daemonModPath = daemonModuleCandidates.find((p) => existsSync(p));
  if (!daemonModPath) {
    throw new Error(
      `Unable to locate @pev/daemon dist/index.js (checked: ${daemonModuleCandidates.join(", ")}).`
    );
  }

  const mod = await import(pathToFileURL(daemonModPath).href);
  const PevDaemon = mod.PevDaemon;
  if (typeof PevDaemon !== "function") {
    throw new Error(`Invalid @pev/daemon module at ${daemonModPath}: missing PevDaemon export.`);
  }

  const daemon = new PevDaemon({
    projectRoot: cloneDir,
    port: 0,
    requireProxySecret: true,
    modes: {
      headlessContext: true,
      contractAndTestEvidence: true,
    },
  });

  const registration = await daemon.start();
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    path.join(logsDir, "daemon.log"),
    `[${new Date().toISOString()}] Started headless PevDaemon on 127.0.0.1:${registration.port} (pid=${registration.pid}, projectId=${registration.projectId})\n`,
    "utf8"
  );

  return {
    mode: "headless",
    browserAttached: false,
    port: registration.port,
    pid: registration.pid,
    stop: async () => {
      await daemon.stop();
    },
  };
}

/**
 * Starts the Arm B runtime session (preferring `../runtime/arm-b-session.mjs` when present).
 */
async function startArmBRuntime({ cloneDir, mirrorDir, mode, route, logsDir }) {
  if (existsSync(ARM_B_SESSION_MODULE)) {
    const mod = await import(pathToFileURL(ARM_B_SESSION_MODULE).href);
    const startFn = mod.startArmBSession;
    if (typeof startFn !== "function") {
      throw new Error(`Module ${ARM_B_SESSION_MODULE} does not export startArmBSession.`);
    }
    const session = await startFn({
      cloneDir,
      mirrorDir,
      mode,
      route,
      logsDir,
    });
    const stopFn =
      typeof session?.stop === "function"
        ? () => session.stop()
        : typeof session?.close === "function"
          ? () => session.close()
          : typeof session?.shutdown === "function"
            ? () => session.shutdown()
            : async () => {};
    return {
      mode: session?.mode ?? mode,
      browserAttached: Boolean(
        session?.browserAttached ?? session?.browser?.attached ?? (mode === "browser")
      ),
      mcpCommand: session?.mcpCommand ?? null,
      mcpArgs: Array.isArray(session?.mcpArgs) ? session.mcpArgs : null,
      getLogsSummary:
        typeof session?.getLogsSummary === "function" ? () => session.getLogsSummary() : null,
      stop: stopFn,
    };
  }

  if (mode === "browser") {
    throw new Error(
      `Arm B browser mode for T1/T5 requires ${toPosix(path.relative(REPO_ROOT, ARM_B_SESSION_MODULE))}, which is not present.`
    );
  }

  return await startFallbackHeadlessArmBSession({ cloneDir, mirrorDir, logsDir });
}

function writeInfraFailedArtifacts({
  runDir,
  runId,
  taskId,
  arm,
  model,
  endpoint,
  apiKeyEnvName,
  tier,
  replicate,
  orderIndex,
  stage,
  reason,
  timings,
  pevMode,
  browserAttached,
  extraSecrets,
}) {
  const nowIso = new Date().toISOString();
  writeJsonRedacted(
    path.join(runDir, "usage.json"),
    {
      format: "pev.m2.usage",
      version: 1,
      modelRequested: model,
      modelReported: null,
      endpoint,
      turns: 0,
      input_uncached_tokens: null,
      cache_read_input_tokens: null,
      cache_write_input_tokens: null,
      cache_write_accounting: "unavailable",
      output_tokens: null,
      reasoning_tokens: null,
      total_billed_tokens: null,
      fixed_overhead_tokens: null,
      usage_complete: false,
      api_retries: 0,
      perTurn: [],
    },
    extraSecrets
  );
  writeJsonRedacted(
    path.join(runDir, "timing.json"),
    {
      format: "pev.m2.timing",
      version: 1,
      startedAt: nowIso,
      endedAt: nowIso,
      wall_time_ms: null,
      time_to_first_location_ms: null,
      model_wait_ms: null,
      tool_time_ms: null,
      mcp_time_ms: null,
      prepare_ms: timings.prepare_ms ?? null,
      preflight_ms: timings.preflight_ms ?? null,
      session_startup_ms: timings.session_startup_ms ?? null,
      accept_ms: null,
    },
    extraSecrets
  );
  writeJsonRedacted(
    path.join(runDir, "env.json"),
    {
      format: "pev.m2.env",
      version: 1,
      generatedAt: nowIso,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      tz: "UTC",
      ci: "1",
      arm,
      modelRequested: model,
      endpoint,
      apiKeyEnvName,
      pevMode,
      browserAttached,
    },
    extraSecrets
  );
  writeFileSync(path.join(runDir, "mcp-calls.jsonl"), "", "utf8");
  writeFileSync(path.join(runDir, "transcript.jsonl"), "", "utf8");

  const runDoc = {
    format: "pev.m2.run",
    version: 1,
    specVersion: "v0.3-m2-1",
    runId,
    stage,
    tier,
    model,
    taskId,
    arm,
    replicate,
    orderIndex,
    status: "invalid_infra",
    stopReason: "invalid_infra",
    excluded: true,
    exclusionReason: "infra_failure_before_first_token",
    exclusionDetail: redactSecrets(reason, extraSecrets),
    startedAt: nowIso,
    endedAt: nowIso,
    wall_time_ms: null,
    time_to_first_location_ms: null,
    turns: 0,
    tool_calls_total: 0,
    base_tool_calls: 0,
    mcp_calls: 0,
    mcp_errors: 0,
    mcp_tools_exposed: 0,
    api_retries: 0,
    first_location_hit: null,
    first_location_rank: null,
    first_location_breadth: null,
    first_location_file: null,
    first_location_source: null,
    probe_denied_count: 0,
    mcpBypass: false,
    mcp_bypass: false,
    hiddenLeak: false,
    armMixing: false,
    integrityViolation: null,
    pevMode,
    browserAttached,
    ...(stage === "formal" ? {} : { pilotDisclaimer: PILOT_DISCLAIMER }),
  };
  writeJsonRedacted(path.join(runDir, "run.json"), runDoc, extraSecrets);
  return runDoc;
}

/**
 * Executes the full single-run pipeline:
 *   prepare-run -> (Arm B session) -> preflight -> worker -> (stop session) -> accept -> backfill + secret scan
 *
 * @param {{
 *   taskId: string,
 *   arm: "A" | "B",
 *   runDir: string,
 *   model: string,
 *   apiKeyEnv?: string,
 *   endpoint?: string,
 *   armBMirror?: string | null,
 *   tier?: string,
 *   replicate?: number,
 *   orderIndex?: number | null,
 *   stage?: string,
 *   runId?: string,
 *   temperature?: number,
 *   maxTokens?: number,
 *   maxToolCalls?: number,
 *   maxTurns?: number,
 *   wallClockMsPerTask?: number,
 *   requestTimeoutMs?: number,
 *   pevMode?: "auto" | "headless" | "browser",
 *   s0Dir?: string,
 *   force?: boolean,
 * }} options
 */
export async function runSinglePilot(options) {
  const taskId = String(options.taskId ?? "").toUpperCase();
  const arm = String(options.arm ?? "").toUpperCase();
  if (!["T1", "T2", "T3", "T4", "T5", "T6"].includes(taskId)) {
    throw new Error(`Invalid taskId "${taskId}". Expected T1..T6.`);
  }
  if (arm !== "A" && arm !== "B") {
    throw new Error(`Invalid arm "${arm}". Expected A or B.`);
  }

  const runDir = path.resolve(options.runDir);
  const cloneDir = path.join(runDir, "repo");
  const logsDir = path.join(runDir, "logs");
  const s0Dir = path.resolve(options.s0Dir ?? DEFAULT_S0);
  const runId = options.runId ?? path.basename(runDir);
  const stage = options.stage ?? "pilot";
  const tier = options.tier ?? "lightweight";
  const replicate = options.replicate ?? 1;
  const orderIndex = options.orderIndex ?? null;
  const endpoint = options.endpoint ?? DEFAULT_LLM_ENDPOINT;

  // Validate API key presence upfront (kept in-process only!)
  const { envName: apiKeyEnvName, apiKey } = resolveApiKeyFromEnv(options.apiKeyEnv);
  const collectedSecrets = new Set([apiKey]);
  const getExtraSecrets = () => normalizeExtraSecrets([...collectedSecrets]);

  const resolvedMirrorDir =
    arm === "B"
      ? options.armBMirror
        ? path.resolve(options.armBMirror)
        : discoverDefaultArmBMirror()
      : null;
  const mirrorBinDir =
    resolvedMirrorDir && existsSync(path.join(resolvedMirrorDir, "bin"))
      ? path.join(resolvedMirrorDir, "bin")
      : null;
  const mirrorBinPev = resolveMirrorBinPev(resolvedMirrorDir);

  const requestedPevMode = options.pevMode ?? "auto";
  const effectivePevMode =
    arm === "A"
      ? null
      : requestedPevMode === "auto"
        ? taskId === "T1" || taskId === "T5"
          ? "browser"
          : "headless"
        : requestedPevMode;

  mkdirSync(logsDir, { recursive: true });

  const timings = {
    prepare_ms: null,
    session_startup_ms: null,
    preflight_ms: null,
    accept_ms: null,
  };

  // 1. Prepare clean task clone
  const prepareArgs = [
    "--task",
    taskId,
    "--arm",
    arm,
    "--run-dir",
    runDir,
    "--s0",
    s0Dir,
    "--json",
  ];
  if (options.force) prepareArgs.push("--force");
  if (arm === "B" && resolvedMirrorDir) {
    prepareArgs.push("--arm-b-mirror", resolvedMirrorDir);
  }

  const prepRes = runNodeSubprocess(PREPARE_SCRIPT, prepareArgs, {
    arm,
    extraSecrets: getExtraSecrets(),
  });
  timings.prepare_ms = prepRes.elapsedMs;
  writeFileSync(
    path.join(logsDir, "prepare.log"),
    `${prepRes.stdout}\n${prepRes.stderr}`.trim() + "\n",
    "utf8"
  );
  if (prepRes.exitCode !== 0 || !existsSync(path.join(cloneDir, "package.json"))) {
    const runDoc = writeInfraFailedArtifacts({
      runDir,
      runId,
      taskId,
      arm,
      model: options.model,
      endpoint,
      apiKeyEnvName,
      tier,
      replicate,
      orderIndex,
      stage,
      reason: `prepare_run_failed (exit=${prepRes.exitCode}): ${prepRes.stderr || prepRes.stdout}`,
      timings,
      pevMode: effectivePevMode,
      browserAttached: false,
      extraSecrets: getExtraSecrets(),
    });
    return { ok: false, invalidInfra: true, run: runDoc, acceptance: null };
  }

  // 2. Start Arm B runtime session (if Arm B) + 3. Preflight + 4. Worker
  let session = null;
  let browserAttached = false;
  let workerResult = null;
  let preflightFailedRun = null;

  try {
    if (arm === "B") {
      const sessStart = Date.now();
      try {
        session = await startArmBRuntime({
          cloneDir,
          mirrorDir: resolvedMirrorDir,
          mode: effectivePevMode,
          route: "/checkout",
          logsDir,
        });
        browserAttached = Boolean(session.browserAttached);
      } catch (err) {
        timings.session_startup_ms = Math.max(0, Date.now() - sessStart);
        const reason = `arm_b_session_start_failed: ${err instanceof Error ? err.message : String(err)}`;
        preflightFailedRun = writeInfraFailedArtifacts({
          runDir,
          runId,
          taskId,
          arm,
          model: options.model,
          endpoint,
          apiKeyEnvName,
          tier,
          replicate,
          orderIndex,
          stage,
          reason,
          timings,
          pevMode: effectivePevMode,
          browserAttached: false,
          extraSecrets: getExtraSecrets(),
        });
      }
      if (!preflightFailedRun) {
        timings.session_startup_ms = Math.max(0, Date.now() - sessStart);
        // Harvest daemon secrets strictly in-process for final redaction verification
        for (const s of readDaemonSecretsForAuditOnly(cloneDir)) {
          collectedSecrets.add(s);
        }
      }
    }

    // 3. Run preflight audit
    if (!preflightFailedRun) {
      const preflightOut = path.join(runDir, "preflight.json");
      const preflightArgs = [
        "--clone",
        cloneDir,
        "--arm",
        arm,
        "--s0",
        s0Dir,
        "--out",
        preflightOut,
      ];
      if (arm === "B") {
        preflightArgs.push("--require-daemon", "--mcp-smoke");
        const mcpCmdForPreflight = session?.mcpCommand ?? mirrorBinPev;
        if (mcpCmdForPreflight) {
          preflightArgs.push("--mcp-command", mcpCmdForPreflight);
        }
        if (effectivePevMode === "browser") {
          preflightArgs.push("--require-browser");
        }
      }

      const preRes = runNodeSubprocess(PREFLIGHT_SCRIPT, preflightArgs, {
        arm,
        extraSecrets: getExtraSecrets(),
      });
      timings.preflight_ms = preRes.elapsedMs;
      writeFileSync(
        path.join(logsDir, "preflight.log"),
        `${preRes.stdout}\n${preRes.stderr}`.trim() + "\n",
        "utf8"
      );

      const preDoc = readJsonSafe(preflightOut);
      const preOk =
        preRes.exitCode === 0 &&
        preDoc.ok &&
        preDoc.value?.pass === true &&
        preDoc.value?.runtimeReady === true &&
        preDoc.value?.tokenLogged !== true;

      if (!preOk) {
        const failedChecks = Array.isArray(preDoc.value?.checks)
          ? preDoc.value.checks
              .filter((c) => !c.ok)
              .map((c) => c.id)
              .join(", ")
          : "unknown";
        preflightFailedRun = writeInfraFailedArtifacts({
          runDir,
          runId,
          taskId,
          arm,
          model: options.model,
          endpoint,
          apiKeyEnvName,
          tier,
          replicate,
          orderIndex,
          stage,
          reason: `preflight_not_ready (exit=${preRes.exitCode}, pass=${preDoc.value?.pass}, runtimeReady=${preDoc.value?.runtimeReady}, failedChecks=[${failedChecks}])`,
          timings,
          pevMode: effectivePevMode,
          browserAttached,
          extraSecrets: getExtraSecrets(),
        });
      }
    }

    // 4. Execute isomorphic worker loop
    if (!preflightFailedRun) {
      workerResult = await executeWorkerRun({
        runDir,
        cloneDir,
        taskId,
        arm,
        model: options.model,
        apiKeyEnv: apiKeyEnvName,
        endpoint,
        tier,
        replicate,
        orderIndex,
        stage,
        runId,
        temperature: options.temperature ?? DEFAULT_TEMPERATURE,
        maxTokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
        maxToolCalls: options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
        maxTurns: options.maxTurns ?? DEFAULT_MAX_TURNS,
        wallClockMsPerTask: options.wallClockMsPerTask ?? DEFAULT_WALL_CLOCK_MS,
        requestTimeoutMs: options.requestTimeoutMs,
        armBMirrorDir: arm === "B" ? resolvedMirrorDir : null,
        armBMirrorBinDir: arm === "B" ? mirrorBinDir : null,
        mcpCommand: arm === "B" ? session?.mcpCommand ?? null : null,
        mcpArgs: arm === "B" ? session?.mcpArgs ?? null : null,
        pevMode: effectivePevMode,
        browserAttached,
        extraSecrets: getExtraSecrets(),
        timingsPrefix: {
          prepare_ms: timings.prepare_ms,
          preflight_ms: timings.preflight_ms,
          session_startup_ms: timings.session_startup_ms,
        },
      });
    }
  } finally {
    // 5. Retain sanitized Arm B session logs and stop session cleanly before oracle
    if (session && typeof session.getLogsSummary === "function") {
      try {
        writeJsonRedacted(
          path.join(logsDir, "arm-b-session.json"),
          session.getLogsSummary(),
          getExtraSecrets()
        );
      } catch {
        // best-effort log retention
      }
    }
    if (session && typeof session.stop === "function") {
      try {
        await session.stop();
      } catch {
        // best-effort teardown
      }
    }
  }

  if (preflightFailedRun) {
    const scan = scanRunArtifactsForSecrets(runDir, getExtraSecrets());
    if (!scan.ok) throw new SecretLeakAbortError(scan.findings);
    return { ok: false, invalidInfra: true, run: preflightFailedRun, acceptance: null };
  }

  // 6. Run independent oracle acceptance
  const acceptRes = runNodeSubprocess(
    ACCEPT_SCRIPT,
    ["--task", taskId, "--run-dir", runDir, "--s0", s0Dir],
    { arm: "A", extraSecrets: getExtraSecrets() }
  );
  timings.accept_ms = acceptRes.elapsedMs;
  writeFileSync(
    path.join(logsDir, "accept.log"),
    `${acceptRes.stdout}\n${acceptRes.stderr}`.trim() + "\n",
    "utf8"
  );

  const acceptanceParsed = readJsonSafe(path.join(runDir, "acceptance.json"));
  const acceptance = acceptanceParsed.ok ? acceptanceParsed.value : null;

  // 7. Backfill run.json & timing.json with oracle integrity / timing breakdown
  const runJsonPath = path.join(runDir, "run.json");
  const timingJsonPath = path.join(runDir, "timing.json");
  const runDoc = {
    ...(workerResult?.run ?? {}),
    integrityViolation: acceptance ? acceptance.integrityViolation === true : null,
    taskSuccess: acceptance ? acceptance.taskSuccess === true : null,
    falsePass: acceptance && typeof acceptance.falsePass === "boolean" ? acceptance.falsePass : null,
    acceptExitCode: acceptRes.exitCode,
    ...(stage === "formal" ? {} : { pilotDisclaimer: PILOT_DISCLAIMER }),
  };
  writeJsonRedacted(runJsonPath, runDoc, getExtraSecrets());

  const timingDoc = {
    ...(workerResult?.timing ?? {}),
    prepare_ms: timings.prepare_ms,
    session_startup_ms: timings.session_startup_ms,
    preflight_ms: timings.preflight_ms,
    accept_ms: timings.accept_ms,
  };
  writeJsonRedacted(timingJsonPath, timingDoc, getExtraSecrets());

  // Final mandatory secret self-scan across ALL files in <runDir> (excluding repo/)
  const finalScan = scanRunArtifactsForSecrets(runDir, getExtraSecrets());
  if (!finalScan.ok) {
    throw new SecretLeakAbortError(finalScan.findings);
  }

  return {
    ok: true,
    invalidInfra: runDoc.excluded === true,
    run: runDoc,
    usage: workerResult?.usage ?? null,
    timing: timingDoc,
    acceptance,
    secretScan: finalScan,
  };
}

/**
 * Generates deterministic block-randomized run order across (task, replicate)
 * so Arm A and Arm B are balanced within each block and recorded in `run-order.json`.
 */
export function buildPilotRunOrder({ tasks, arms, replicates, tier, seed, stage }) {
  const entries = [];
  let orderIndex = 0;
  for (let rep = 1; rep <= replicates; rep += 1) {
    for (const taskId of tasks) {
      const orderedArms = [...arms];
      if (orderedArms.length === 2) {
        const digest = createHash("sha256")
          .update(`${seed}|${tier}|${taskId}|${rep}`)
          .digest();
        if ((digest[0] & 1) === 1) {
          orderedArms.reverse();
        }
      }
      for (const arm of orderedArms) {
        orderIndex += 1;
        const repStr = String(rep).padStart(2, "0");
        entries.push({
          orderIndex,
          runId: `${taskId}-${arm}-r${repStr}`,
          stage,
          tier,
          taskId,
          arm,
          replicate: rep,
        });
      }
    }
  }
  return {
    format: "pev.m2.run-order",
    version: 1,
    stage,
    seed,
    generatedAt: new Date().toISOString(),
    pilotDisclaimer: PILOT_DISCLAIMER,
    runs: entries,
  };
}

/**
 * Executes a deterministic batch of pilot runs under `--runs-root` and runs `score.mjs`.
 */
export async function runBatchPilot(options) {
  const runsRoot = path.resolve(options.runsRoot);
  mkdirSync(runsRoot, { recursive: true });

  const tasks = options.tasks;
  const arms = options.arms;
  const replicates = options.replicates ?? 1;
  const tier = options.tier ?? "lightweight";
  const stage = options.stage ?? "pilot";
  const seed = options.seed ?? "pev-m2-pilot-20261220";

  const orderDoc = buildPilotRunOrder({ tasks, arms, replicates, tier, seed, stage });
  writeFileSync(
    path.join(runsRoot, "run-order.json"),
    `${JSON.stringify(orderDoc, null, 2)}\n`,
    "utf8"
  );

  const results = [];
  const exclusionsPath = path.join(runsRoot, "exclusions.jsonl");

  for (const slot of orderDoc.runs) {
    const runDir = path.join(runsRoot, slot.runId);
    const res = await runSinglePilot({
      ...options,
      taskId: slot.taskId,
      arm: slot.arm,
      runDir,
      runId: slot.runId,
      tier: slot.tier,
      replicate: slot.replicate,
      orderIndex: slot.orderIndex,
      stage,
    });
    results.push(res);

    if (res.run?.excluded === true) {
      const exclEntry = {
        ts: new Date().toISOString(),
        runId: slot.runId,
        taskId: slot.taskId,
        arm: slot.arm,
        tier: slot.tier,
        replicate: slot.replicate,
        reason: res.run.exclusionReason ?? "invalid_infra",
      };
      appendFileSync(exclusionsPath, `${JSON.stringify(exclEntry)}\n`, "utf8");
    }
  }

  let scoreSummary = null;
  if (!options.skipScore) {
    const scoreJsonOut = path.join(runsRoot, "score.json");
    const scoreMdOut = path.join(runsRoot, "score.md");
    const scoreRes = runNodeSubprocess(
      SCORE_SCRIPT,
      ["--runs-root", runsRoot, "--label", stage, "--out", scoreJsonOut, "--md", scoreMdOut],
      { arm: "A" }
    );
    scoreSummary = {
      exitCode: scoreRes.exitCode,
      scoreJson: existsSync(scoreJsonOut) ? toPosix(scoreJsonOut) : null,
      scoreMd: existsSync(scoreMdOut) ? toPosix(scoreMdOut) : null,
    };
  }

  return {
    ok: true,
    runsRoot: toPosix(runsRoot),
    stage,
    pilotDisclaimer: PILOT_DISCLAIMER,
    plannedRuns: orderDoc.runs.length,
    results: results.map((r) => ({
      runId: r.run?.runId ?? null,
      taskId: r.run?.taskId ?? null,
      arm: r.run?.arm ?? null,
      status: r.run?.status ?? null,
      excluded: r.run?.excluded ?? false,
      taskSuccess: r.acceptance?.taskSuccess ?? null,
      falsePass: r.acceptance?.falsePass ?? null,
      firstLocationHit: r.run?.first_location_hit ?? null,
      toolCallsTotal: r.run?.tool_calls_total ?? null,
      mcpCalls: r.run?.mcp_calls ?? null,
      wallTimeMs: r.run?.wall_time_ms ?? null,
    })),
    score: scoreSummary,
  };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------
function parseCliArgs(argv) {
  assertNoSecretCliArgs(argv);
  const args = {};
  const flags = new Set(["help", "force", "skip-score"]);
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

const HELP = `run-pilot.mjs — M2 isomorphic native-MCP benchmark pilot orchestrator

Single-run usage:
  node benchmarks/m2-harness/worker/run-pilot.mjs \\
    --task <T1..T6> --arm <A|B> --run-dir <dir> --model <id> \\
    [--api-key-env DEEPSEEK_API_KEY] [--endpoint ${DEFAULT_LLM_ENDPOINT}] \\
    [--arm-b-mirror <dir>] [--tier lightweight] [--replicate 1] [--stage pilot]

Batch pilot usage:
  node benchmarks/m2-harness/worker/run-pilot.mjs \\
    --tasks T2,T4 --arms A,B --replicates 1 --runs-root <dir> --model <id> \\
    [--api-key-env DEEPSEEK_API_KEY] [--seed pev-m2-pilot-20261220]

Options:
  --api-key-env <VAR>      Environment variable NAME holding the API key (default DEEPSEEK_API_KEY, fallback PEV_BENCH_API_KEY)
                           NOTE: passing --api-key / --token / --secret is HARD-REFUSED (exit 2).
  --endpoint <url>         OpenAI-compatible Chat Completions endpoint
  --arm-b-mirror <dir>     Pre-built Arm B runtime mirror dir (auto-discovered if omitted)
  --tier <name>            Model tier label (default lightweight)
  --replicate <N>          Replicate number in single-run mode (default 1)
  --replicates <N>         Replicates per cell in batch mode (default 1)
  --stage <name>           Stage label (default pilot; pilot runs never satisfy M2 formal gate)
  --pev-mode <mode>        auto (default: browser for T1/T5, headless for T2/T3/T4/T6) | headless | browser
  --temperature <num>      Sampling temperature (default 0)
  --max-tool-calls <N>     Tool call cap per task (default 100)
  --max-turns <N>          Turn cap per task (default 60)
  --timeout-ms <ms>        Wall-clock budget per task in ms (default 1200000 = 20m)
  --max-tokens <N>         Max completion tokens per turn (default 8192)
  --s0 <dir>               Frozen S0 repo path (default benchmarks/midsize-commerce-probe)
  --force                  Overwrite existing run clone directory
  --skip-score             Batch mode: skip running score.mjs at the end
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
      console.error(`run-pilot.mjs: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(err?.exitCode ?? 2);
    }

    if (args.help) {
      console.log(HELP);
      process.exit(0);
    }

    if (!args.model) {
      console.error("run-pilot.mjs: --model is required.\n\n" + HELP);
      process.exit(2);
    }

    const common = {
      model: args.model,
      apiKeyEnv: args["api-key-env"],
      endpoint: args.endpoint ?? DEFAULT_LLM_ENDPOINT,
      armBMirror: args["arm-b-mirror"] ?? null,
      tier: args.tier ?? "lightweight",
      stage: args.stage ?? "pilot",
      pevMode: args["pev-mode"] ?? "auto",
      temperature: args.temperature !== undefined ? Number(args.temperature) : DEFAULT_TEMPERATURE,
      maxToolCalls: args["max-tool-calls"] ? Number(args["max-tool-calls"]) : DEFAULT_MAX_TOOL_CALLS,
      maxTurns: args["max-turns"] ? Number(args["max-turns"]) : DEFAULT_MAX_TURNS,
      wallClockMsPerTask: args["timeout-ms"] ? Number(args["timeout-ms"]) : DEFAULT_WALL_CLOCK_MS,
      maxTokens: args["max-tokens"] ? Number(args["max-tokens"]) : DEFAULT_MAX_TOKENS,
      s0Dir: args.s0 ? path.resolve(args.s0) : DEFAULT_S0,
      force: Boolean(args.force),
    };

    const isBatch = Boolean(args.tasks || args["runs-root"]);
    if (isBatch) {
      if (!args.tasks || !args["runs-root"]) {
        console.error("run-pilot.mjs: batch mode requires both --tasks and --runs-root.\n\n" + HELP);
        process.exit(2);
      }
      const tasks = String(args.tasks)
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const arms = String(args.arms ?? "A,B")
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const replicates = args.replicates ? Number(args.replicates) : 1;

      const summary = await runBatchPilot({
        ...common,
        tasks,
        arms,
        replicates,
        runsRoot: path.resolve(args["runs-root"]),
        seed: args.seed ?? "pev-m2-pilot-20261220",
        skipScore: Boolean(args["skip-score"]),
      });
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    if (!args.task || !args.arm || !args["run-dir"]) {
      console.error(
        "run-pilot.mjs: single-run mode requires --task, --arm, and --run-dir (or use --tasks and --runs-root for batch mode).\n\n" +
          HELP
      );
      process.exit(2);
    }

    const res = await runSinglePilot({
      ...common,
      taskId: args.task,
      arm: args.arm,
      runDir: path.resolve(args["run-dir"]),
      replicate: args.replicate ? Number(args.replicate) : 1,
    });

    console.log(
      JSON.stringify(
        {
          ok: res.ok,
          invalidInfra: res.invalidInfra,
          pilotDisclaimer: PILOT_DISCLAIMER,
          runId: res.run?.runId ?? null,
          taskId: res.run?.taskId ?? null,
          arm: res.run?.arm ?? null,
          status: res.run?.status ?? null,
          excluded: res.run?.excluded ?? false,
          exclusionReason: res.run?.exclusionReason ?? null,
          taskSuccess: res.acceptance?.taskSuccess ?? null,
          falsePass: res.acceptance?.falsePass ?? null,
          integrityViolation: res.acceptance?.integrityViolation ?? null,
          firstLocationHit: res.run?.first_location_hit ?? null,
          toolCallsTotal: res.run?.tool_calls_total ?? null,
          mcpCalls: res.run?.mcp_calls ?? null,
          wallTimeMs: res.run?.wall_time_ms ?? null,
          usageComplete: res.usage?.usage_complete ?? null,
          totalBilledTokens: res.usage?.total_billed_tokens ?? null,
        },
        null,
        2
      )
    );
    if (res.invalidInfra) {
      process.exitCode = 1;
    }
  })().catch((err) => {
    console.error(`run-pilot.mjs FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
