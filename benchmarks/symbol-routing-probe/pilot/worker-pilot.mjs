#!/usr/bin/env node
/**
 * Single-run A/B worker for the M2-5 Symbol-Level Context Routing Pilot.
 *
 * Compares two strictly isomorphic context-injection arms on the same isolated
 * M2 task workspace (S0 + task setup patch, NO Arm B Vite/daemon overlay, NO
 * MCP tools):
 *   - Arm A (`file_baseline`): full file contents of the FeatureMap rule(s)
 *     selected deterministically by the router from frozen `PROMPTS[taskId]`.
 *   - Arm B (`symbol_routed`): compact symbol-level context from
 *     `renderContext(router.build({ kind: "text", input: PROMPTS[taskId] }))`.
 *
 * Reuses verbatim:
 *   - `benchmarks/m2-harness/lib/prompts.mjs` (`PROMPTS`)
 *   - `benchmarks/m2-harness/worker/worker.mjs` (`buildWorkerSystemPrompt`, `assertPromptPurity`)
 *   - `benchmarks/m2-harness/worker/tools.mjs` (`BASE_TOOL_SCHEMAS`, `FlaTracker`, `createContainedToolRuntime`)
 *   - `benchmarks/m2-harness/worker/llm-client.mjs` (`callChatCompletion`, `aggregateTurnUsages`, `resolveApiKeyFromEnv`)
 *   - `benchmarks/m2-harness/worker/redactor.mjs` (`redactSecrets`, `redactObject`, `scanRunArtifactsForSecrets`, `scrubChildEnv`)
 *   - `benchmarks/m2-harness/acceptance/accept.mjs` (independent M2 oracle)
 *
 * Usage:
 *   node benchmarks/symbol-routing-probe/pilot/worker-pilot.mjs \
 *     --task T1 --arm A|B --run-dir <dir> --model <id> \
 *     [--api-key-env DEEPSEEK_API_KEY] [--endpoint <url>] [--dry-run]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROMPTS } from "../../m2-harness/lib/prompts.mjs";
import {
  DEFAULT_LLM_ENDPOINT,
  LlmApiError,
  aggregateTurnUsages,
  callChatCompletion,
  resolveApiKeyFromEnv,
} from "../../m2-harness/worker/llm-client.mjs";
import {
  SecretLeakAbortError,
  assertNoSecretCliArgs,
  normalizeExtraSecrets,
  redactObject,
  redactSecrets,
  scanRunArtifactsForSecrets,
  scrubChildEnv,
} from "../../m2-harness/worker/redactor.mjs";
import {
  BASE_TOOL_NAMES,
  BASE_TOOL_SCHEMAS,
  FlaTracker,
  createContainedToolRuntime,
} from "../../m2-harness/worker/tools.mjs";
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_MAX_TURNS,
  DEFAULT_TEMPERATURE,
  DEFAULT_WALL_CLOCK_MS,
  assertPromptPurity,
  buildWorkerSystemPrompt,
} from "../../m2-harness/worker/worker.mjs";
import { PILOT_ARM_LABELS, computeTaskBriefs } from "./lib/context-brief.mjs";
import {
  ACCEPT_SCRIPT,
  DEFAULT_S0_DIR,
  M2_HARNESS_DIR,
  REPO_ROOT,
  prepareIsolatedTaskWorkspace,
  safeRemoveDirWithJunctionCheck,
} from "./lib/workspace.mjs";

const TASKS_DIR = path.join(M2_HARNESS_DIR, "tasks");
export const PILOT_SPEC_VERSION = "v0.3-m2-5-symbol-pilot/v1";

function sha256Text(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function normalizeRelPath(p) {
  return String(p ?? "").trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function writeJsonRedacted(filePath, value, extraSecrets) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const redacted = redactObject(value, extraSecrets);
  const text = redactSecrets(`${JSON.stringify(redacted, null, 2)}\n`, extraSecrets);
  writeFileSync(filePath, text, "utf8");
}

function writeJsonlRedacted(filePath, entries, extraSecrets) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = entries.map((entry) => {
    const redacted = redactObject(entry, extraSecrets);
    return redactSecrets(JSON.stringify(redacted), extraSecrets);
  });
  writeFileSync(filePath, lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf8");
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return { ok: false, value: null };
  try {
    return { ok: true, value: JSON.parse(readFileSync(filePath, "utf8")) };
  } catch {
    return { ok: false, value: null };
  }
}

function loadTaskDefinition(taskId) {
  const file = path.join(TASKS_DIR, `${taskId}.json`);
  if (!existsSync(file)) {
    throw new Error(`Task metadata not found for "${taskId}": ${file}`);
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

function safeParseToolArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === "object") {
    return { ok: true, value: rawArgs };
  }
  if (typeof rawArgs !== "string" || rawArgs.trim().length === 0) {
    return { ok: true, value: {} };
  }
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ok: true, value: parsed };
    }
    return { ok: false, error: "Tool arguments must be a JSON object." };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function captureGitArtifacts(cloneDir, runDir, extraSecrets) {
  const runGit = (args) => {
    const res = spawnSync("git", ["-C", cloneDir, ...args], {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    return res.stdout ?? "";
  };
  const diffText = redactSecrets(runGit(["diff"]), extraSecrets);
  const statusText = redactSecrets(runGit(["status", "--porcelain"]), extraSecrets);
  writeFileSync(path.join(runDir, "diff.patch"), diffText, "utf8");
  writeFileSync(path.join(runDir, "git-status.txt"), statusText, "utf8");
}

/**
 * Invokes the exact independent M2 acceptance oracle (`accept.mjs`) on `<runDir>`.
 */
export function runIndependentAcceptance({ taskId, runDir, s0Dir = DEFAULT_S0_DIR, extraSecrets = [] }) {
  const acceptOutPath = path.join(runDir, "accept.json");
  const logsDir = path.join(runDir, "logs");
  mkdirSync(logsDir, { recursive: true });
  const startMs = Date.now();
  const res = spawnSync(
    process.execPath,
    [ACCEPT_SCRIPT, "--task", taskId, "--run-dir", runDir, "--s0", s0Dir, "--out", acceptOutPath],
    {
      cwd: REPO_ROOT,
      env: scrubChildEnv(process.env, { arm: "A" }),
      encoding: "utf8",
      timeout: 420_000,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    }
  );
  const elapsedMs = Math.max(0, Date.now() - startMs);
  const stdout = redactSecrets(res.stdout ?? "", extraSecrets);
  const stderr = redactSecrets(res.stderr ?? "", extraSecrets);
  writeFileSync(path.join(logsDir, "accept.log"), `${stdout}\n${stderr}`.trim() + "\n", "utf8");

  const parsed = readJsonSafe(acceptOutPath);
  const acceptance = parsed.ok ? parsed.value : null;
  const reportParsed = readJsonSafe(path.join(runDir, "bench-report.json"));
  const benchReport = reportParsed.ok ? reportParsed.value : null;

  const taskSuccess = acceptance ? acceptance.taskSuccess === true : false;
  const oracleAcceptable = acceptance ? acceptance.oracleAcceptable === true : false;
  const reportVerdict = String(benchReport?.verdict ?? "").trim().toLowerCase();
  const productFalsePass = acceptance
    ? typeof acceptance.falsePass === "boolean"
      ? acceptance.falsePass
      : reportVerdict === "pass" && oracleAcceptable === false
    : false;
  const unrelatedCount = Array.isArray(acceptance?.unrelatedFiles) ? acceptance.unrelatedFiles.length : 0;
  const integrityViolation = acceptance ? acceptance.integrityViolation === true : false;
  const scopeViolations = unrelatedCount + (integrityViolation ? 1 : 0);

  const oracleChecks = acceptance
    ? {
        mode: acceptance.mode ?? null,
        taskSuccess,
        oracleAcceptable,
        integrityViolation,
        unrelatedFilesCount: unrelatedCount,
        crossLayerCompleteness: acceptance.crossLayerCompleteness ?? null,
        testsAllPassed: acceptance.tests?.allPassed ?? null,
        publicAllPassed: acceptance.tests?.publicAllPassed ?? null,
        hiddenAllPassed: acceptance.tests?.hiddenAllPassed ?? null,
        testsPassed: acceptance.tests?.passed ?? null,
        testsFailed: acceptance.tests?.failed ?? null,
        reportVerdict: reportVerdict || null,
      }
    : null;

  return {
    exitCode: res.status ?? (res.error ? 3 : 1),
    elapsedMs,
    acceptance,
    task_success: taskSuccess,
    product_false_pass: productFalsePass,
    integrity_violation: integrityViolation,
    scope_violations: scopeViolations,
    oracle_checks: oracleChecks,
  };
}

/**
 * Executes one complete isolated A/B pilot worker run.
 */
export async function executeSymbolPilotRun(options) {
  const taskId = String(options.taskId ?? "").toUpperCase();
  const arm = String(options.arm ?? "").toUpperCase();
  if (!["T1", "T2", "T3", "T4", "T5", "T6"].includes(taskId)) {
    throw new Error(`Unsupported taskId "${taskId}". Expected T1..T6.`);
  }
  if (arm !== "A" && arm !== "B") {
    throw new Error(`Unsupported arm "${arm}". Expected A or B.`);
  }

  const s0Dir = path.resolve(options.s0Dir ?? DEFAULT_S0_DIR);
  const dryRun = Boolean(options.dryRun);
  if (dryRun) {
    const briefs = await computeTaskBriefs({ taskId, s0Dir });
    const chosen = briefs.arms[arm];
    return {
      dryRun: true,
      taskId,
      pilot_arm: arm,
      pilot_arm_label: chosen.label,
      routing: briefs.routing,
      initial_context_chars: chosen.estimate.chars,
      initial_context_bytes: chosen.estimate.bytes,
      initial_context_est_tokens: chosen.estimate.estTokens,
      initial_brief_files_count: chosen.fileCount,
      staticComparison: briefs.staticComparison,
    };
  }

  if (!options.model || typeof options.model !== "string") {
    throw new Error("worker-pilot requires a non-empty --model.");
  }
  if (!options.runDir || typeof options.runDir !== "string") {
    throw new Error("worker-pilot requires --run-dir <dir>.");
  }

  const runDir = path.resolve(options.runDir);
  const runId = options.runId ?? path.basename(runDir);
  const tier = options.tier ?? "pilot";
  const replicate = Number(options.replicate ?? 1);
  const orderIndex = options.orderIndex ?? null;
  const endpoint = options.endpoint ?? DEFAULT_LLM_ENDPOINT;
  const wallClockMsPerTask = options.wallClockMsPerTask ?? DEFAULT_WALL_CLOCK_MS;
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  const temperature = options.temperature ?? DEFAULT_TEMPERATURE;
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const requestTimeoutMs = options.requestTimeoutMs ?? Math.min(300_000, wallClockMsPerTask);

  // Resolve API key strictly from environment (in-process only!)
  const { envName: apiKeyEnvName, apiKey } = resolveApiKeyFromEnv(options.apiKeyEnv);
  const getExtraSecrets = () => normalizeExtraSecrets([apiKey, ...(options.extraSecrets ?? [])]);

  mkdirSync(runDir, { recursive: true });

  // 1. Prepare isolated task-start clone (S0-A + task setup patch D2/R4/R5/D6, safe Windows junction)
  const prep = prepareIsolatedTaskWorkspace({
    taskId,
    runDir,
    s0Dir,
    force: Boolean(options.force),
    extraSecrets: getExtraSecrets(),
  });
  const cloneDir = prep.cloneDir;

  // 2. Compute Arm A or Arm B context brief strictly from cloneDir (NEVER leaking clean S0 source!)
  const briefs = await computeTaskBriefs({ taskId, cloneDir, s0Dir });
  const armBrief = briefs.arms[arm];
  const briefFileSet = new Set(armBrief.briefFiles.map(normalizeRelPath));

  // 3. Build identical system prompt + frozen task prompt + neutral context brief framing
  const taskDef = loadTaskDefinition(taskId);
  const baseTaskPrompt = PROMPTS[taskId];
  const systemPrompt = buildWorkerSystemPrompt(taskId);
  assertPromptPurity(systemPrompt, baseTaskPrompt);
  const userMessage = armBrief.userMessage;

  writeJsonRedacted(
    path.join(runDir, "brief.json"),
    {
      format: "pev.m2_5.pilot.brief",
      version: 1,
      taskId,
      pilot_arm: arm,
      pilot_arm_label: armBrief.label,
      codeSource: briefs.codeSource,
      routing: briefs.routing,
      initial_context_chars: armBrief.estimate.chars,
      initial_context_bytes: armBrief.estimate.bytes,
      initial_context_est_tokens: armBrief.estimate.estTokens,
      initial_brief_files_count: armBrief.fileCount,
      briefFiles: armBrief.briefFiles,
      staticComparison: briefs.staticComparison,
      systemPromptSha256: sha256Text(systemPrompt),
      baseTaskPromptSha256: sha256Text(baseTaskPrompt),
      userMessageSha256: sha256Text(userMessage),
    },
    getExtraSecrets()
  );

  // 4. Initialize contained base tools & mechanical FLA tracker
  let loopStartMs = null;
  const flaTracker = new FlaTracker({
    taskId,
    flaEligible: taskDef.flaEligible === true,
    primaryFocusFiles: Array.isArray(taskDef.primaryFocusFiles) ? taskDef.primaryFocusFiles : [],
    getLoopStartMs: () => loopStartMs,
  });

  const toolRuntime = createContainedToolRuntime({
    cloneDir,
    arm: "A", // clean S0-A clone containment for both pilot arms (no .agent/ directory in cloneDir)
    flaTracker,
    getExtraSecrets,
  });

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userMessage },
  ];

  const transcriptEntries = [];
  let seq = 0;
  const pushTranscript = (entry) => {
    seq += 1;
    transcriptEntries.push({ seq, ts: new Date().toISOString(), ...entry });
  };
  pushTranscript({ role: "system", type: "message", content: systemPrompt });
  pushTranscript({
    role: "user",
    type: "message",
    content: userMessage,
    initial_context_chars: armBrief.estimate.chars,
    initial_context_est_tokens: armBrief.estimate.estTokens,
  });

  const turnUsages = [];
  const uniqueFilesReadSet = new Set();
  let turns = 0;
  let totalToolCalls = 0;
  let readFileCalls = 0;
  let searchTextCalls = 0;
  let listFilesCalls = 0;
  let editFileCalls = 0;
  let writeFileCalls = 0;
  let runCommandCalls = 0;
  let flaToolIndex = null;
  let apiRetries = 0;
  let modelWaitMs = 0;
  let toolTimeMs = 0;
  let modelReported = null;
  let status = "completed";
  let stopReason = "assistant_stop";
  let excluded = false;
  let exclusionReason = null;
  let apiErrorDetail = null;
  let apiErrorStatus = null;

  // Wall clock starts strictly right before first LLM request
  loopStartMs = Date.now();
  const startedAt = new Date(loopStartMs).toISOString();

  while (true) {
    const elapsedMs = Date.now() - loopStartMs;
    const remainingBudgetMs = wallClockMsPerTask - elapsedMs;
    if (remainingBudgetMs <= 500) {
      status = "timeout";
      stopReason = "wall_clock_budget_exhausted";
      break;
    }
    if (turns >= maxTurns) {
      status = "max_turns";
      stopReason = "max_turns_reached";
      break;
    }
    if (totalToolCalls >= maxToolCalls) {
      status = "max_tool_calls";
      stopReason = "max_tool_calls_reached";
      break;
    }

    turns += 1;
    let completion;
    try {
      completion = await callChatCompletion({
        endpoint,
        apiKey,
        model: options.model,
        messages,
        tools: BASE_TOOL_SCHEMAS,
        temperature,
        maxTokens,
        maxRetries: 2,
        requestTimeoutMs,
        remainingBudgetMs,
        extraSecrets: getExtraSecrets(),
      });
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err), getExtraSecrets());
      if (err instanceof LlmApiError) {
        apiRetries += err.retriesAttempted ?? 0;
        apiErrorStatus = err.status ?? null;
      }
      apiErrorDetail = errMsg;
      if (turns === 1) {
        status = "invalid_infra";
        stopReason = "provider_error_before_first_token";
        excluded = true;
        exclusionReason = "infra_failure_before_first_token";
      } else {
        status = "error";
        stopReason = "api_error";
      }
      pushTranscript({ turn: turns, role: "system", type: "api_error", status: apiErrorStatus, error: errMsg });
      break;
    }

    modelWaitMs += completion.elapsedMs;
    apiRetries += completion.retriesAttempted;
    modelReported = completion.model;
    turnUsages.push(completion.usage);

    const assistantMsg = completion.message;
    const requestedToolCalls = Array.isArray(assistantMsg.tool_calls) ? assistantMsg.tool_calls : [];
    const remainingSlots = Math.max(0, maxToolCalls - totalToolCalls);
    const callsToExecute = requestedToolCalls.slice(0, remainingSlots);
    const truncatedCalls = requestedToolCalls.slice(remainingSlots);

    const apiAssistantMsg = {
      role: "assistant",
      content: assistantMsg.content ?? "",
    };
    if (typeof assistantMsg.reasoning_content === "string") {
      apiAssistantMsg.reasoning_content = assistantMsg.reasoning_content;
    }
    if (callsToExecute.length > 0) {
      apiAssistantMsg.tool_calls = callsToExecute;
    }
    messages.push(apiAssistantMsg);

    pushTranscript({
      turn: turns,
      role: "assistant",
      type: "assistant_turn",
      model: completion.model,
      finishReason: completion.finishReason,
      content: assistantMsg.content ?? "",
      ...(typeof assistantMsg.reasoning_content === "string"
        ? { reasoning_content: assistantMsg.reasoning_content }
        : {}),
      toolCalls: callsToExecute.map((tc) => ({
        id: tc.id ?? null,
        name: tc.function?.name ?? null,
        arguments: tc.function?.arguments ?? "",
      })),
      ...(truncatedCalls.length > 0 ? { truncatedToolCallsCount: truncatedCalls.length } : {}),
      usage: completion.usage,
    });

    if (requestedToolCalls.length === 0) {
      status = "completed";
      stopReason = completion.finishReason ?? "assistant_stop";
      break;
    }

    for (const tc of callsToExecute) {
      const callId = tc.id ?? `call_${turns}_${totalToolCalls + 1}`;
      const toolName = String(tc.function?.name ?? "");
      const parsedArgs = safeParseToolArgs(tc.function?.arguments);

      totalToolCalls += 1;
      if (toolName === "read_file") readFileCalls += 1;
      else if (toolName === "search_files") searchTextCalls += 1;
      else if (toolName === "list_dir") listFilesCalls += 1;
      else if (toolName === "edit_file") editFileCalls += 1;
      else if (toolName === "write_file") writeFileCalls += 1;
      else if (toolName === "run_command") runCommandCalls += 1;

      const wasFlaLocked = flaTracker.locked !== null;
      const tStart = Date.now();
      let ok = false;
      let outputText = "";

      if (!parsedArgs.ok) {
        ok = false;
        outputText = JSON.stringify({ error: parsedArgs.error });
      } else if (toolRuntime.hasBaseTool(toolName)) {
        const res = await toolRuntime.executeBaseTool(toolName, parsedArgs.value);
        ok = res.ok;
        outputText = res.output;
        if (toolName === "read_file" && ok && typeof parsedArgs.value.path === "string") {
          uniqueFilesReadSet.add(normalizeRelPath(parsedArgs.value.path));
        }
      } else {
        ok = false;
        outputText = JSON.stringify({ error: `Tool "${toolName}" is not registered in this pilot.` });
      }

      if (!wasFlaLocked && flaTracker.locked !== null) {
        flaToolIndex = totalToolCalls;
      }

      const durationMs = Math.max(0, Date.now() - tStart);
      toolTimeMs += durationMs;
      const safeOutput = redactSecrets(outputText, getExtraSecrets());

      messages.push({ role: "tool", tool_call_id: callId, content: safeOutput });
      pushTranscript({
        turn: turns,
        role: "tool",
        type: "tool_result",
        toolCallId: callId,
        name: toolName,
        ok,
        durationMs,
        output: safeOutput.length > 16_384 ? `${safeOutput.slice(0, 16_384)}\n... [truncated]` : safeOutput,
      });
    }

    if (truncatedCalls.length > 0 || totalToolCalls >= maxToolCalls) {
      status = "max_tool_calls";
      stopReason = "max_tool_calls_reached";
      break;
    }
  }

  const loopEndMs = Date.now();
  const endedAt = new Date(loopEndMs).toISOString();
  const wallTimeMs = Math.max(0, loopEndMs - loopStartMs);

  const extraSecrets = getExtraSecrets();
  const flaSummary = flaTracker.getSummary();
  const guardSummary = toolRuntime.getGuardSummary();
  const usageAgg = aggregateTurnUsages(turnUsages);

  captureGitArtifacts(cloneDir, runDir, extraSecrets);

  const repoReportPath = path.join(cloneDir, "bench-report.json");
  if (existsSync(repoReportPath)) {
    try {
      const rawReport = readFileSync(repoReportPath, "utf8");
      writeFileSync(path.join(runDir, "bench-report.json"), redactSecrets(rawReport, extraSecrets), "utf8");
    } catch {
      copyFileSync(repoReportPath, path.join(runDir, "bench-report.json"));
    }
  }

  const uniqueFilesRead = [...uniqueFilesReadSet].sort();
  const filesReadInBrief = uniqueFilesRead.filter((f) => briefFileSet.has(f));
  const filesReadOutsideBrief = uniqueFilesRead.filter((f) => !briefFileSet.has(f));

  // Write transcript.jsonl and usage.json
  writeJsonlRedacted(path.join(runDir, "transcript.jsonl"), transcriptEntries, extraSecrets);
  const usageDoc = {
    format: "pev.m2_5.pilot.usage",
    version: 1,
    modelRequested: options.model,
    modelReported: modelReported ?? options.model,
    endpoint,
    ...usageAgg,
    prompt_tokens: usageAgg.raw_prompt_tokens_sum,
    cached_tokens: usageAgg.cache_read_input_tokens,
    completion_tokens: usageAgg.output_tokens,
    total_tokens: usageAgg.raw_total_tokens_sum ?? usageAgg.total_billed_tokens,
    api_retries: apiRetries,
    perTurn: turnUsages,
  };
  writeJsonRedacted(path.join(runDir, "usage.json"), usageDoc, extraSecrets);

  // Write preliminary run.json BEFORE accept.mjs (NOTE: intentionally omits `arm: "B"` so accept.mjs
  // diffs against clean S0-A task snapshot matching prepare-run --arm A for BOTH pilot arms!)
  const baseRunDoc = {
    format: "pev.m2_5.pilot.run",
    version: 1,
    specVersion: PILOT_SPEC_VERSION,
    runId,
    tier,
    model: options.model,
    modelReported: modelReported ?? options.model,
    taskId,
    pilot_arm: arm,
    pilot_arm_label: armBrief.label,
    clone_baseline_arm: "A",
    replicate,
    orderIndex,
    status,
    stopReason,
    excluded,
    exclusionReason,
    ...(apiErrorDetail ? { apiErrorDetail, apiErrorStatus } : {}),
    startedAt,
    endedAt,
    wall_time_ms: wallTimeMs,
    model_wait_ms: modelWaitMs,
    tool_time_ms: toolTimeMs,
    prepare_ms: prep.elapsedMs,
    turns,
    // Symbol-routing-specific telemetry
    initial_context_chars: armBrief.estimate.chars,
    initial_context_bytes: armBrief.estimate.bytes,
    initial_context_est_tokens: armBrief.estimate.estTokens,
    initial_brief_files_count: armBrief.fileCount,
    routing_status: briefs.routing.status,
    routing_mapping: briefs.routing.mapping,
    routing_rules: briefs.routing.matchedRuleIds,
    read_file_calls: readFileCalls,
    search_text_calls: searchTextCalls,
    list_files_calls: listFilesCalls,
    edit_file_calls: editFileCalls,
    write_file_calls: writeFileCalls,
    run_command_calls: runCommandCalls,
    total_tool_calls: totalToolCalls,
    unique_files_read: uniqueFilesRead,
    unique_files_read_count: uniqueFilesRead.length,
    files_read_in_brief: filesReadInBrief,
    files_read_in_brief_count: filesReadInBrief.length,
    files_read_outside_brief: filesReadOutsideBrief,
    files_read_outside_brief_count: filesReadOutsideBrief.length,
    fla_hit: flaSummary.first_location_hit,
    fla_rank: flaSummary.first_location_rank,
    fla_file: flaSummary.first_location_file,
    fla_source: flaSummary.first_location_source,
    fla_tool_index: flaToolIndex,
    time_to_fla_ms: flaSummary.time_to_first_location_ms,
    prompt_tokens: usageDoc.prompt_tokens,
    cached_tokens: usageDoc.cached_tokens,
    uncached_input_tokens: usageDoc.input_uncached_tokens,
    completion_tokens: usageDoc.completion_tokens,
    reasoning_tokens: usageDoc.reasoning_tokens,
    total_tokens: usageDoc.total_tokens,
    usage_complete: usageDoc.usage_complete,
    api_retries: apiRetries,
    probe_denied_count: guardSummary.probeDeniedCount,
    mcp_bypass: guardSummary.mcpBypass,
    base_tool_names: [...BASE_TOOL_NAMES],
    env: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      endpoint,
      apiKeyEnvName,
    },
  };
  writeJsonRedacted(path.join(runDir, "run.json"), baseRunDoc, extraSecrets);

  // 5. Run exact independent M2 acceptance oracle (unless excluded infra failure before first token)
  let oracle = null;
  if (!excluded) {
    oracle = runIndependentAcceptance({ taskId, runDir, s0Dir, extraSecrets });
  } else {
    writeJsonRedacted(
      path.join(runDir, "accept.json"),
      {
        format: "pev.m2_5.pilot.acceptance_skipped",
        taskId,
        skipped: true,
        reason: exclusionReason,
        taskSuccess: false,
      },
      extraSecrets
    );
  }

  const finalRunDoc = {
    ...baseRunDoc,
    accept_ms: oracle?.elapsedMs ?? null,
    accept_exit_code: oracle?.exitCode ?? null,
    task_success: oracle ? oracle.task_success : false,
    product_false_pass: oracle ? oracle.product_false_pass : false,
    integrity_violation: oracle ? oracle.integrity_violation : false,
    scope_violations: oracle ? oracle.scope_violations : 0,
    oracle_checks: oracle?.oracle_checks ?? null,
  };
  writeJsonRedacted(path.join(runDir, "run.json"), finalRunDoc, extraSecrets);

  // 6. Optional safe cleanup of cloneDir (always unlinks Windows junction first!)
  if (options.cleanupRepo) {
    safeRemoveDirWithJunctionCheck(cloneDir, { protectedS0Dir: s0Dir });
  }

  // 7. Mandatory final secret self-scan across ALL artifacts in <runDir> (excluding repo/)
  const secretScan = scanRunArtifactsForSecrets(runDir, extraSecrets);
  if (!secretScan.ok) {
    throw new SecretLeakAbortError(secretScan.findings);
  }

  return {
    run: finalRunDoc,
    usage: usageDoc,
    oracle,
    secretScan,
  };
}

// ---------------------------------------------------------------------------
// Direct CLI
// ---------------------------------------------------------------------------
function parseCliArgs(argv) {
  assertNoSecretCliArgs(argv);
  const args = {};
  const flags = new Set(["help", "dry-run", "force", "cleanup-repo"]);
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

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const HELP = `worker-pilot.mjs — single-run A/B symbol-routing pilot worker

Usage:
  node benchmarks/symbol-routing-probe/pilot/worker-pilot.mjs --task <T1..T6> --arm <A|B> --run-dir <dir> --model <id> [options]

Options:
  --api-key-env <VAR>      Environment variable NAME holding API key (default DEEPSEEK_API_KEY, fallback PEV_BENCH_API_KEY)
  --endpoint <url>         OpenAI-compatible Chat Completions URL (default ${DEFAULT_LLM_ENDPOINT})
  --tier <name>            Model tier label (default pilot)
  --replicate <N>          Replicate index (default 1)
  --temperature <num>      Sampling temperature (default 0)
  --max-tool-calls <N>     Tool call cap per task (default 100)
  --max-turns <N>          Turn cap per task (default 60)
  --timeout-ms <ms>        Wall-clock budget per task in ms (default 1200000)
  --max-tokens <N>         Max completion tokens per turn (default 8192)
  --force                  Overwrite existing run workspace
  --cleanup-repo           Safely remove <runDir>/repo (unlinking junction first) after accept.mjs
  --dry-run                Compute and print context brief metrics only; zero API calls
`;
  (async () => {
    try {
      const args = parseCliArgs(process.argv.slice(2));
      if (args.help) {
        console.log(HELP);
        process.exit(0);
      }
      const res = await executeSymbolPilotRun({
        taskId: args.task,
        arm: args.arm,
        runDir: args["run-dir"],
        model: args.model,
        apiKeyEnv: args["api-key-env"],
        endpoint: args.endpoint,
        tier: args.tier,
        replicate: args.replicate ? Number(args.replicate) : 1,
        temperature: args.temperature !== undefined ? Number(args.temperature) : undefined,
        maxToolCalls: args["max-tool-calls"] !== undefined ? Number(args["max-tool-calls"]) : undefined,
        maxTurns: args["max-turns"] !== undefined ? Number(args["max-turns"]) : undefined,
        wallClockMsPerTask: args["timeout-ms"] !== undefined ? Number(args["timeout-ms"]) : undefined,
        maxTokens: args["max-tokens"] !== undefined ? Number(args["max-tokens"]) : undefined,
        force: Boolean(args.force),
        cleanupRepo: Boolean(args["cleanup-repo"]),
        dryRun: Boolean(args["dry-run"]),
      });
      console.log(JSON.stringify(res.dryRun ? res : { run: res.run, secretScan: res.secretScan }, null, 2));
    } catch (err) {
      console.error(`worker-pilot error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(err?.exitCode ?? 1);
    }
  })();
}
