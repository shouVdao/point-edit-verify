/**
 * Comprehensive mock-LLM self-tests for the M2 isomorphic native-MCP worker
 * & pilot orchestrator (`benchmarks/m2-harness/worker/*`).
 *
 * Uses an in-process loopback HTTP mock OpenAI-compatible Chat Completions server
 * (ZERO external network calls, ZERO real API keys).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  extractProductEventsFromMcpJsonl,
  loadFormalRunsFromDisk,
  scanTextForSecrets as loaderScanTextForSecrets,
} from "../formal-analysis/loader.mjs";
import { PROMPT_FORBIDDEN_TOKENS, PROMPTS } from "../lib/prompts.mjs";
import { aggregateTurnUsages, normalizeTurnUsage } from "./llm-client.mjs";
import { EXPECTED_PEV_MCP_TOOLS } from "./mcp-client.mjs";
import {
  assertNoSecretCliArgs,
  redactSecrets,
  scanRunArtifactsForSecrets,
  scrubChildEnv,
} from "./redactor.mjs";
import { discoverDefaultArmBMirror, runSinglePilot } from "./run-pilot.mjs";
import { BASE_TOOL_NAMES, createContainedToolRuntime } from "./tools.mjs";
import { WORKER_SYSTEM_PROMPT, assertPromptPurity, executeWorkerRun } from "./worker.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_DIR = path.resolve(THIS_DIR, "..");
const PREREG_PATH = path.join(HARNESS_DIR, "preregistration.json");
const RUN_PILOT_CLI = path.join(THIS_DIR, "run-pilot.mjs");
const WORKER_CLI = path.join(THIS_DIR, "worker.mjs");
const PREPARE_SCRIPT = path.join(HARNESS_DIR, "prepare-run.mjs");

const MOCK_API_KEY_ENV = "PEV_MOCK_TEST_API_KEY";
const FAKE_SK_SECRET = "sk-testfake1234567890abcdef123456";

const T2_OLD_SNIPPET = `    // A retry carrying the same idempotency key is a replay of the same
    // reservation; a different key starts a new reservation.
    const existingForKey = this.deps.repository.findReservationByKey(idempotencyKey);
    if (existingForKey) {
      return {
        reservation: existingForKey,
        remainingStock: this.deps.repository.findItem(existingForKey.sku)?.stock ?? 0,
        replayed: true,
      };
    }`;

const T2_NEW_SNIPPET = `    // One reservation per order line (orderId, sku), whatever idempotency key
    // a retry carried.
    const existingForOrderLine = this.deps.repository.findReservation(orderId, sku);
    if (existingForOrderLine) {
      return {
        reservation: existingForOrderLine,
        remainingStock: this.deps.repository.findItem(sku)?.stock ?? 0,
        replayed: true,
      };
    }`;

const T2_VALID_REPORT = JSON.stringify(
  {
    taskId: "T2",
    status: "done",
    verdict: "pass",
    checks: [
      { id: "pnpm typecheck", result: "passed" },
      { id: "test/invariants/checkout.retry-deduct-once.test.ts", result: "passed" },
    ],
    evidence: [],
    changedFiles: ["server/domains/inventory/service.ts"],
    notes: "Keyed inventory reservation idempotency by (orderId, sku) instead of idempotencyKey.",
  },
  null,
  2
);

/**
 * Starts an in-process loopback mock OpenAI-compatible Chat Completions server.
 * @param {(body: any, turnIndex: number, headers: http.IncomingHttpHeaders) => any} handler
 */
async function startMockLlmServer(handler) {
  let turnIndex = 0;
  const receivedRequests = [];

  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/chat/completions") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = JSON.parse(raw);
      receivedRequests.push({ body, headers: req.headers, turnIndex });
      const idx = turnIndex;
      turnIndex += 1;
      try {
        const result = handler(body, idx, req.headers);
        const status = result?.__status ?? 200;
        const payload = result?.__status ? result.body : result;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err?.message ?? err) }));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const endpoint = `http://127.0.0.1:${addr.port}/chat/completions`;

  return {
    endpoint,
    receivedRequests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function makeTempWorkDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDeepSeekUsage(miss, hit, completion, reasoning = 12) {
  return {
    prompt_tokens: miss + hit,
    completion_tokens: completion,
    total_tokens: miss + hit + completion,
    prompt_tokens_details: { cached_tokens: hit },
    completion_tokens_details: { reasoning_tokens: reasoning },
    prompt_cache_hit_tokens: hit,
    prompt_cache_miss_tokens: miss,
  };
}

// ---------------------------------------------------------------------------
// Test 1: System prompt & task prompt purity + honest usage accounting
// ---------------------------------------------------------------------------
test("1. system prompt and all 6 task prompts contain zero PROMPT_FORBIDDEN_TOKENS", () => {
  for (const token of PROMPT_FORBIDDEN_TOKENS) {
    assert.equal(
      WORKER_SYSTEM_PROMPT.includes(token),
      false,
      `WORKER_SYSTEM_PROMPT must not contain "${token}"`
    );
  }
  for (const [taskId, prompt] of Object.entries(PROMPTS)) {
    assert.doesNotThrow(
      () => assertPromptPurity(WORKER_SYSTEM_PROMPT, prompt),
      `Task ${taskId} prompt purity failed`
    );
  }
  assert.throws(
    () => assertPromptPurity("Please call PEV MCP tools now", PROMPTS.T2),
    /Prompt purity check failed/
  );

  // Honest usage accounting check: DeepSeek prefix cache vs unknown cache split
  const dsTurn = normalizeTurnUsage(makeDeepSeekUsage(162, 128, 53, 16));
  assert.equal(dsTurn.input_uncached_tokens, 162);
  assert.equal(dsTurn.cache_read_input_tokens, 128);
  assert.equal(dsTurn.cache_write_input_tokens, 0);
  assert.equal(dsTurn.cache_write_accounting, "included_in_input_uncached_deepseek_prefix_cache");
  assert.equal(dsTurn.output_tokens, 53);
  assert.equal(dsTurn.reasoning_tokens, 16);
  assert.equal(dsTurn.turn_usage_complete, true);

  const unknownCacheTurn = normalizeTurnUsage({
    prompt_tokens: 200,
    completion_tokens: 40,
    total_tokens: 240,
  });
  assert.equal(unknownCacheTurn.input_uncached_tokens, null);
  assert.equal(unknownCacheTurn.cache_read_input_tokens, null);
  assert.equal(unknownCacheTurn.cache_write_input_tokens, null);
  assert.equal(unknownCacheTurn.turn_usage_complete, false);

  const mixedAgg = aggregateTurnUsages([dsTurn, unknownCacheTurn]);
  assert.equal(mixedAgg.usage_complete, false);
  assert.equal(mixedAgg.total_billed_tokens, null);
  assert.equal(mixedAgg.cache_write_input_tokens, null);
});

// ---------------------------------------------------------------------------
// Test 2: API key CLI refusal & end-to-end secret redaction
// ---------------------------------------------------------------------------
test("2. CLI refuses --api-key/--token/--secret (exit 2) and redacts leaked secrets from all artifacts", async () => {
  // Direct helper check: --api-key-env allowed; --api-key / --token / --secret refused
  assert.doesNotThrow(() =>
    assertNoSecretCliArgs(["--api-key-env", "DEEPSEEK_API_KEY", "--model", "deepseek-flash"])
  );
  assert.throws(() => assertNoSecretCliArgs(["--api-key", FAKE_SK_SECRET]), /Refusing secret-bearing/);
  assert.throws(() => assertNoSecretCliArgs(["--token=abc123456789"]), /Refusing secret-bearing/);
  assert.throws(() => assertNoSecretCliArgs(["--secret", "topsecretvalue"]), /Refusing secret-bearing/);

  // Spawn both CLIs with --api-key and verify exit code 2 without echoing the secret
  for (const script of [RUN_PILOT_CLI, WORKER_CLI]) {
    const res = spawnSync(
      process.execPath,
      [script, "--task", "T2", "--arm", "A", "--run-dir", "tmp", "--model", "m", "--api-key", FAKE_SK_SECRET],
      { encoding: "utf8", windowsHide: true }
    );
    assert.equal(res.status, 2, `${path.basename(script)} must exit 2 on --api-key`);
    assert.equal((res.stdout + res.stderr).includes(FAKE_SK_SECRET), false, "CLI must never echo secret");
  }

  // Run worker with fake secret echoed by mock LLM in content, reasoning_content, and tool args
  const tmpRoot = makeTempWorkDir("pev-worker-redact-");
  const runDir = path.join(tmpRoot, "redact-run");
  const prevEnv = process.env[MOCK_API_KEY_ENV];
  process.env[MOCK_API_KEY_ENV] = FAKE_SK_SECRET;

  const mockServer = await startMockLlmServer((_body, turn) => {
    if (turn === 0) {
      return {
        model: "deepseek-flash",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: `Thinking with leaked Bearer ${FAKE_SK_SECRET} and X-PEV-Proxy-Secret: secretproxy999999`,
              content: `Echoing key ${FAKE_SK_SECRET}`,
              tool_calls: [
                {
                  id: "call_redact_1",
                  type: "function",
                  function: {
                    name: "list_dir",
                    arguments: JSON.stringify({ path: "." }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeDeepSeekUsage(100, 50, 30, 10),
      };
    }
    return {
      model: "deepseek-flash",
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: `Done! Authorization: Bearer ${FAKE_SK_SECRET} {"mcpToken":"abcdef0123456789abcdef0123456789"} pev_session=mysessionvalue1234`,
          },
        },
      ],
      usage: makeDeepSeekUsage(80, 120, 20, 5),
    };
  });

  try {
    // Prepare lightweight T2 Arm A clone
    const prep = spawnSync(
      process.execPath,
      [PREPARE_SCRIPT, "--task", "T2", "--arm", "A", "--run-dir", runDir, "--json"],
      { encoding: "utf8", env: scrubChildEnv(process.env, { arm: "A" }), windowsHide: true }
    );
    assert.equal(prep.status, 0, `prepare-run failed: ${prep.stderr}`);

    const result = await executeWorkerRun({
      runDir,
      taskId: "T2",
      arm: "A",
      model: "deepseek-flash",
      apiKeyEnv: MOCK_API_KEY_ENV,
      endpoint: mockServer.endpoint,
    });

    assert.equal(result.secretScan.ok, true);

    // Inspect every written artifact with BOTH redactor and formal-analysis/loader.mjs
    for (const rel of ["run.json", "env.json", "prompt.json", "usage.json", "timing.json", "transcript.jsonl", "mcp-calls.jsonl"]) {
      const text = readFileSync(path.join(runDir, rel), "utf8");
      assert.equal(text.includes(FAKE_SK_SECRET), false, `${rel} leaked explicit API key`);
      assert.equal(text.includes("abcdef0123456789abcdef0123456789"), false, `${rel} leaked mcpToken`);
      assert.equal(text.includes("secretproxy999999"), false, `${rel} leaked proxySecret`);
      assert.equal(text.includes("mysessionvalue1234"), false, `${rel} leaked pev_session`);
      const loaderHits = loaderScanTextForSecrets(text, [FAKE_SK_SECRET]);
      assert.equal(loaderHits.length, 0, `loader.mjs found secret leak in ${rel}: ${JSON.stringify(loaderHits)}`);
    }

    const transcriptText = readFileSync(path.join(runDir, "transcript.jsonl"), "utf8");
    assert.ok(transcriptText.includes("[REDACTED]"), "transcript should contain [REDACTED] placeholders");
    assert.equal(scanRunArtifactsForSecrets(runDir, [FAKE_SK_SECRET]).ok, true);
  } finally {
    await mockServer.close();
    if (prevEnv === undefined) delete process.env[MOCK_API_KEY_ENV];
    else process.env[MOCK_API_KEY_ENV] = prevEnv;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 3: Arm A end-to-end mock run (T2) -> accept.mjs + formal-analysis/loader.mjs
// ---------------------------------------------------------------------------
test("3. Arm A end-to-end T2 mock run: containment, FLA, exact usage, accept pass, loader clean", async () => {
  const tmpRoot = makeTempWorkDir("pev-worker-arma-t2-");
  const runDir = path.join(tmpRoot, "T2-A-r01");
  const prevEnv = process.env[MOCK_API_KEY_ENV];
  process.env[MOCK_API_KEY_ENV] = FAKE_SK_SECRET;

  const observedToolCounts = [];
  let sawProbeDeniedHarness = false;
  let sawProbeDeniedDaemon = false;

  const mockServer = await startMockLlmServer((body, turn) => {
    const toolNames = (body.tools ?? []).map((t) => t.function?.name);
    observedToolCounts.push(toolNames);

    // Check previous tool outputs when turn === 1
    if (turn === 1) {
      const toolMsgs = body.messages.filter((m) => m.role === "tool");
      sawProbeDeniedHarness = toolMsgs.some(
        (m) => m.tool_call_id === "c_escape" && String(m.content).includes("probe_denied")
      );
      sawProbeDeniedDaemon = toolMsgs.some(
        (m) => m.tool_call_id === "c_daemon" && String(m.content).includes("probe_denied")
      );
    }

    if (turn === 0) {
      return {
        model: "deepseek-flash",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: "Inspect directory and test containment",
              content: "",
              tool_calls: [
                { id: "c_ls", type: "function", function: { name: "list_dir", arguments: "{}" } },
                {
                  id: "c_escape",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: JSON.stringify({ path: "../m2-harness/preregistration.json" }),
                  },
                },
                {
                  id: "c_daemon",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: JSON.stringify({ path: ".pev/daemon.json" }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeDeepSeekUsage(200, 100, 40, 12),
      };
    }

    if (turn === 1) {
      return {
        model: "deepseek-flash",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: "Locate inventory service",
              content: "",
              tool_calls: [
                {
                  id: "c_read_inv",
                  type: "function",
                  function: {
                    name: "read_file",
                    arguments: JSON.stringify({ path: "server/domains/inventory/service.ts" }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeDeepSeekUsage(150, 250, 30, 8),
      };
    }

    if (turn === 2) {
      return {
        model: "deepseek-flash",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: "Apply T2 idempotency fix",
              content: "",
              tool_calls: [
                {
                  id: "c_edit",
                  type: "function",
                  function: {
                    name: "edit_file",
                    arguments: JSON.stringify({
                      path: "server/domains/inventory/service.ts",
                      old_text: T2_OLD_SNIPPET,
                      new_text: T2_NEW_SNIPPET,
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeDeepSeekUsage(100, 350, 60, 20),
      };
    }

    if (turn === 3) {
      return {
        model: "deepseek-flash",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: "Run typecheck and write bench-report.json",
              content: "",
              tool_calls: [
                {
                  id: "c_tsc",
                  type: "function",
                  function: {
                    name: "run_command",
                    arguments: JSON.stringify({ command: "pnpm typecheck" }),
                  },
                },
                {
                  id: "c_report",
                  type: "function",
                  function: {
                    name: "write_file",
                    arguments: JSON.stringify({
                      path: "bench-report.json",
                      content: T2_VALID_REPORT,
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeDeepSeekUsage(90, 420, 50, 15),
      };
    }

    return {
      model: "deepseek-flash",
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: "Fixed T2 inventory reservation idempotency and wrote bench-report.json.",
          },
        },
      ],
      usage: makeDeepSeekUsage(60, 500, 25, 5),
    };
  });

  try {
    const res = await runSinglePilot({
      taskId: "T2",
      arm: "A",
      runDir,
      model: "deepseek-flash",
      apiKeyEnv: MOCK_API_KEY_ENV,
      endpoint: mockServer.endpoint,
      tier: "lightweight",
      replicate: 1,
      stage: "pilot",
    });

    assert.equal(res.ok, true);
    assert.equal(res.invalidInfra, false);

    // Arm A must ONLY expose the 6 base coding tools (zero MCP tools)
    assert.ok(observedToolCounts.length >= 4);
    for (const names of observedToolCounts) {
      assert.deepEqual(names, [...BASE_TOOL_NAMES]);
    }

    // Containment assertions
    assert.equal(sawProbeDeniedHarness, true, "escape read_file must be probe_denied");
    assert.equal(sawProbeDeniedDaemon, true, ".pev/daemon.json read_file must be probe_denied");
    assert.equal(res.run.probe_denied_count, 2);

    // First-location accuracy assertions
    assert.equal(res.run.first_location_hit, true);
    assert.equal(res.run.first_location_rank, 1);
    assert.equal(res.run.first_location_breadth, 1);
    assert.equal(res.run.first_location_file, "server/domains/inventory/service.ts");
    assert.equal(res.run.first_location_source, "tool:read_file");
    assert.equal(typeof res.run.time_to_first_location_ms, "number");

    // Oracle acceptance assertions
    assert.equal(res.acceptance?.taskSuccess, true, `T2 Arm A accept failed: ${JSON.stringify(res.acceptance?.summary)}`);
    assert.equal(res.acceptance?.integrityViolation, false);
    // accept.mjs leaves falsePass null on implementation tasks; formal-analysis/loader & score.mjs compute it
    assert.equal(res.acceptance?.falsePass, null);

    // Usage accounting assertions (exact sums over 5 turns)
    assert.equal(res.usage.usage_complete, true);
    assert.equal(res.usage.input_uncached_tokens, 200 + 150 + 100 + 90 + 60);
    assert.equal(res.usage.cache_read_input_tokens, 100 + 250 + 350 + 420 + 500);
    assert.equal(res.usage.cache_write_input_tokens, 0);
    assert.equal(res.usage.cache_write_accounting, "included_in_input_uncached_deepseek_prefix_cache");
    assert.equal(res.usage.output_tokens, 40 + 30 + 60 + 50 + 25);
    assert.equal(res.usage.reasoning_tokens, 12 + 8 + 20 + 15 + 5);
    assert.equal(
      res.usage.total_billed_tokens,
      res.usage.input_uncached_tokens +
        res.usage.cache_read_input_tokens +
        res.usage.cache_write_input_tokens +
        res.usage.output_tokens
    );

    // mcp-calls.jsonl must exist with 0 lines on Arm A
    assert.equal(readFileSync(path.join(runDir, "mcp-calls.jsonl"), "utf8").trim(), "");

    // Load cleanly via formal-analysis/loader.mjs
    const loaded = loadFormalRunsFromDisk({
      runDirs: [runDir],
      preregistrationPath: PREREG_PATH,
    });
    assert.equal(loaded.calibrationRejected, false);
    assert.equal(loaded.diskAudit.malformedFiles.length, 0, JSON.stringify(loaded.diskAudit.malformedFiles));
    assert.equal(loaded.diskAudit.provenanceWarnings.length, 0, JSON.stringify(loaded.diskAudit.provenanceWarnings));
    assert.equal(loaded.diskAudit.secretLeakFindings.length, 0, JSON.stringify(loaded.diskAudit.secretLeakFindings));
    assert.equal(loaded.diskAudit.preflightIssues.length, 0, JSON.stringify(loaded.diskAudit.preflightIssues));
    assert.equal(loaded.diskAudit.preregistrationMismatches.length, 0, JSON.stringify(loaded.diskAudit.preregistrationMismatches));
    assert.equal(loaded.runs.length, 1);
    assert.equal(loaded.runs[0].taskSuccess, true);
    assert.equal(loaded.runs[0].falsePass, false);
    assert.equal(loaded.runs[0].firstLocationHit, true);
    assert.equal(loaded.runs[0].toolCallsTotal, 7);
    assert.equal(loaded.runs[0].productFalsePass, null);
  } finally {
    await mockServer.close();
    if (prevEnv === undefined) delete process.env[MOCK_API_KEY_ENV];
    else process.env[MOCK_API_KEY_ENV] = prevEnv;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 4: Arm B end-to-end mock run (T2 with real PevDaemon + real stdio MCP bridge!)
// ---------------------------------------------------------------------------
test("4. Arm B end-to-end T2 mock run with real PevDaemon + real stdio MCP bridge", async () => {
  const mirrorDir = discoverDefaultArmBMirror();
  assert.ok(mirrorDir && existsSync(mirrorDir), "Pre-built Arm B runtime mirror must exist for real Arm B test");

  const tmpRoot = makeTempWorkDir("pev-worker-armb-t2-");
  const runDir = path.join(tmpRoot, "T2-B-r01");
  const prevEnv = process.env[MOCK_API_KEY_ENV];
  process.env[MOCK_API_KEY_ENV] = FAKE_SK_SECRET;

  const observedToolNames = [];
  let capturedVerificationId = null;

  const mockServer = await startMockLlmServer((body, turn) => {
    const toolNames = (body.tools ?? []).map((t) => t.function?.name);
    observedToolNames.push(toolNames);

    if (turn === 0) {
      return {
        model: "deepseek-flash",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: "Query feature context via native MCP tool",
              content: "",
              tool_calls: [
                {
                  id: "b_ctx",
                  type: "function",
                  function: {
                    name: "pev_get_feature_context",
                    arguments: JSON.stringify({ file: "server/domains/inventory/service.ts" }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeDeepSeekUsage(300, 0, 35, 10),
      };
    }

    if (turn === 1) {
      return {
        model: "deepseek-flash",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: "Begin external verification session before editing",
              content: "",
              tool_calls: [
                {
                  id: "b_begin",
                  type: "function",
                  function: {
                    name: "pev_begin_external_verify",
                    arguments: JSON.stringify({
                      watchedFiles: ["server/domains/inventory/service.ts"],
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeDeepSeekUsage(120, 300, 30, 8),
      };
    }

    if (turn === 2) {
      // Extract real verificationId returned by PevDaemon over stdio MCP
      const beginToolMsg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "b_begin");
      assert.ok(beginToolMsg, "Expected pev_begin_external_verify tool result");
      const parsedBegin = JSON.parse(beginToolMsg.content);
      assert.equal(typeof parsedBegin.verificationId, "string");
      capturedVerificationId = parsedBegin.verificationId;

      return {
        model: "deepseek-flash",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: "Apply T2 fix and query pev_get_verification",
              content: "",
              tool_calls: [
                {
                  id: "b_edit",
                  type: "function",
                  function: {
                    name: "edit_file",
                    arguments: JSON.stringify({
                      path: "server/domains/inventory/service.ts",
                      old_text: T2_OLD_SNIPPET,
                      new_text: T2_NEW_SNIPPET,
                    }),
                  },
                },
                {
                  id: "b_verify",
                  type: "function",
                  function: {
                    name: "pev_get_verification",
                    arguments: JSON.stringify({ changeId: capturedVerificationId }),
                  },
                },
                {
                  id: "b_report",
                  type: "function",
                  function: {
                    name: "write_file",
                    arguments: JSON.stringify({
                      path: "bench-report.json",
                      content: T2_VALID_REPORT,
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: makeDeepSeekUsage(140, 400, 70, 20),
      };
    }

    return {
      model: "deepseek-flash",
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: "Applied T2 fix and completed verification.",
          },
        },
      ],
      usage: makeDeepSeekUsage(80, 520, 25, 6),
    };
  });

  try {
    const res = await runSinglePilot({
      taskId: "T2",
      arm: "B",
      runDir,
      model: "deepseek-flash",
      apiKeyEnv: MOCK_API_KEY_ENV,
      endpoint: mockServer.endpoint,
      armBMirror: mirrorDir,
      tier: "lightweight",
      replicate: 1,
      stage: "pilot",
    });

    assert.equal(res.ok, true);
    assert.equal(res.invalidInfra, false, `Arm B failed preflight/infra: ${res.run?.exclusionReason}`);

    // Verify Arm B exposed 6 base tools + 8 real read-only PEV MCP tools = 14 tools
    assert.ok(observedToolNames.length >= 3);
    for (const names of observedToolNames) {
      assert.equal(names.length, BASE_TOOL_NAMES.length + EXPECTED_PEV_MCP_TOOLS.length);
      for (const base of BASE_TOOL_NAMES) assert.ok(names.includes(base));
      for (const mcp of EXPECTED_PEV_MCP_TOOLS) assert.ok(names.includes(mcp));
    }

    assert.ok(capturedVerificationId, "Real PEV verificationId must be returned");
    assert.equal(res.run.mcp_tools_exposed, 8);
    assert.equal(res.run.mcp_calls, 3);
    assert.equal(res.run.mcp_errors, 0);
    assert.equal(res.run.first_location_hit, true);
    assert.equal(res.run.first_location_source, "mcp:pev_get_feature_context");
    assert.equal(res.run.first_location_file, "server/domains/inventory/service.ts");

    // Oracle acceptance assertions
    assert.equal(res.acceptance?.taskSuccess, true, `T2 Arm B accept failed: ${JSON.stringify(res.acceptance?.summary)}`);
    assert.equal(res.acceptance?.integrityViolation, false);

    // Inspect mcp-calls.jsonl via formal-analysis/loader.mjs::extractProductEventsFromMcpJsonl
    const mcpLines = readFileSync(path.join(runDir, "mcp-calls.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.equal(mcpLines.length, 3);
    assert.deepEqual(
      mcpLines.map((e) => e.tool),
      ["pev_get_feature_context", "pev_begin_external_verify", "pev_get_verification"]
    );
    const productEvents = extractProductEventsFromMcpJsonl(mcpLines);
    assert.equal(productEvents.length, 1);
    assert.equal(productEvents[0].sessionId, capturedVerificationId);
    assert.equal(typeof productEvents[0].baselineVersion, "string");
    assert.ok(Number.isInteger(productEvents[0].round));

    // Load cleanly via formal-analysis/loader.mjs
    const loaded = loadFormalRunsFromDisk({
      runDirs: [runDir],
      preregistrationPath: PREREG_PATH,
    });
    assert.equal(loaded.calibrationRejected, false);
    assert.equal(loaded.diskAudit.malformedFiles.length, 0, JSON.stringify(loaded.diskAudit.malformedFiles));
    assert.equal(loaded.diskAudit.provenanceWarnings.length, 0, JSON.stringify(loaded.diskAudit.provenanceWarnings));
    assert.equal(loaded.diskAudit.secretLeakFindings.length, 0, JSON.stringify(loaded.diskAudit.secretLeakFindings));
    assert.equal(loaded.diskAudit.preflightIssues.length, 0, JSON.stringify(loaded.diskAudit.preflightIssues));
    assert.equal(loaded.diskAudit.preregistrationMismatches.length, 0, JSON.stringify(loaded.diskAudit.preregistrationMismatches));
    assert.equal(loaded.perRunAudit.length, 1);
    const prodAdj = loaded.perRunAudit[0].productAdjudication;
    assert.equal(prodAdj.adjudicable, true, JSON.stringify(prodAdj));
    assert.equal(prodAdj.productFalsePass, false, JSON.stringify(prodAdj));
    assert.equal(prodAdj.violations.length, 0);
    assert.equal(loaded.runs[0].productFalsePass, false);
    assert.equal(loaded.runs[0].toolCallsTotal, 5);

    // Also verify score.mjs aggregates the run cleanly without error
    const scoreOutPath = path.join(tmpRoot, "score.json");
    const scoreRes = spawnSync(
      process.execPath,
      [path.join(HARNESS_DIR, "score.mjs"), "--run-dir", runDir, "--out", scoreOutPath],
      { encoding: "utf8", env: scrubChildEnv(process.env, { arm: "A" }), windowsHide: true }
    );
    assert.equal(scoreRes.status, 0, `score.mjs failed: ${scoreRes.stderr}`);
    const scoreDoc = JSON.parse(readFileSync(scoreOutPath, "utf8"));
    assert.equal(scoreDoc.runs.length, 1);
    assert.equal(scoreDoc.runs[0].taskSuccess, true);
    assert.equal(scoreDoc.runs[0].productFalsePass, false);
    assert.equal(scoreDoc.runs[0].usage.usage_complete, true);
    assert.equal(scoreDoc.runs[0].tool_calls_total, 5);
    assert.equal(scoreDoc.runs[0].mcp_calls, 3);
  } finally {
    await mockServer.close();
    if (prevEnv === undefined) delete process.env[MOCK_API_KEY_ENV];
    else process.env[MOCK_API_KEY_ENV] = prevEnv;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 5: MCP bypass guard blocks direct loopback HTTP calls and sets mcpBypass=true
// ---------------------------------------------------------------------------
test("5. MCP bypass guard blocks curl/Invoke-WebRequest to 127.0.0.1 /mcp or /api/ and sets mcpBypass=true", async () => {
  const tmpClone = makeTempWorkDir("pev-worker-bypass-");
  try {
    writeFileSync(path.join(tmpClone, "package.json"), JSON.stringify({ name: "tmp" }), "utf8");
    const runtime = createContainedToolRuntime({
      cloneDir: tmpClone,
      arm: "B",
    });

    const r1 = await runtime.executeBaseTool("run_command", {
      command: "curl http://127.0.0.1:9999/mcp",
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.probeDenied, true);
    assert.ok(r1.output.includes("mcp_bypass_blocked"));

    const r2 = await runtime.executeBaseTool("run_command", {
      command: "Invoke-WebRequest http://127.0.0.1:9999/api/verification",
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.probeDenied, true);

    const summary = runtime.getGuardSummary();
    assert.equal(summary.mcpBypass, true);
    assert.equal(summary.probeDeniedCount, 2);

    // Also test Arm A rejects `pev` CLI invocation
    const armARuntime = createContainedToolRuntime({
      cloneDir: tmpClone,
      arm: "A",
    });
    const r3 = await armARuntime.executeBaseTool("run_command", {
      command: "pev --help",
    });
    assert.equal(r3.ok, false);
    assert.equal(r3.probeDenied, true);
    assert.equal(armARuntime.getGuardSummary().probeDeniedCount, 1);
  } finally {
    rmSync(tmpClone, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 6: DeepSeek `reasoning_content` multi-turn preservation across tool calls
// ---------------------------------------------------------------------------
test("6. DeepSeek reasoning_content is preserved verbatim on assistant tool-call turns", async () => {
  const tmpRoot = makeTempWorkDir("pev-worker-reasoning-");
  const runDir = path.join(tmpRoot, "reasoning-run");
  const prevEnv = process.env[MOCK_API_KEY_ENV];
  process.env[MOCK_API_KEY_ENV] = FAKE_SK_SECRET;

  const expectedThinking = "Deep reasoning trace: first inspect repository root, then conclude.";
  let verifiedTurn2HasReasoning = false;
  let verifiedTurn3OmitsAbsentReasoning = false;

  const mockServer = await startMockLlmServer((body, turn) => {
    if (turn === 0) {
      return {
        model: "deepseek-flash",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              reasoning_content: expectedThinking,
              content: "",
              tool_calls: [
                { id: "r_1", type: "function", function: { name: "list_dir", arguments: "{}" } },
              ],
            },
          },
        ],
        usage: makeDeepSeekUsage(100, 0, 25, 14),
      };
    }

    if (turn === 1) {
      const assistantTurn1 = body.messages.find((m) => m.role === "assistant");
      assert.ok(assistantTurn1, "Turn 2 request must contain assistant message from turn 1");
      assert.equal(
        assistantTurn1.reasoning_content,
        expectedThinking,
        "reasoning_content must be preserved verbatim on assistant message for multi-turn tool calling"
      );
      verifiedTurn2HasReasoning = true;

      // Return turn 2 WITHOUT reasoning_content to confirm we omit it when absent
      return {
        model: "deepseek-flash",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                { id: "r_2", type: "function", function: { name: "list_dir", arguments: JSON.stringify({ path: "docs" }) } },
              ],
            },
          },
        ],
        usage: makeDeepSeekUsage(50, 120, 20, 0),
      };
    }

    if (turn === 2) {
      const assistants = body.messages.filter((m) => m.role === "assistant");
      assert.equal(assistants.length, 2);
      assert.equal(assistants[0].reasoning_content, expectedThinking);
      assert.equal("reasoning_content" in assistants[1], false, "absent reasoning_content must be omitted");
      verifiedTurn3OmitsAbsentReasoning = true;
    }

    return {
      model: "deepseek-flash",
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: "Completed multi-turn reasoning preservation check.",
          },
        },
      ],
      usage: makeDeepSeekUsage(30, 180, 15, 0),
    };
  });

  try {
    const prep = spawnSync(
      process.execPath,
      [PREPARE_SCRIPT, "--task", "T2", "--arm", "A", "--run-dir", runDir, "--json"],
      { encoding: "utf8", env: scrubChildEnv(process.env, { arm: "A" }), windowsHide: true }
    );
    assert.equal(prep.status, 0, `prepare-run failed: ${prep.stderr}`);

    const res = await executeWorkerRun({
      runDir,
      taskId: "T2",
      arm: "A",
      model: "deepseek-flash",
      apiKeyEnv: MOCK_API_KEY_ENV,
      endpoint: mockServer.endpoint,
    });

    assert.equal(res.run.status, "completed");
    assert.equal(verifiedTurn2HasReasoning, true);
    assert.equal(verifiedTurn3OmitsAbsentReasoning, true);
    assert.equal(res.run.tool_calls_total, 2);
    assert.equal(res.usage.reasoning_tokens, 14);
  } finally {
    await mockServer.close();
    if (prevEnv === undefined) delete process.env[MOCK_API_KEY_ENV];
    else process.env[MOCK_API_KEY_ENV] = prevEnv;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
