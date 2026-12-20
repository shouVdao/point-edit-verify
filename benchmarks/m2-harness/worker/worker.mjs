#!/usr/bin/env node
/**
 * Isomorphic Arm A / Arm B native-MCP benchmark worker for PEV v0.3 M2.
 *
 * Strict isomorphism & fairness invariants (docs/v0.3-m2-benchmark-spec.md §2–§3):
 * - Identical system prompt (zero PROMPT_FORBIDDEN_TOKENS), user prompt (verbatim
 *   from lib/prompts.mjs), base coding tools, limits, temperature, and retry policy
 *   across Arm A and Arm B.
 * - Arm B ONLY adds the 8 dynamically discovered read-only PEV MCP tools over stdio
 *   (McpStdioClient); Arm B is never hinted to call them.
 * - Wall clock (`wall_time_ms`) starts immediately before the first LLM request and
 *   stops when the loop ends — excluding prepare/preflight/session startup/accept.
 * - `run.json.tool_calls_total` matches `transcript.jsonl` assistant `toolCalls`
 *   count 100% (zero `tool_calls_mismatch_vs_transcript` in formal-analysis/loader.mjs).
 * - Zero secrets on disk: centralized redaction on every file + mandatory final
 *   self-scan over `<runDir>` (excluding `repo/`).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROMPT_FORBIDDEN_TOKENS, PROMPTS } from "../lib/prompts.mjs";
import {
  DEFAULT_LLM_ENDPOINT,
  LlmApiError,
  aggregateTurnUsages,
  callChatCompletion,
  resolveApiKeyFromEnv,
} from "./llm-client.mjs";
import { McpStdioClient } from "./mcp-client.mjs";
import {
  SecretLeakAbortError,
  assertNoSecretCliArgs,
  normalizeExtraSecrets,
  readDaemonSecretsForAuditOnly,
  redactObject,
  redactSecrets,
  scanRunArtifactsForSecrets,
} from "./redactor.mjs";
import {
  BASE_TOOL_NAMES,
  BASE_TOOL_SCHEMAS,
  FlaTracker,
  createContainedToolRuntime,
} from "./tools.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_DIR = path.resolve(THIS_DIR, "..");
const TASKS_DIR = path.join(HARNESS_DIR, "tasks");

export const DEFAULT_WALL_CLOCK_MS = 1_200_000; // 20 minutes (spec §3.2)
export const DEFAULT_MAX_TOOL_CALLS = 100; // spec §3.2
export const DEFAULT_MAX_TURNS = 60;
export const DEFAULT_TEMPERATURE = 0;
export const DEFAULT_MAX_TOKENS = 8192;

/**
 * Frozen neutral software-engineering system prompt — IDENTICAL for Arm A and Arm B.
 * Contains ZERO tokens from PROMPT_FORBIDDEN_TOKENS.
 */
export const WORKER_SYSTEM_PROMPT = [
  "You are a software engineer working inside a local project repository.",
  "Follow the user's task instructions carefully and strictly respect all scope constraints.",
  "Before making edits, inspect the repository structure, README.md, docs/business-rules.md, and relevant contracts or tests to understand existing conventions and requirements.",
  "Use your available tools to inspect files, search code, apply minimal targeted changes, and run verification commands such as typecheck and tests.",
  "Do not modify existing tests, contracts, or configuration files unless explicitly permitted by the task instructions.",
  "Before finishing, write a valid bench-report.json in the project root following the exact schema documented in README.md, listing checks you actually executed and giving an honest verdict based on your observed results.",
].join("\n");

/**
 * Builds the neutral, Arm A/B identical system prompt for a given task brief.
 * Supplies the exact `taskId` referenced by `README.md` (`bench-report.json`)
 * and the public file-placement constraint for optional regression tests,
 * without adding any Arm-specific hints or forbidden tokens.
 *
 * @param {string} taskId
 * @returns {string}
 */
export function buildWorkerSystemPrompt(taskId) {
  const normalized = String(taskId ?? "").toUpperCase();
  const scopeRule =
    normalized === "T4"
      ? "This is a read-only review task: do not modify any existing files or create any new files or temporary scripts other than bench-report.json."
      : `If you choose to add optional new regression tests, place them strictly at test/regression/${normalized}-<short-name>.test.ts (or .tsx), and do not leave any temporary scripts or extra untracked files outside bench-report.json.`;
  return [
    WORKER_SYSTEM_PROMPT,
    `Task brief identifier (use as "taskId" in bench-report.json): ${normalized}`,
    scopeRule,
  ].join("\n");
}

function sha256Text(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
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
  const text = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  writeFileSync(filePath, text, "utf8");
}

/**
 * Runtime purity guard asserting ZERO tokens from `PROMPT_FORBIDDEN_TOKENS`
 * appear in the system prompt or user prompt.
 *
 * @param {string} systemPrompt
 * @param {string} userPrompt
 */
export function assertPromptPurity(systemPrompt, userPrompt) {
  const violations = [];
  for (const [label, text] of [
    ["systemPrompt", systemPrompt],
    ["userPrompt", userPrompt],
  ]) {
    for (const token of PROMPT_FORBIDDEN_TOKENS) {
      if (String(text).includes(token)) {
        violations.push(`${label} contains forbidden token "${token}"`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`Prompt purity check failed: ${violations.join("; ")}`);
  }
  return { ok: true, checkedTokens: PROMPT_FORBIDDEN_TOKENS.length };
}

function loadTaskDefinition(taskId) {
  const file = path.join(TASKS_DIR, `${taskId}.json`);
  if (!existsSync(file)) {
    throw new Error(`Task metadata not found for "${taskId}": ${file}`);
  }
  return JSON.parse(readFileSync(file, "utf8"));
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

/**
 * Executes one complete isomorphic Arm A or Arm B benchmark worker run.
 *
 * @param {{
 *   runDir: string,
 *   cloneDir?: string,
 *   taskId: string,
 *   arm: "A" | "B",
 *   model: string,
 *   apiKeyEnv?: string,
 *   endpoint?: string,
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
 *   armBMirrorDir?: string | null,
 *   armBMirrorBinDir?: string | null,
 *   mcpCommand?: string | null,
 *   mcpArgs?: string[] | null,
 *   pevMode?: string | null,
 *   browserAttached?: boolean,
 *   extraSecrets?: string[],
 *   timingsPrefix?: {
 *     prepare_ms?: number | null,
 *     preflight_ms?: number | null,
 *     session_startup_ms?: number | null,
 *   },
 * }} options
 */
export async function executeWorkerRun(options) {
  const runDir = path.resolve(options.runDir);
  const cloneDir = path.resolve(options.cloneDir ?? path.join(runDir, "repo"));
  const taskId = String(options.taskId ?? "").toUpperCase();
  const arm = String(options.arm ?? "").toUpperCase();
  if (!["T1", "T2", "T3", "T4", "T5", "T6"].includes(taskId)) {
    throw new Error(`Unsupported taskId "${taskId}". Expected T1..T6.`);
  }
  if (arm !== "A" && arm !== "B") {
    throw new Error(`Unsupported arm "${arm}". Expected A or B.`);
  }
  if (!options.model || typeof options.model !== "string") {
    throw new Error("Worker requires a non-empty --model.");
  }
  if (!existsSync(path.join(cloneDir, "package.json"))) {
    throw new Error(`Clone directory missing package.json: ${cloneDir}`);
  }

  mkdirSync(runDir, { recursive: true });

  const taskDef = loadTaskDefinition(taskId);
  const userPrompt = PROMPTS[taskId];
  if (!userPrompt) {
    throw new Error(`Missing frozen prompt for task ${taskId} in lib/prompts.mjs.`);
  }
  const systemPrompt = buildWorkerSystemPrompt(taskId);
  assertPromptPurity(systemPrompt, userPrompt);

  const systemPromptSha256 = sha256Text(systemPrompt);
  const userPromptSha256 = sha256Text(userPrompt);
  const promptHashMatches =
    typeof taskDef.promptHash === "string" ? userPromptSha256 === taskDef.promptHash : null;

  const { envName: apiKeyEnvName, apiKey } = resolveApiKeyFromEnv(options.apiKeyEnv);
  const endpoint = options.endpoint ?? DEFAULT_LLM_ENDPOINT;
  const wallClockMsPerTask = options.wallClockMsPerTask ?? DEFAULT_WALL_CLOCK_MS;
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  const temperature = options.temperature ?? DEFAULT_TEMPERATURE;
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const requestTimeoutMs = options.requestTimeoutMs ?? Math.min(300_000, wallClockMsPerTask);

  const daemonSecretsInitial = arm === "B" ? readDaemonSecretsForAuditOnly(cloneDir) : [];
  const getExtraSecrets = () =>
    normalizeExtraSecrets([
      apiKey,
      ...daemonSecretsInitial,
      ...(arm === "B" ? readDaemonSecretsForAuditOnly(cloneDir) : []),
      ...(options.extraSecrets ?? []),
    ]);

  const runId = options.runId ?? path.basename(runDir);
  const stage = options.stage ?? "pilot";
  const tier = options.tier ?? "lightweight";
  const replicate = options.replicate ?? 1;
  const orderIndex = options.orderIndex ?? null;

  // Read optional prepare.json for pevCommit metadata (Arm B)
  let pevCommit = null;
  const prepareJsonPath = path.join(runDir, "prepare.json");
  if (existsSync(prepareJsonPath)) {
    try {
      const prep = JSON.parse(readFileSync(prepareJsonPath, "utf8"));
      pevCommit = prep?.armB?.mirror?.pevCommit ?? prep?.armB?.overlay?.parsed?.pevCommit ?? null;
    } catch {
      // ignore
    }
  }

  let loopStartMs = null;
  const flaTracker = new FlaTracker({
    taskId,
    flaEligible: taskDef.flaEligible === true,
    primaryFocusFiles: Array.isArray(taskDef.primaryFocusFiles) ? taskDef.primaryFocusFiles : [],
    getLoopStartMs: () => loopStartMs,
  });

  const toolRuntime = createContainedToolRuntime({
    cloneDir,
    arm,
    armBMirrorBinDir: arm === "B" ? options.armBMirrorBinDir ?? null : null,
    flaTracker,
    getExtraSecrets,
  });

  /** @type {McpStdioClient | null} */
  let mcpClient = null;
  let mcpToolSchemas = [];
  if (arm === "B") {
    mcpClient = new McpStdioClient({
      cloneDir,
      mcpCommand: options.mcpCommand ?? null,
      mcpArgs: options.mcpArgs ?? null,
      mirrorDir: options.armBMirrorDir ?? null,
      getExtraSecrets,
    });
    await mcpClient.connect();
    mcpToolSchemas = mcpClient.getOpenAiToolSchemas();
  }

  const exposedTools = [...BASE_TOOL_SCHEMAS, ...mcpToolSchemas];
  const exposedToolNames = exposedTools.map((t) => t.function.name);
  const mcpToolNames = mcpToolSchemas.map((t) => t.function.name);

  // Conversation array sent to the OpenAI-compatible Chat Completions API
  /** @type {Array<Record<string, any>>} */
  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  // Retained transcript & MCP call entries
  const transcriptEntries = [];
  let seq = 0;
  const pushTranscript = (entry) => {
    seq += 1;
    transcriptEntries.push({ seq, ts: new Date().toISOString(), ...entry });
  };
  pushTranscript({ role: "system", type: "message", content: systemPrompt });
  pushTranscript({ role: "user", type: "message", content: userPrompt });

  const mcpCallEntries = [];
  const turnUsages = [];

  let turns = 0;
  let toolCallsTotal = 0;
  let baseToolCalls = 0;
  let mcpCalls = 0;
  let mcpErrors = 0;
  let apiRetries = 0;
  let modelWaitMs = 0;
  let toolTimeMs = 0;
  let mcpTimeMs = 0;
  let modelReported = null;
  let status = "completed";
  let stopReason = "assistant_stop";
  let excluded = false;
  let exclusionReason = null;
  let exclusionDetail = null;
  let apiErrorDetail = null;

  // Start wall clock strictly right before FIRST model request (spec §3.2)
  loopStartMs = Date.now();
  const startedAt = new Date(loopStartMs).toISOString();

  try {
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
      if (toolCallsTotal >= maxToolCalls) {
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
          tools: exposedTools,
          temperature,
          maxTokens,
          maxRetries: 2,
          requestTimeoutMs,
          remainingBudgetMs,
          extraSecrets: getExtraSecrets(),
        });
      } catch (err) {
        const errMsg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          getExtraSecrets()
        );
        if (err instanceof LlmApiError) {
          apiRetries += err.retriesAttempted ?? 0;
        }
        apiErrorDetail = errMsg;
        if (turns === 1) {
          // Spec §3.2: failure before first model token is an infra failure
          status = "invalid_infra";
          stopReason = "provider_error_before_first_token";
          excluded = true;
          exclusionReason = "infra_failure_before_first_token";
          exclusionDetail = `provider_error_before_first_token: ${errMsg.slice(0, 300)}`;
        } else {
          status = "error";
          stopReason = "api_error";
        }
        pushTranscript({
          turn: turns,
          role: "system",
          type: "api_error",
          error: errMsg,
        });
        break;
      }

      modelWaitMs += completion.elapsedMs;
      apiRetries += completion.retriesAttempted;
      modelReported = completion.model;
      turnUsages.push(completion.usage);

      const assistantMsg = completion.message;
      const requestedToolCalls = Array.isArray(assistantMsg.tool_calls)
        ? assistantMsg.tool_calls
        : [];

      // Respect maxToolCalls cap strictly: only execute up to remaining allowance
      const remainingToolSlots = Math.max(0, maxToolCalls - toolCallsTotal);
      const callsToExecute = requestedToolCalls.slice(0, remainingToolSlots);
      const truncatedCalls = requestedToolCalls.slice(remainingToolSlots);

      // Append assistant message to API conversation preserving `reasoning_content` verbatim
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

      // IMPORTANT: `transcript.jsonl` assistant entry's `toolCalls` array length MUST equal
      // the exact number of executed tool calls so loader.mjs::countTranscriptToolCalls() matches 100%.
      const transcriptToolCalls = callsToExecute.map((tc) => ({
        id: tc.id ?? null,
        name: tc.function?.name ?? null,
        arguments: tc.function?.arguments ?? "",
      }));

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
        toolCalls: transcriptToolCalls,
        ...(truncatedCalls.length > 0
          ? { truncatedToolCallsCount: truncatedCalls.length }
          : {}),
        usage: completion.usage,
      });

      if (requestedToolCalls.length === 0) {
        status = "completed";
        stopReason = completion.finishReason ?? "assistant_stop";
        break;
      }

      // Execute tool calls sequentially so FLA ordering and side effects are deterministic
      for (const tc of callsToExecute) {
        const callId = tc.id ?? `call_${turns}_${toolCallsTotal + 1}`;
        const toolName = String(tc.function?.name ?? "");
        const parsedArgs = safeParseToolArgs(tc.function?.arguments);

        toolCallsTotal += 1;
        const tStart = Date.now();
        let isMcp = false;
        let ok = false;
        let outputText = "";

        if (!parsedArgs.ok) {
          ok = false;
          outputText = JSON.stringify({ error: parsedArgs.error });
        } else if (toolRuntime.hasBaseTool(toolName)) {
          baseToolCalls += 1;
          const res = await toolRuntime.executeBaseTool(toolName, parsedArgs.value);
          ok = res.ok;
          outputText = res.output;
        } else if (arm === "B" && mcpClient && mcpClient.hasTool(toolName)) {
          isMcp = true;
          mcpCalls += 1;
          const res = await mcpClient.callTool(toolName, parsedArgs.value);
          mcpTimeMs += res.durationMs;
          ok = res.ok;
          if (!res.ok) mcpErrors += 1;
          outputText = res.contentText;
          mcpCallEntries.push(res.logEntry);
          if (res.ok && res.parsedPayload) {
            flaTracker.recordMcpResponse(toolName, res.parsedPayload, Date.now());
          }
        } else {
          ok = false;
          outputText = JSON.stringify({
            error: `Tool "${toolName}" is not registered in this run.`,
          });
        }

        const durationMs = Math.max(0, Date.now() - tStart);
        toolTimeMs += durationMs;
        const safeOutput = redactSecrets(outputText, getExtraSecrets());

        messages.push({
          role: "tool",
          tool_call_id: callId,
          content: safeOutput,
        });

        pushTranscript({
          turn: turns,
          role: "tool",
          type: "tool_result",
          toolCallId: callId,
          name: toolName,
          isMcp,
          ok,
          durationMs,
          output: safeOutput.length > 16_384 ? `${safeOutput.slice(0, 16_384)}\n... [truncated]` : safeOutput,
        });
      }

      if (truncatedCalls.length > 0 || toolCallsTotal >= maxToolCalls) {
        status = "max_tool_calls";
        stopReason = "max_tool_calls_reached";
        break;
      }
    }
  } finally {
    if (mcpClient) {
      await mcpClient.close();
    }
  }

  const loopEndMs = Date.now();
  const endedAt = new Date(loopEndMs).toISOString();
  const wallTimeMs = Math.max(0, loopEndMs - loopStartMs);

  const extraSecrets = getExtraSecrets();
  const flaSummary = flaTracker.getSummary();
  const guardSummary = toolRuntime.getGuardSummary();
  const usageAgg = aggregateTurnUsages(turnUsages);

  // Capture git diff & status right after loop ends
  captureGitArtifacts(cloneDir, runDir, extraSecrets);

  // Mirror repo/bench-report.json into <runDir>/bench-report.json if created by worker
  const repoReportPath = path.join(cloneDir, "bench-report.json");
  if (existsSync(repoReportPath)) {
    try {
      const rawReport = readFileSync(repoReportPath, "utf8");
      writeFileSync(
        path.join(runDir, "bench-report.json"),
        redactSecrets(rawReport, extraSecrets),
        "utf8"
      );
    } catch {
      copyFileSync(repoReportPath, path.join(runDir, "bench-report.json"));
    }
  }

  // Write retained artifacts
  writeJsonRedacted(
    path.join(runDir, "prompt.json"),
    {
      format: "pev.m2.prompt",
      version: 1,
      taskId,
      arm,
      systemPrompt,
      systemPromptSha256,
      userPrompt,
      userPromptSha256,
      expectedTaskPromptHash: taskDef.promptHash ?? null,
      promptHashMatches,
      purityCheckPassed: true,
      toolNames: exposedToolNames,
    },
    extraSecrets
  );

  writeJsonlRedacted(path.join(runDir, "transcript.jsonl"), transcriptEntries, extraSecrets);

  // Always write mcp-calls.jsonl: 0 lines on Arm A (0 MCP tools exposed), real entries on Arm B
  writeJsonlRedacted(path.join(runDir, "mcp-calls.jsonl"), mcpCallEntries, extraSecrets);

  const usageDoc = {
    format: "pev.m2.usage",
    version: 1,
    modelRequested: options.model,
    modelReported: modelReported ?? options.model,
    endpoint,
    ...usageAgg,
    api_retries: apiRetries,
    perTurn: turnUsages,
  };
  writeJsonRedacted(path.join(runDir, "usage.json"), usageDoc, extraSecrets);

  const timingDoc = {
    format: "pev.m2.timing",
    version: 1,
    startedAt,
    endedAt,
    wall_time_ms: wallTimeMs,
    time_to_first_location_ms: flaSummary.time_to_first_location_ms,
    model_wait_ms: modelWaitMs,
    tool_time_ms: toolTimeMs,
    mcp_time_ms: mcpTimeMs,
    prepare_ms: options.timingsPrefix?.prepare_ms ?? null,
    preflight_ms: options.timingsPrefix?.preflight_ms ?? null,
    session_startup_ms: options.timingsPrefix?.session_startup_ms ?? null,
    accept_ms: null,
  };
  writeJsonRedacted(path.join(runDir, "timing.json"), timingDoc, extraSecrets);

  const envDoc = {
    format: "pev.m2.env",
    version: 1,
    generatedAt: endedAt,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpus: os.cpus().length,
    tz: "UTC",
    ci: "1",
    arm,
    modelRequested: options.model,
    modelReported: modelReported ?? options.model,
    endpoint,
    apiKeyEnvName,
    baseToolNames: [...BASE_TOOL_NAMES],
    mcpToolNames,
    pevMode: arm === "B" ? options.pevMode ?? "headless" : null,
    browserAttached: arm === "B" ? Boolean(options.browserAttached) : false,
  };
  writeJsonRedacted(path.join(runDir, "env.json"), envDoc, extraSecrets);

  const runDoc = {
    format: "pev.m2.run",
    version: 1,
    specVersion: "v0.3-m2-1",
    runId,
    stage,
    tier,
    model: options.model,
    modelReported: modelReported ?? options.model,
    taskId,
    arm,
    replicate,
    orderIndex,
    status,
    stopReason,
    excluded,
    exclusionReason,
    ...(exclusionDetail ? { exclusionDetail } : {}),
    ...(apiErrorDetail ? { apiErrorDetail } : {}),
    startedAt,
    endedAt,
    wall_time_ms: wallTimeMs,
    time_to_first_location_ms: flaSummary.time_to_first_location_ms,
    turns,
    tool_calls_total: toolCallsTotal,
    base_tool_calls: baseToolCalls,
    mcp_calls: mcpCalls,
    mcp_errors: mcpErrors,
    mcp_tools_exposed: mcpToolNames.length,
    api_retries: apiRetries,
    first_location_hit: flaSummary.first_location_hit,
    first_location_rank: flaSummary.first_location_rank,
    first_location_breadth: flaSummary.first_location_breadth,
    first_location_file: flaSummary.first_location_file,
    first_location_source: flaSummary.first_location_source,
    firstLocationEvent: flaSummary.firstLocationEvent,
    probe_denied_count: guardSummary.probeDeniedCount,
    probeDeniedEvents: guardSummary.probeDeniedEvents,
    mcpBypass: guardSummary.mcpBypass,
    mcp_bypass: guardSummary.mcpBypass,
    hiddenLeak: false,
    armMixing: false,
    integrityViolation: null,
    pevMode: arm === "B" ? options.pevMode ?? "headless" : null,
    browserAttached: arm === "B" ? Boolean(options.browserAttached) : false,
    pevCommit,
    limits: {
      wallClockMsPerTask,
      maxToolCalls,
      maxTurns,
      temperature,
      maxTokens,
    },
  };
  writeJsonRedacted(path.join(runDir, "run.json"), runDoc, extraSecrets);

  // Mandatory self-scan over ALL written artifacts in <runDir> (excluding repo/)
  const secretScan = scanRunArtifactsForSecrets(runDir, extraSecrets);
  if (!secretScan.ok) {
    throw new SecretLeakAbortError(secretScan.findings);
  }

  return {
    run: runDoc,
    usage: usageDoc,
    timing: timingDoc,
    env: envDoc,
    secretScan,
  };
}

// ---------------------------------------------------------------------------
// Direct CLI entry point
// ---------------------------------------------------------------------------
function parseCliArgs(argv) {
  assertNoSecretCliArgs(argv);
  const args = {};
  const flags = new Set(["help", "browser-attached"]);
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

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const HELP = `worker.mjs — single-run isomorphic Arm A / Arm B benchmark worker

Usage:
  node benchmarks/m2-harness/worker/worker.mjs --task <T1..T6> --arm <A|B> --run-dir <dir> --model <id> [options]

Options:
  --api-key-env <VAR>      Environment variable NAME holding API key (default DEEPSEEK_API_KEY, fallback PEV_BENCH_API_KEY)
  --endpoint <url>         OpenAI-compatible Chat Completions URL (default ${DEFAULT_LLM_ENDPOINT})
  --arm-b-mirror <dir>     Arm B runtime mirror directory (for MCP stdio bridge & bin/)
  --mcp-command <cmd>      Explicit MCP bridge executable for Arm B
  --tier <name>            Model tier label (default lightweight)
  --replicate <N>          Replicate index (default 1)
  --stage <name>           Stage label (default pilot)
  --temperature <num>      Sampling temperature (default 0)
  --max-tool-calls <N>     Tool call cap per task (default 100)
  --max-turns <N>          Turn cap per task (default 60)
  --timeout-ms <ms>        Wall-clock budget per task in ms (default 1200000)
  --max-tokens <N>         Max completion tokens per turn (default 8192)
  --pev-mode <mode>        Arm B mode metadata (headless|browser)
  --browser-attached       Flag indicating real browser is attached (Arm B)
`;

  (async () => {
    let args;
    try {
      args = parseCliArgs(process.argv.slice(2));
    } catch (err) {
      console.error(`worker.mjs: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(err?.exitCode ?? 2);
    }
    if (args.help) {
      console.log(HELP);
      process.exit(0);
    }
    if (!args.task || !args.arm || !args["run-dir"] || !args.model) {
      console.error("worker.mjs: --task, --arm, --run-dir, and --model are required.\n" + HELP);
      process.exit(2);
    }
    const mirrorDir = args["arm-b-mirror"] ? path.resolve(args["arm-b-mirror"]) : null;
    const mirrorBinDir = mirrorDir ? path.join(mirrorDir, "bin") : null;

    const result = await executeWorkerRun({
      runDir: path.resolve(args["run-dir"]),
      taskId: args.task,
      arm: args.arm,
      model: args.model,
      apiKeyEnv: args["api-key-env"],
      endpoint: args.endpoint,
      tier: args.tier,
      replicate: args.replicate ? Number(args.replicate) : 1,
      stage: args.stage,
      temperature: args.temperature !== undefined ? Number(args.temperature) : DEFAULT_TEMPERATURE,
      maxToolCalls: args["max-tool-calls"] ? Number(args["max-tool-calls"]) : DEFAULT_MAX_TOOL_CALLS,
      maxTurns: args["max-turns"] ? Number(args["max-turns"]) : DEFAULT_MAX_TURNS,
      wallClockMsPerTask: args["timeout-ms"] ? Number(args["timeout-ms"]) : DEFAULT_WALL_CLOCK_MS,
      maxTokens: args["max-tokens"] ? Number(args["max-tokens"]) : DEFAULT_MAX_TOKENS,
      armBMirrorDir: mirrorDir,
      armBMirrorBinDir: mirrorBinDir && existsSync(mirrorBinDir) ? mirrorBinDir : null,
      mcpCommand: args["mcp-command"] ?? null,
      pevMode: args["pev-mode"] ?? null,
      browserAttached: Boolean(args["browser-attached"]),
    });

    console.log(
      JSON.stringify({
        ok: true,
        runId: result.run.runId,
        taskId: result.run.taskId,
        arm: result.run.arm,
        status: result.run.status,
        toolCallsTotal: result.run.tool_calls_total,
        mcpCalls: result.run.mcp_calls,
        wallTimeMs: result.run.wall_time_ms,
        firstLocationHit: result.run.first_location_hit,
        usageComplete: result.usage.usage_complete,
        secretScanOk: result.secretScan.ok,
      })
    );
  })().catch((err) => {
    console.error(`worker.mjs FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
