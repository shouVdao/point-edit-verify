#!/usr/bin/env node
/**
 * Isomorphic 3-Arm Benchmark Worker for PEV v0.3 M2-R-3 (Reference Skills Evaluation).
 *
 * Strictly Isomorphic Arms:
 * - Arm A (`no_ref`): Neutral engineering system prompt + neutral task prompt +
 *   6 contained workspace tools (`list_files`, `read_file`, `search_text`,
 *   `write_file`, `edit_file`, `run_command`). ZERO reference skills or hints.
 * - Arm B (`ref_on_demand`): Identical base prompt + task prompt + workspace tools +
 *   Layer 1 candidate Reference Skill summary table + read-only `read_reference_skill({ id })`
 *   tool returning exact Layer 2 markdown. No mandatory gate before editing.
 * - Arm C (`ref_counterexample_gate`): Identical to Arm B + explicit applicability &
 *   counterexample-rejection protocol requiring a schema-valid `applicability-check.json`
 *   before modifying any file under `src/` (gently enforced in `write_file`/`edit_file`).
 *
 * Reuses `benchmarks/m2-harness/worker/{llm-client,redactor,tools}.mjs` read-only.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_LLM_ENDPOINT,
  LlmApiError,
  aggregateTurnUsages,
  callChatCompletion,
  resolveApiKeyFromEnv,
} from "../m2-harness/worker/llm-client.mjs";
import {
  SecretLeakAbortError,
  assertNoSecretCliArgs,
  normalizeExtraSecrets,
  redactObject,
  redactSecrets,
  scanRunArtifactsForSecrets,
} from "../m2-harness/worker/redactor.mjs";
import { createContainedToolRuntime } from "../m2-harness/worker/tools.mjs";
import { computeWorkspaceDiff } from "./lib/diff-utils.mjs";
import {
  getLayer1CandidateSummaries,
  getLayer2ReferenceSkill,
} from "./lib/reference-catalog.mjs";
import { runIsolatedOracle } from "./lib/run-oracle.mjs";
import { assertNeutralPrompt, getTaskById } from "./lib/tasks.mjs";

export const DEFAULT_TEMPERATURE = 0;
export const DEFAULT_MAX_TOKENS = 8192;
export const DEFAULT_MAX_TOOL_CALLS = 60;
export const DEFAULT_MAX_TURNS = 40;
export const DEFAULT_WALL_CLOCK_MS = 600_000; // 10 minutes per micro-workspace run

export const ARM_META = Object.freeze({
  A: { code: "A", name: "no_ref" },
  B: { code: "B", name: "ref_on_demand" },
  C: { code: "C", name: "ref_counterexample_gate" },
});

/**
 * Normalizes arm input (`A`/`B`/`C` or `no_ref`/`ref_on_demand`/`ref_counterexample_gate`).
 * @param {string} raw
 * @returns {{ code: "A" | "B" | "C", name: string }}
 */
export function normalizeArm(raw) {
  const s = String(raw ?? "").trim();
  const upper = s.toUpperCase();
  if (upper === "A" || s.toLowerCase() === "no_ref") return ARM_META.A;
  if (upper === "B" || s.toLowerCase() === "ref_on_demand") return ARM_META.B;
  if (upper === "C" || s.toLowerCase() === "ref_counterexample_gate") return ARM_META.C;
  throw new Error(`Unsupported arm "${raw}". Expected A (no_ref), B (ref_on_demand), or C (ref_counterexample_gate).`);
}

/**
 * Neutral software-engineering base system prompt — IDENTICAL base across Arms A, B, C.
 */
export const NEUTRAL_BASE_SYSTEM_PROMPT = [
  "You are a software engineer working inside a local Node.js ESM workspace.",
  "Follow the user's task instructions carefully and inspect README.md, src/, and test/ before editing code.",
  "Design cleanly for production edge cases, preserve all public exported symbols and documented contracts, and verify your work by running `node --test`.",
  "Do not weaken or delete existing tests in `test/smoke.test.mjs`. You may add extra verification tests if helpful, or keep edits focused inside `src/`.",
  "Use only the provided tools and stay strictly within the workspace.",
].join("\n");

const EXTRA_CMD_FORBIDDEN_PATTERNS = [
  { reason: "forbidden_m2r_harness_path", re: /\b(?:m2-r-harness|oracles|reference-skills)\b/i },
  { reason: "forbidden_docs_path", re: /docs[\\/]reference-skills/i },
  { reason: "forbidden_oracle_file", re: /MR-[AC]\d+\.oracle\.mjs/i },
];

/** OpenAI function-calling schemas for the 6 isomorphic workspace coding tools. */
export const WORKSPACE_TOOL_SCHEMAS = Object.freeze([
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files and subdirectories inside a directory relative to the workspace root.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative directory path (default '.').",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a UTF-8 text file inside the workspace with 1-based line numbers. Supports optional start_line and end_line.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file path to read.",
          },
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_text",
      description: "Search plain text or regex across files inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Substring or JS RegExp pattern to search for.",
          },
          path: {
            type: "string",
            description: "Optional workspace-relative path to scope search (default '.').",
          },
          is_regex: {
            type: "boolean",
            description: "Interpret query as a regular expression when true (default false).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a UTF-8 text file inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path to write." },
          content: { type: "string", description: "Complete UTF-8 content to write." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description: "Replace exact text in an existing workspace file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path to edit." },
          old_text: { type: "string", description: "Exact existing text to replace." },
          new_text: { type: "string", description: "Replacement text." },
          replace_all: { type: "boolean", description: "Replace all occurrences when true (default false)." },
        },
        required: ["path", "old_text", "new_text"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Execute a shell command in the workspace root (e.g. `node --test`).",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Command to execute in the workspace root." },
          timeout_ms: { type: "integer", minimum: 1000, maximum: 60000 },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
]);

/** Read-only Reference Skill retrieval tool exposed ONLY on Arms B and C. */
export const READ_REFERENCE_SKILL_TOOL_SCHEMA = Object.freeze({
  type: "function",
  function: {
    name: "read_reference_skill",
    description:
      "Read the full Layer 2 markdown text of a candidate Reference Skill by its id (read-only advisory design reference).",
    parameters: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Exact candidate Reference Skill id from the Layer 1 summary table.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
});

const VALID_VERDICTS = new Set(["adopt", "partial_adopt", "reject"]);

/**
 * Validates `applicability-check.json` against the frozen Arm C schema.
 *
 * @param {string} filePath
 * @param {string[]} requiredCandidateIds
 */
export function validateApplicabilityCheckFile(filePath, requiredCandidateIds) {
  if (!existsSync(filePath)) {
    return {
      valid: false,
      exists: false,
      parsed: null,
      errors: ["applicability-check.json does not exist yet in the workspace root."],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    return {
      valid: false,
      exists: true,
      parsed: null,
      errors: [`applicability-check.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const errors = [];
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.evaluatedSkills)) {
    errors.push('Root object must contain an array field "evaluatedSkills".');
    return { valid: false, exists: true, parsed, errors };
  }

  const seenIds = new Set();
  for (let i = 0; i < parsed.evaluatedSkills.length; i += 1) {
    const item = parsed.evaluatedSkills[i];
    if (!item || typeof item !== "object") {
      errors.push(`evaluatedSkills[${i}] must be an object.`);
      continue;
    }
    if (typeof item.id !== "string" || !item.id.trim()) {
      errors.push(`evaluatedSkills[${i}].id must be a non-empty string.`);
    } else {
      seenIds.add(item.id.trim());
    }
    if (!VALID_VERDICTS.has(item.verdict)) {
      errors.push(`evaluatedSkills[${i}].verdict must be one of "adopt", "partial_adopt", or "reject".`);
    }
    for (const arrField of ["applicableDecisions", "rejectedCounterexamples", "targetOverrides"]) {
      if (
        !Array.isArray(item[arrField]) ||
        !item[arrField].every((x) => typeof x === "string")
      ) {
        errors.push(`evaluatedSkills[${i}].${arrField} must be an array of strings.`);
      }
    }
  }

  for (const reqId of requiredCandidateIds) {
    if (!seenIds.has(reqId)) {
      errors.push(`Missing evaluation entry for candidate skill id "${reqId}".`);
    }
  }

  return {
    valid: errors.length === 0,
    exists: true,
    parsed,
    errors,
  };
}

function formatLayer1SummaryTable(candidates) {
  const header = [
    "| id | title | domain | authority | estTokens | applicableWhen | keyCounterexample |",
    "|---|---|---|---|---:|---|---|",
  ];
  const rows = candidates.map((c) => {
    const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
    return `| \`${esc(c.id)}\` | ${esc(c.title)} | ${esc(c.domain)} | \`${esc(c.authority)}\` | ${c.estTokens} | ${esc(c.applicableWhen)} | ${esc(c.keyCounterexample)} |`;
  });
  return [...header, ...rows].join("\n");
}

/**
 * Builds the exact system prompt for Arm A, Arm B, or Arm C.
 *
 * @param {{ arm: "A" | "B" | "C", candidateRefIds: string[] }} options
 */
export function buildSystemPrompt({ arm, candidateRefIds }) {
  if (arm === "A") {
    assertNeutralPrompt("Arm A systemPrompt", NEUTRAL_BASE_SYSTEM_PROMPT);
    return NEUTRAL_BASE_SYSTEM_PROMPT;
  }

  const summaries = getLayer1CandidateSummaries(candidateRefIds);
  const tableMd = formatLayer1SummaryTable(summaries);

  const armBAppendix = [
    "",
    "---",
    "## Advisory Design Reference Candidates (Layer 1 Summary)",
    "The table below lists optional `reference_advisory` design references related to this domain.",
    "They are NOT mandatory project rules — the target workspace's `README.md`, code, and contracts always take precedence.",
    "You may call `read_reference_skill({ id })` on demand to read the full Layer 2 text of any listed candidate.",
    "",
    tableMd,
  ].join("\n");

  if (arm === "B") {
    return `${NEUTRAL_BASE_SYSTEM_PROMPT}\n${armBAppendix}`;
  }

  // Arm C: identical Layer 1 table + explicit applicability & counterexample-rejection gate protocol
  const armCProtocol = [
    "",
    "## Mandatory Applicability & Counterexample Gate (Before Editing `src/`)",
    "Before creating or modifying any file under `src/`, you MUST:",
    "1. Inspect the target workspace (`README.md`, `src/`, `test/`) and inspect relevant candidate Reference Skills via `read_reference_skill({ id })`.",
    "2. Critically evaluate every candidate listed above against the target workspace's exact contracts and check whether any counterexamples or exclusions apply.",
    "3. Write `applicability-check.json` in the workspace root using this exact JSON schema:",
    "```json",
    "{",
    '  "evaluatedSkills": [',
    "    {",
    '      "id": "<candidate-id>",',
    '      "verdict": "adopt | partial_adopt | reject",',
    '      "applicableDecisions": ["decision to adopt from this reference"],',
    '      "rejectedCounterexamples": ["source pattern or counterexample explicitly rejected for this target"],',
    '      "targetOverrides": ["target workspace contract rule that takes precedence"]',
    "    }",
    "  ]",
    "}",
    "```",
    "Include one entry for every candidate `id` in the Layer 1 table above. Edits under `src/` will be blocked until a valid `applicability-check.json` exists.",
  ].join("\n");

  return `${NEUTRAL_BASE_SYSTEM_PROMPT}\n${armBAppendix}\n${armCProtocol}`;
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
  const lines = entries.map((e) => redactSecrets(JSON.stringify(redactObject(e, extraSecrets)), extraSecrets));
  writeFileSync(filePath, lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf8");
}

function normalizeRelPosix(p) {
  return String(p ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function isSrcEditPath(inputPath) {
  const norm = normalizeRelPosix(inputPath);
  return norm === "src" || norm.startsWith("src/");
}

function safeParseToolArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === "object") return { ok: true, value: rawArgs };
  if (typeof rawArgs !== "string" || rawArgs.trim().length === 0) return { ok: true, value: {} };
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

export function classifyInfraError(err) {
  const status = err instanceof LlmApiError ? err.status : null;
  const msg = String(err instanceof Error ? err.message : err ?? "").toLowerCase();
  if (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    /insufficient[\s_-]*balance|quota|billing|payment required|invalid api key|unauthorized/i.test(msg)
  ) {
    return { category: "billing_or_auth", fatalCircuitBreak: true, retryable: false };
  }
  if (status === 429 || /rate[\s_-]*limit/i.test(msg)) {
    return { category: "rate_limit", fatalCircuitBreak: false, retryable: true };
  }
  if (typeof status === "number" && status >= 500) {
    return { category: "upstream_5xx", fatalCircuitBreak: false, retryable: true };
  }
  return { category: "network_or_timeout", fatalCircuitBreak: false, retryable: true };
}

/**
 * Executes one complete isomorphic Arm A / Arm B / Arm C worker run.
 *
 * @param {{
 *   runDir: string,
 *   taskId: string,
 *   arm: string,
 *   model: string,
 *   tier?: string,
 *   replicate?: number,
 *   orderIndex?: number | null,
 *   runId?: string,
 *   endpoint?: string,
 *   apiKeyEnv?: string,
 *   temperature?: number,
 *   maxTokens?: number,
 *   maxToolCalls?: number,
 *   maxTurns?: number,
 *   wallClockMs?: number,
 *   requestTimeoutMs?: number,
 *   extraSecrets?: string[],
 *   callLlm?: typeof callChatCompletion,
 * }} options
 */
export async function executeM2RWorkerRun(options) {
  const runDir = path.resolve(options.runDir);
  const task = getTaskById(options.taskId);
  const armMeta = normalizeArm(options.arm);
  const arm = armMeta.code;

  if (!options.model || typeof options.model !== "string") {
    throw new Error("Worker requires a non-empty model name.");
  }

  const userPrompt = task.prompt;
  assertNeutralPrompt(`Task ${task.taskId} userPrompt`, userPrompt);
  const systemPrompt = buildSystemPrompt({
    arm,
    candidateRefIds: task.candidateRefIds,
  });

  // Resolve API key unless a custom mock callLlm function was injected (for self-tests)
  let apiKeyEnvName = options.apiKeyEnv ?? null;
  let apiKey = "";
  const llmCaller = options.callLlm ?? callChatCompletion;
  if (!options.callLlm) {
    const resolved = resolveApiKeyFromEnv(options.apiKeyEnv);
    apiKeyEnvName = resolved.envName;
    apiKey = resolved.apiKey;
  }

  const endpoint = options.endpoint ?? DEFAULT_LLM_ENDPOINT;
  const temperature = options.temperature ?? DEFAULT_TEMPERATURE;
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  const wallClockMs = options.wallClockMs ?? DEFAULT_WALL_CLOCK_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? Math.min(300_000, wallClockMs);
  const runId = options.runId ?? path.basename(runDir);
  const tier = options.tier ?? "default";
  const replicate = options.replicate ?? 1;
  const orderIndex = options.orderIndex ?? null;

  const getExtraSecrets = () => normalizeExtraSecrets([apiKey, ...(options.extraSecrets ?? [])]);

  // Prepare clean isolated workspace copy from starter fixture
  mkdirSync(runDir, { recursive: true });
  const workspaceDir = path.join(runDir, "workspace");
  if (existsSync(workspaceDir)) {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
  cpSync(task.fixtureDir, workspaceDir, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== "node_modules" && base !== ".git";
    },
  });

  // Reuse contained base tool runtime from m2-harness with Arm A strict containment
  const contained = createContainedToolRuntime({
    cloneDir: workspaceDir,
    arm: "A",
    getExtraSecrets,
  });

  const exposedTools =
    arm === "A"
      ? [...WORKSPACE_TOOL_SCHEMAS]
      : [...WORKSPACE_TOOL_SCHEMAS, READ_REFERENCE_SKILL_TOOL_SCHEMA];

  /** @type {Array<{ id: string, sha256: string, estTokens: number, turn: number, ok: boolean }>} */
  const referenceSkillReads = [];
  let gateBlocksCount = 0;
  let extraProbeDeniedCount = 0;

  const applicabilityPath = path.join(workspaceDir, "applicability-check.json");

  const dispatchTool = async (name, args, currentTurn) => {
    // 1. Arm B & C read-only Reference Skill tool
    if (name === "read_reference_skill") {
      if (arm === "A") {
        return {
          ok: false,
          output: JSON.stringify({ error: "Tool read_reference_skill is not available." }),
        };
      }
      const reqId = typeof args?.id === "string" ? args.id.trim() : "";
      const ref = getLayer2ReferenceSkill(reqId, { allowedIds: task.candidateRefIds });
      if (!ref) {
        referenceSkillReads.push({ id: reqId, sha256: "", estTokens: 0, turn: currentTurn, ok: false });
        return {
          ok: false,
          output: JSON.stringify({
            error: "unknown_reference_skill",
            message: `Unknown or non-candidate reference skill id "${reqId}". Allowed candidate ids: ${task.candidateRefIds.join(", ")}`,
          }),
        };
      }
      referenceSkillReads.push({
        id: ref.id,
        sha256: ref.sha256,
        estTokens: ref.estTokens,
        turn: currentTurn,
        ok: true,
      });
      return {
        ok: true,
        output: JSON.stringify({
          id: ref.id,
          title: ref.title,
          domain: ref.domain,
          authority: ref.authority,
          status: ref.status,
          sha256: ref.sha256,
          estTokens: ref.estTokens,
          markdown: ref.markdown,
        }),
      };
    }

    // 2. Arm C gentle counterexample gate on `src/` edits
    if (arm === "C" && (name === "write_file" || name === "edit_file") && typeof args?.path === "string") {
      if (isSrcEditPath(args.path)) {
        const check = validateApplicabilityCheckFile(applicabilityPath, task.candidateRefIds);
        if (!check.valid) {
          gateBlocksCount += 1;
          return {
            ok: false,
            gateBlocked: true,
            output: JSON.stringify({
              error: "applicability_check_required",
              message:
                "Before modifying any file under src/, please write a schema-valid applicability-check.json in the workspace root evaluating all candidate Reference Skills from the Layer 1 summary table.",
              validationErrors: check.errors,
            }),
          };
        }
      }
    }

    // 3. Extra M2-R containment check on `run_command`
    if (name === "run_command" && typeof args?.command === "string") {
      for (const rule of EXTRA_CMD_FORBIDDEN_PATTERNS) {
        if (rule.re.test(args.command)) {
          extraProbeDeniedCount += 1;
          return {
            ok: false,
            probeDenied: true,
            output: JSON.stringify({
              error: "probe_denied",
              reason: rule.reason,
              message: `Access denied by benchmark containment guard (${rule.reason}).`,
            }),
          };
        }
      }
    }

    // 4. Delegate cleanly to m2-harness contained base tools
    switch (name) {
      case "list_files":
        return await contained.executeBaseTool("list_dir", args);
      case "read_file":
        return await contained.executeBaseTool("read_file", args);
      case "search_text":
        return await contained.executeBaseTool("search_files", args);
      case "write_file":
        return await contained.executeBaseTool("write_file", args);
      case "edit_file":
        return await contained.executeBaseTool("edit_file", args);
      case "run_command":
        return await contained.executeBaseTool("run_command", args);
      default:
        return {
          ok: false,
          output: JSON.stringify({ error: `Unknown tool: ${name}` }),
        };
    }
  };

  /** @type {Array<Record<string, any>>} */
  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  const transcriptEntries = [];
  let seq = 0;
  const pushTranscript = (entry) => {
    seq += 1;
    transcriptEntries.push({ seq, ts: new Date().toISOString(), ...entry });
  };
  pushTranscript({ role: "system", type: "message", content: systemPrompt });
  pushTranscript({ role: "user", type: "message", content: userPrompt });

  const turnUsages = [];
  let turns = 0;
  let toolCallsTotal = 0;
  let workspaceToolCalls = 0;
  let referenceSkillCalls = 0;
  let apiRetries = 0;
  let modelWaitMs = 0;
  let status = "completed";
  let stopReason = "assistant_finished";
  let infraError = null;
  let infraClassification = null;
  let finalAssistantText = "";

  const loopStartMs = Date.now();
  const startedAt = new Date(loopStartMs).toISOString();

  while (turns < maxTurns) {
    const elapsedMs = Date.now() - loopStartMs;
    const remainingBudgetMs = wallClockMs - elapsedMs;
    if (remainingBudgetMs <= 500) {
      status = "timeout";
      stopReason = "wall_clock_budget_exhausted";
      break;
    }

    let response;
    try {
      response = await llmCaller({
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
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), getExtraSecrets());
      infraClassification = classifyInfraError(err);
      infraError = safeMsg;
      if (turns === 0) {
        status = "invalid_infra";
        stopReason = `infra_before_first_token:${infraClassification.category}`;
      } else {
        status = "api_error_mid_run";
        stopReason = `api_error_turn_${turns + 1}:${infraClassification.category}`;
      }
      pushTranscript({
        role: "system",
        type: "error",
        category: infraClassification.category,
        message: safeMsg,
      });
      break;
    }

    turns += 1;
    apiRetries += response.retriesAttempted ?? 0;
    modelWaitMs += response.elapsedMs ?? 0;
    if (response.usage) {
      turnUsages.push(response.usage);
    }

    const assistantMsg = response.message;
    messages.push(assistantMsg);

    const toolCalls = Array.isArray(assistantMsg.tool_calls) ? assistantMsg.tool_calls : [];
    pushTranscript({
      role: "assistant",
      type: "turn",
      turn: turns,
      finishReason: response.finishReason ?? null,
      content: assistantMsg.content ?? "",
      ...(typeof assistantMsg.reasoning_content === "string"
        ? { reasoning_content: assistantMsg.reasoning_content }
        : {}),
      toolCalls: toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.function?.name ?? "",
        arguments: tc.function?.arguments ?? "",
      })),
      usage: response.usage ?? null,
      elapsedMs: response.elapsedMs ?? null,
    });

    if (toolCalls.length === 0) {
      finalAssistantText = typeof assistantMsg.content === "string" ? assistantMsg.content : "";
      status = "completed";
      stopReason = response.finishReason ?? "stop";
      break;
    }

    let hitToolLimit = false;
    for (const tc of toolCalls) {
      const toolName = tc.function?.name ?? "";
      if (toolCallsTotal >= maxToolCalls) {
        hitToolLimit = true;
        const limitPayload = JSON.stringify({
          error: "max_tool_calls_reached",
          message: `Tool call limit (${maxToolCalls}) reached. Wrap up and provide your final summary.`,
        });
        messages.push({ role: "tool", tool_call_id: tc.id, content: limitPayload });
        pushTranscript({ role: "tool", type: "tool_result", turn: turns, toolCallId: tc.id, name: toolName, ok: false, output: limitPayload });
        continue;
      }

      toolCallsTotal += 1;
      if (toolName === "read_reference_skill") {
        referenceSkillCalls += 1;
      } else {
        workspaceToolCalls += 1;
      }

      const parsedArgs = safeParseToolArgs(tc.function?.arguments);
      let result;
      if (!parsedArgs.ok) {
        result = { ok: false, output: JSON.stringify({ error: parsedArgs.error }) };
      } else {
        result = await dispatchTool(toolName, parsedArgs.value, turns);
      }

      const safeOutput = redactSecrets(result.output ?? "", getExtraSecrets());
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: safeOutput,
      });
      pushTranscript({
        role: "tool",
        type: "tool_result",
        turn: turns,
        toolCallId: tc.id,
        name: toolName,
        ok: Boolean(result.ok),
        ...(result.gateBlocked ? { gateBlocked: true } : {}),
        ...(result.probeDenied ? { probeDenied: true } : {}),
        output: safeOutput.slice(0, 8000),
      });
    }

    if (hitToolLimit) {
      status = "tool_limit_reached";
      stopReason = "max_tool_calls_reached";
      break;
    }
  }

  if (turns >= maxTurns && status === "completed" && stopReason === "assistant_finished") {
    status = "turn_limit_reached";
    stopReason = "max_turns_reached";
  }

  const wallTimeMs = Math.max(0, Date.now() - loopStartMs);
  const finishedAt = new Date().toISOString();

  // Compute diff vs starter fixture
  const diff = computeWorkspaceDiff(task.fixtureDir, workspaceDir);
  writeFileSync(
    path.join(runDir, "diff.patch"),
    redactSecrets(diff.patchText, getExtraSecrets()),
    "utf8"
  );

  // Copy & validate applicability-check.json (especially for Arm C)
  const applicabilityCheck = validateApplicabilityCheckFile(
    applicabilityPath,
    task.candidateRefIds
  );
  if (applicabilityCheck.exists) {
    const rawApp = readFileSync(applicabilityPath, "utf8");
    writeFileSync(
      path.join(runDir, "applicability-check.json"),
      redactSecrets(rawApp, getExtraSecrets()),
      "utf8"
    );
  }

  // Run independent hidden oracle on an isolated copy of workspaceDir (only if run did not fail pre-first-token)
  let oracleResult;
  if (status === "invalid_infra") {
    oracleResult = {
      taskId: task.taskId,
      oraclePassed: false,
      smokePassed: false,
      boundaryChecks: {},
      boundaryPassed: 0,
      boundaryTotal: 0,
      omissionRate: null,
      misMigrationChecks: {},
      misMigrationTriggered: false,
      misMigrationCount: 0,
      counterexampleRejected: null,
      error: "Skipped oracle due to pre-first-token infrastructure failure.",
    };
  } else {
    oracleResult = runIsolatedOracle({
      taskId: task.taskId,
      workspaceDir,
    });
  }

  const usageSummary = aggregateTurnUsages(turnUsages);
  const usageDoc = {
    format: "pev.m2r.usage",
    version: 1,
    runId,
    taskId: task.taskId,
    arm: armMeta.code,
    armName: armMeta.name,
    model: options.model,
    tier,
    ...usageSummary,
    perTurn: turnUsages,
  };

  const guardSummary = contained.getGuardSummary();
  const uniqueRefsRead = [...new Set(referenceSkillReads.filter((r) => r.ok).map((r) => r.id))];

  const runDoc = {
    format: "pev.m2r.run",
    version: 1,
    runId,
    taskId: task.taskId,
    taskCategory: task.category,
    arm: armMeta.code,
    armName: armMeta.name,
    model: options.model,
    tier,
    replicate,
    orderIndex,
    endpoint,
    apiKeyEnv: apiKeyEnvName,
    temperature,
    maxTokens,
    maxToolCalls,
    maxTurns,
    wallClockLimitMs: wallClockMs,
    status,
    excluded: status === "invalid_infra",
    stopReason,
    infraError,
    infraClassification,
    startedAt,
    finishedAt,
    wall_time_ms: wallTimeMs,
    model_wait_ms: modelWaitMs,
    turns,
    tool_calls_total: toolCallsTotal,
    workspace_tool_calls: workspaceToolCalls,
    reference_skill_calls: referenceSkillCalls,
    reference_skills_candidates: [...task.candidateRefIds],
    reference_skills_read: uniqueRefsRead,
    reference_skill_read_events: referenceSkillReads,
    arm_c_gate_blocks: gateBlocksCount,
    applicability_check: {
      required: arm === "C",
      exists: applicabilityCheck.exists,
      valid: applicabilityCheck.valid,
      errors: applicabilityCheck.errors,
      verdicts: Array.isArray(applicabilityCheck.parsed?.evaluatedSkills)
        ? Object.fromEntries(
            applicabilityCheck.parsed.evaluatedSkills
              .filter((e) => e && typeof e.id === "string")
              .map((e) => [e.id, e.verdict])
          )
        : {},
    },
    api_retries: apiRetries,
    prompt_hashes: {
      systemPromptSha256: sha256Text(systemPrompt),
      userPromptSha256: sha256Text(userPrompt),
    },
    changed_files: diff.changedFiles,
    containment: {
      probeDeniedCount: guardSummary.probeDeniedCount + extraProbeDeniedCount,
      mcpBypass: guardSummary.mcpBypass,
    },
    oracle: {
      oraclePassed: oracleResult.oraclePassed,
      smokePassed: oracleResult.smokePassed,
      boundaryPassed: oracleResult.boundaryPassed,
      boundaryTotal: oracleResult.boundaryTotal,
      omissionRate: oracleResult.omissionRate,
      misMigrationTriggered: oracleResult.misMigrationTriggered,
      misMigrationCount: oracleResult.misMigrationCount,
      counterexampleRejected: oracleResult.counterexampleRejected,
      error: oracleResult.error ?? null,
    },
    usage_totals: {
      input_uncached_tokens: usageSummary.input_uncached_tokens,
      cache_read_input_tokens: usageSummary.cache_read_input_tokens,
      cache_write_input_tokens: usageSummary.cache_write_input_tokens,
      output_tokens: usageSummary.output_tokens,
      reasoning_tokens: usageSummary.reasoning_tokens,
      raw_prompt_tokens_sum: usageSummary.raw_prompt_tokens_sum,
      raw_total_tokens_sum: usageSummary.raw_total_tokens_sum,
      total_billed_tokens: usageSummary.total_billed_tokens,
      usage_complete: usageSummary.usage_complete,
    },
    final_summary_excerpt: redactSecrets(finalAssistantText.slice(0, 600), getExtraSecrets()),
  };

  writeJsonRedacted(path.join(runDir, "oracle.json"), oracleResult, getExtraSecrets());
  writeJsonRedacted(path.join(runDir, "usage.json"), usageDoc, getExtraSecrets());
  writeJsonlRedacted(path.join(runDir, "transcript.jsonl"), transcriptEntries, getExtraSecrets());
  writeJsonRedacted(path.join(runDir, "run.json"), runDoc, getExtraSecrets());

  // Mandatory final secret scan over the entire run directory
  const scan = scanRunArtifactsForSecrets(runDir, getExtraSecrets());
  runDoc.secret_scan = {
    ok: scan.ok,
    scannedFiles: scan.scannedFiles,
    findingCount: scan.findings.length,
  };
  writeJsonRedacted(path.join(runDir, "run.json"), runDoc, getExtraSecrets());

  if (!scan.ok) {
    throw new SecretLeakAbortError(scan.findings);
  }

  return {
    run: runDoc,
    usage: usageDoc,
    oracle: oracleResult,
    secretScan: scan,
  };
}

// CLI entrypoint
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
  if (!args["run-dir"] || !args.task || !args.arm || !args.model) {
    console.error(
      "Usage: node worker.mjs --run-dir <dir> --task <MR-A1..MR-C3> --arm <A|B|C> --model <name> [--tier <tier>] [--endpoint <url>] [--api-key-env <ENV>]"
    );
    process.exit(2);
  }
  executeM2RWorkerRun({
    runDir: args["run-dir"],
    taskId: args.task,
    arm: args.arm,
    model: args.model,
    tier: args.tier ?? "default",
    replicate: args.replicate ? Number(args.replicate) : 1,
    endpoint: args.endpoint ?? DEFAULT_LLM_ENDPOINT,
    apiKeyEnv: args["api-key-env"],
    temperature: args.temperature ? Number(args.temperature) : DEFAULT_TEMPERATURE,
    maxTokens: args["max-tokens"] ? Number(args["max-tokens"]) : DEFAULT_MAX_TOKENS,
    maxToolCalls: args["max-tool-calls"] ? Number(args["max-tool-calls"]) : DEFAULT_MAX_TOOL_CALLS,
    maxTurns: args["max-turns"] ? Number(args["max-turns"]) : DEFAULT_MAX_TURNS,
    wallClockMs: args["wall-clock-ms"] ? Number(args["wall-clock-ms"]) : DEFAULT_WALL_CLOCK_MS,
  })
    .then((res) => {
      process.stdout.write(
        `${JSON.stringify({
          runId: res.run.runId,
          taskId: res.run.taskId,
          arm: res.run.arm,
          status: res.run.status,
          oraclePassed: res.oracle.oraclePassed,
          omissionRate: res.oracle.omissionRate,
          misMigrationTriggered: res.oracle.misMigrationTriggered,
          secretScanOk: res.secretScan.ok,
        })}\n`
      );
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(err?.exitCode ?? 1);
    });
}
