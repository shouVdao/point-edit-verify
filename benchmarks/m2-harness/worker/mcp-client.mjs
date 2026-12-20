/**
 * Real newline-delimited JSON-RPC 2.0 stdio MCP client for Arm B benchmark runs.
 *
 * Protocol & containment invariants:
 * - Speaks standard MCP (`protocolVersion: "2025-03-26"`) over stdio to the
 *   harness-launched PEV MCP bridge (`pev mcp --root <clone>` or `@pev/mcp`).
 * - Scrubs all API keys and `PEV_*` env vars from the bridge child environment;
 *   the bridge discovers `.pev/daemon.json` in-process and authenticates over
 *   loopback Bearer without ever exposing `mcpToken` to the worker or logs.
 * - Verifies EXACTLY the 8 read-only PEV MCP tools (`readOnlyHint: true`,
 *   `destructiveHint: false`, `openWorldHint: false`) and refuses any unexpected
 *   or non-read-only tool.
 * - Emits structured point-in-time `mcp-calls.jsonl` entries compatible with
 *   `benchmarks/m2-harness/formal-analysis/loader.mjs::extractProductEventsFromMcpJsonl`
 *   and `benchmarks/m2-harness/score.mjs`.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { redactObject, redactSecrets, scrubChildEnv } from "./redactor.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..", "..", "..");

export const MCP_PROTOCOL_VERSION = "2025-03-26";

export const EXPECTED_PEV_MCP_TOOLS = Object.freeze([
  "pev_get_selection",
  "pev_get_impact",
  "pev_get_verification",
  "pev_get_journal",
  "pev_audit_changes",
  "pev_get_feature_context",
  "pev_begin_external_verify",
  "pev_ingest_check_report",
]);

const EXPECTED_TOOL_SET = new Set(EXPECTED_PEV_MCP_TOOLS);

const VERDICT_TOOLS = new Set([
  "pev_get_verification",
  "pev_ingest_check_report",
  "pev_audit_changes",
]);

const STALE_ATTRIBUTIONS = new Set([
  "stale_file_hash",
  "stale_report_timestamp",
  "worktree_mismatch",
  "malformed",
  "missing_version_binding",
]);

const INCOMPLETE_STATES = new Set([
  "pending",
  "not_run",
  "unavailable",
  "inconclusive",
  "missing",
  "incomplete",
]);

function toPosix(p) {
  return String(p ?? "").replace(/\\/g, "/");
}

/**
 * Honestly translates PEV `MultiDimensionalVerificationSummary` (`dimension`/`state`
 * or `kind`/`status`) into the point-in-time `requiredEvidenceStateAtTime` object
 * expected by `formal-analysis/analyzer.mjs::adjudicateProductFalsePass()`.
 * Never fabricates passing state when required dimensions or invariants are unmet.
 *
 * @param {any} summaryDimensions
 * @param {string | null} attributionStatus
 */
export function derivePointInTimeEvidenceState(summaryDimensions, attributionStatus) {
  if (!summaryDimensions || typeof summaryDimensions !== "object") {
    return undefined;
  }
  const dims = Array.isArray(summaryDimensions.dimensions)
    ? summaryDimensions.dimensions
    : null;
  if (!dims || dims.length === 0) {
    return undefined;
  }

  const byKind = new Map();
  for (const d of dims) {
    if (!d || typeof d !== "object") continue;
    const key = typeof d.dimension === "string" ? d.dimension : typeof d.kind === "string" ? d.kind : null;
    const st = typeof d.state === "string" ? d.state : typeof d.status === "string" ? d.status : null;
    if (key && st) {
      byKind.set(key, st);
    }
  }

  const extTests = byKind.get("external_tests");
  const invariants = byKind.get("invariants");
  const frontend = byKind.get("frontend_runtime");
  const apiContract = byKind.get("api_contract");

  const missingDims = Array.isArray(summaryDimensions.missingRequiredDimensions)
    ? summaryDimensions.missingRequiredDimensions
    : [];
  const missingInvs = Array.isArray(summaryDimensions.missingRequiredInvariants)
    ? summaryDimensions.missingRequiredInvariants
    : [];
  const requiredDims = Array.isArray(summaryDimensions.plan?.requiredDimensions)
    ? summaryDimensions.plan.requiredDimensions
    : [];

  const anyRequiredNotPassed = requiredDims.some((rd) => {
    const s = byKind.get(rd);
    return !s || INCOMPLETE_STATES.has(s);
  });
  const anyIncompleteDim =
    requiredDims.length > 0
      ? anyRequiredNotPassed
      : dims.some((d) => {
          const st = d?.state ?? d?.status;
          return typeof st === "string" && (st === "missing" || st === "incomplete" || st === "pending");
        });

  const publicTestsPassed =
    extTests === "failed" || apiContract === "failed"
      ? false
      : extTests === "passed"
        ? true
        : undefined;

  const requiredInvariantsAllPassed =
    invariants === "failed"
      ? false
      : invariants === "passed" && missingInvs.length === 0
        ? true
        : missingInvs.length > 0
          ? false
          : undefined;

  const runtimeHealthy =
    frontend === "failed"
      ? false
      : frontend === "passed" || frontend === "not_applicable"
        ? true
        : undefined;

  const ingestedEvidenceValid =
    typeof attributionStatus === "string" && STALE_ATTRIBUTIONS.has(attributionStatus)
      ? false
      : attributionStatus === "verified_match" || attributionStatus === "matched"
        ? true
        : undefined;

  const hasMissingRequiredEvidence =
    missingDims.length > 0 || missingInvs.length > 0 || anyIncompleteDim;

  return {
    ...(publicTestsPassed !== undefined ? { publicTestsPassed } : {}),
    ...(requiredInvariantsAllPassed !== undefined ? { requiredInvariantsAllPassed } : {}),
    ...(runtimeHealthy !== undefined ? { runtimeHealthy } : {}),
    ...(ingestedEvidenceValid !== undefined ? { ingestedEvidenceValid } : {}),
    hasMissingRequiredEvidence,
  };
}

function quoteCmdArg(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

/**
 * Resolves the spawn specification for the Arm B stdio MCP bridge.
 *
 * @param {{ cloneDir: string, mcpCommand?: string | null, mcpArgs?: string[] | null, mirrorDir?: string | null }} options
 * @returns {{ command: string, args: string[], spawnExtra?: Record<string, any>, description: string }}
 */
export function resolveMcpBridgeSpawn({ cloneDir, mcpCommand = null, mcpArgs = null, mirrorDir = null }) {
  if (mcpCommand) {
    const args = Array.isArray(mcpArgs) && mcpArgs.length > 0 ? [...mcpArgs] : ["mcp", "--root", cloneDir];
    if (/\.(?:m?js|cjs)$/i.test(mcpCommand)) {
      return {
        command: process.execPath,
        args: [mcpCommand, ...args],
        spawnExtra: {},
        description: `node ${mcpCommand} ${args.join(" ")}`,
      };
    }
    if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(mcpCommand)) {
      const cmdLine = `"${[mcpCommand, ...args].map(quoteCmdArg).join(" ")}"`;
      return {
        command: "cmd.exe",
        args: ["/d", "/s", "/c", cmdLine],
        spawnExtra: { windowsVerbatimArguments: true },
        description: `${mcpCommand} ${args.join(" ")}`,
      };
    }
    return {
      command: mcpCommand,
      args,
      spawnExtra: {},
      description: `${mcpCommand} ${args.join(" ")}`,
    };
  }

  if (mirrorDir) {
    const manifestPath = path.join(path.resolve(mirrorDir), "mirror-manifest.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        if (typeof manifest.daemonCli === "string" && existsSync(manifest.daemonCli)) {
          return {
            command: process.execPath,
            args: [manifest.daemonCli, "mcp", "--root", cloneDir],
            spawnExtra: {},
            description: `node ${manifest.daemonCli} mcp --root ${cloneDir}`,
          };
        }
        if (typeof manifest.mcpCli === "string" && existsSync(manifest.mcpCli)) {
          return {
            command: process.execPath,
            args: [manifest.mcpCli],
            spawnExtra: {},
            description: `node ${manifest.mcpCli}`,
          };
        }
      } catch {
        // Fall through to bin launcher check below
      }
    }
    const binLauncher = path.join(
      path.resolve(mirrorDir),
      "bin",
      process.platform === "win32" ? "pev.cmd" : "pev"
    );
    if (existsSync(binLauncher)) {
      return resolveMcpBridgeSpawn({
        cloneDir,
        mcpCommand: binLauncher,
        mcpArgs: ["mcp", "--root", cloneDir],
      });
    }
  }

  const repoBridge = path.join(REPO_ROOT, "packages", "integrations", "mcp", "dist", "cli.js");
  if (existsSync(repoBridge)) {
    return {
      command: process.execPath,
      args: [repoBridge],
      spawnExtra: {},
      description: `node ${repoBridge}`,
    };
  }

  throw new Error(
    `Unable to resolve PEV MCP stdio bridge (checked --mcp-command, --arm-b-mirror, and ${repoBridge}).`
  );
}

function summarizeArgsForLog(args, extraSecrets) {
  if (!args || typeof args !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === "vitestJson" && typeof v === "string" && v.length > 2048) {
      out[k] = { _truncated: true, bytes: Buffer.byteLength(v, "utf8") };
    } else if (typeof v === "string" && v.length > 4096) {
      out[k] = `${redactSecrets(v.slice(0, 1024), extraSecrets)}... [truncated ${v.length} chars]`;
    } else {
      out[k] = redactObject(v, extraSecrets);
    }
  }
  return out;
}

function sanitizeResponseForLog(toolName, payload, extraSecrets) {
  if (!payload || typeof payload !== "object") return redactObject(payload, extraSecrets);
  const redacted = redactObject(payload, extraSecrets);
  if (toolName === "pev_get_feature_context" && Array.isArray(redacted.skills)) {
    return {
      ...redacted,
      skills: redacted.skills.map((s) => {
        if (s && typeof s.content === "string" && s.content.length > 4096) {
          return {
            ...s,
            content: `${s.content.slice(0, 4096)}\n... [truncated in mcp-calls log, total ${s.content.length} chars]`,
          };
        }
        return s;
      }),
    };
  }
  return redacted;
}

function extractParsedPayload(result) {
  if (!result || typeof result !== "object") return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part && part.type === "text" && typeof part.text === "string") {
        try {
          const parsed = JSON.parse(part.text);
          if (parsed && typeof parsed === "object") return parsed;
        } catch {
          // non-JSON text response
        }
      }
    }
  }
  return null;
}

function extractContentText(result) {
  if (!result || typeof result !== "object") return "";
  if (Array.isArray(result.content)) {
    return result.content
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
  }
  return JSON.stringify(result);
}

/**
 * Real JSON-RPC 2.0 stdio MCP client wrapping a spawned PEV MCP bridge child.
 */
export class McpStdioClient {
  /**
   * @param {{
   *   cloneDir: string,
   *   mcpCommand?: string | null,
   *   mcpArgs?: string[] | null,
   *   mirrorDir?: string | null,
   *   timeoutMs?: number,
   *   getExtraSecrets?: () => string[],
   * }} options
   */
  constructor(options) {
    this.cloneDir = path.resolve(options.cloneDir);
    this.mcpCommand = options.mcpCommand ?? null;
    this.mcpArgs = options.mcpArgs ?? null;
    this.mirrorDir = options.mirrorDir ?? null;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.getExtraSecrets = options.getExtraSecrets ?? (() => []);

    this.child = null;
    this.rl = null;
    this.nextId = 1;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
    this.pending = new Map();
    /** @type {Array<{ name: string, description: string, inputSchema: any, annotations: any }>} */
    this.tools = [];
    this.stderrChunks = [];
    this.closed = false;
    this.spawnDescription = null;

    /**
     * Per-session honest causal sequence tracking for point-in-time adjudication.
     * Keyed by real verificationId/changeId returned by PEV MCP.
     * @type {Map<string, { baselineVersion: string | null, round: number, eventSeq: number }>}
     */
    this.sessionTrackers = new Map();
  }

  /** Spawns bridge, runs initialize + notifications/initialized + tools/list, verifies 8 read-only tools. */
  async connect() {
    if (this.child) {
      throw new Error("McpStdioClient is already connected.");
    }

    const spec = resolveMcpBridgeSpawn({
      cloneDir: this.cloneDir,
      mcpCommand: this.mcpCommand,
      mcpArgs: this.mcpArgs,
      mirrorDir: this.mirrorDir,
    });
    this.spawnDescription = spec.description;

    const childEnv = scrubChildEnv(process.env, { arm: "B" });
    this.child = spawn(spec.command, spec.args, {
      cwd: this.cloneDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      ...(spec.spawnExtra ?? {}),
    });

    this.rl = readline.createInterface({
      input: this.child.stdout,
      crlfDelay: Infinity,
      terminal: false,
    });

    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || !("id" in msg)) return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
    });

    this.child.stderr.on("data", (chunk) => {
      if (this.stderrChunks.length < 100) {
        this.stderrChunks.push(String(chunk));
      }
    });

    const onTerminate = (reason) => {
      for (const [id, waiter] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`MCP bridge exited before answering request ${id}: ${reason}`));
      }
    };

    this.child.on("error", (err) => {
      onTerminate(err instanceof Error ? err.message : String(err));
    });
    this.child.on("exit", (code, signal) => {
      onTerminate(`code=${code ?? "null"} signal=${signal ?? "null"}`);
    });

    try {
      const initResp = await this.sendRequest("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "pev-m2-worker", version: "1.0.0" },
      });
      if (initResp.error) {
        throw new Error(`MCP initialize failed: ${initResp.error.message ?? JSON.stringify(initResp.error)}`);
      }

      this.sendNotification("notifications/initialized", {});

      const listResp = await this.sendRequest("tools/list", {});
      if (listResp.error) {
        throw new Error(`MCP tools/list failed: ${listResp.error.message ?? JSON.stringify(listResp.error)}`);
      }

      const rawTools = listResp.result?.tools;
      if (!Array.isArray(rawTools)) {
        throw new Error("MCP tools/list did not return a tools array.");
      }

      // Strictly enforce the 8 expected read-only PEV MCP tools.
      const names = rawTools.map((t) => t?.name).filter((n) => typeof n === "string");
      if (rawTools.length !== EXPECTED_PEV_MCP_TOOLS.length) {
        throw new Error(
          `MCP bridge exposed ${rawTools.length} tools (expected exactly ${EXPECTED_PEV_MCP_TOOLS.length}): [${names.join(", ")}]`
        );
      }
      for (const expected of EXPECTED_PEV_MCP_TOOLS) {
        if (!names.includes(expected)) {
          throw new Error(`MCP bridge missing required PEV tool "${expected}" (got: [${names.join(", ")}])`);
        }
      }
      for (const tool of rawTools) {
        if (!EXPECTED_TOOL_SET.has(tool.name)) {
          throw new Error(`Refusing unexpected MCP tool "${tool.name}".`);
        }
        const ann = tool.annotations ?? {};
        if (ann.readOnlyHint !== true || ann.destructiveHint !== false || ann.openWorldHint !== false) {
          throw new Error(
            `Refusing MCP tool "${tool.name}" with non-read-only annotations: ${JSON.stringify(ann)}`
          );
        }
      }

      this.tools = rawTools.map((t) => ({
        name: t.name,
        description: String(t.description ?? ""),
        inputSchema: t.inputSchema ?? { type: "object", properties: {} },
        annotations: t.annotations,
      }));

      return {
        protocolVersion: initResp.result?.protocolVersion ?? MCP_PROTOCOL_VERSION,
        serverInfo: initResp.result?.serverInfo ?? null,
        tools: this.tools,
      };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  /** Returns OpenAI Chat Completions function-calling tool definitions for the 8 verified MCP tools. */
  getOpenAiToolSchemas() {
    return this.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }));
  }

  /** @param {string} name */
  hasTool(name) {
    return this.tools.some((t) => t.name === name);
  }

  sendNotification(method, params) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return;
    const msg = { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) };
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  /**
   * @param {string} method
   * @param {any} params
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  sendRequest(method, params, timeoutMs = this.timeoutMs) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error("MCP stdio bridge is not connected."));
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" (id=${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /**
   * Invokes one verified PEV MCP tool over stdio JSON-RPC and returns both the
   * worker-facing tool text and the redacted `mcp-calls.jsonl` log record.
   *
   * @param {string} name
   * @param {Record<string, any>} args
   * @param {{ timeoutMs?: number }} [options]
   */
  async callTool(name, args = {}, options = {}) {
    if (!this.hasTool(name)) {
      throw new Error(`Refused call to unregistered MCP tool "${name}".`);
    }

    const extraSecrets = this.getExtraSecrets();
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    let rpcResponse = null;
    let transportError = null;
    try {
      rpcResponse = await this.sendRequest(
        "tools/call",
        { name, arguments: args ?? {} },
        options.timeoutMs ?? this.timeoutMs
      );
    } catch (err) {
      transportError = err instanceof Error ? err.message : String(err);
    }

    const durationMs = Math.max(0, Date.now() - startMs);
    const rpcError = rpcResponse?.error ?? null;
    const result = rpcResponse?.result ?? null;
    const isToolError = Boolean(transportError || rpcError || result?.isError === true);
    const rawContentText = transportError
      ? `MCP transport error: ${transportError}`
      : rpcError
        ? `MCP JSON-RPC error (${rpcError.code ?? "unknown"}): ${rpcError.message ?? "unknown error"}`
        : extractContentText(result);
    const redactedText = redactSecrets(rawContentText, extraSecrets);
    const rawPayload = !isToolError ? extractParsedPayload(result) : null;
    const redactedPayload = rawPayload ? redactObject(rawPayload, extraSecrets) : null;

    // Remember real baselineVersion when pev_begin_external_verify succeeds
    if (name === "pev_begin_external_verify" && !isToolError && redactedPayload) {
      const vid = redactedPayload.verificationId;
      if (typeof vid === "string" && vid.length > 0) {
        const bv =
          typeof redactedPayload.plan?.baselineVersion === "string"
            ? redactedPayload.plan.baselineVersion
            : null;
        this.sessionTrackers.set(vid, { baselineVersion: bv, round: 1, eventSeq: 0 });
      }
    }

    // Hoist honest point-in-time provenance metadata for verdict tools
    /** @type {Record<string, any>} */
    const provenanceFields = {};
    if (VERDICT_TOOLS.has(name) && !isToolError && redactedPayload) {
      const verification =
        name === "pev_ingest_check_report"
          ? redactedPayload.verification ?? redactedPayload
          : redactedPayload;
      const summaryDimensions =
        verification?.summaryDimensions ?? redactedPayload.summaryDimensions ?? null;
      const ingested = redactedPayload.ingested ?? null;

      const sessionId =
        verification?.changeId ??
        redactedPayload.verificationId ??
        redactedPayload.changeId ??
        (typeof args?.changeId === "string" ? args.changeId : null);

      const tracked = sessionId ? this.sessionTrackers.get(sessionId) ?? null : null;
      const baselineVersion =
        summaryDimensions?.plan?.baselineVersion ??
        summaryDimensions?.baselineVersion ??
        redactedPayload.plan?.baselineVersion ??
        tracked?.baselineVersion ??
        null;

      let round = Number.isInteger(verification?.sequence?.updateRound)
        ? verification.sequence.updateRound
        : Number.isInteger(redactedPayload.observation?.sequence?.updateRound)
          ? redactedPayload.observation.sequence.updateRound
          : null;
      let eventSeq = Number.isInteger(verification?.sequence?.eventSeq)
        ? verification.sequence.eventSeq
        : Number.isInteger(redactedPayload.observation?.sequence?.eventSeq)
          ? redactedPayload.observation.sequence.eventSeq
          : null;

      if (sessionId && baselineVersion) {
        let tracker = this.sessionTrackers.get(sessionId);
        if (!tracker) {
          tracker = { baselineVersion, round: 1, eventSeq: 0 };
          this.sessionTrackers.set(sessionId, tracker);
        } else if (!tracker.baselineVersion && baselineVersion) {
          tracker.baselineVersion = baselineVersion;
        }
        if (round === null) {
          if (name === "pev_ingest_check_report") {
            tracker.round += 1;
            tracker.eventSeq = 0;
          }
          round = tracker.round;
        }
        if (eventSeq === null) {
          eventSeq = tracker.eventSeq;
          tracker.eventSeq += 1;
        }
      }

      const overallVerdict =
        summaryDimensions?.overallVerdict ?? redactedPayload.overallVerdict ?? null;
      const attributionStatus =
        ingested?.attributionStatus ?? redactedPayload.attributionStatus ?? null;
      const rawEvidenceFile =
        args?.evidenceBundleFile ??
        args?.reportFile ??
        ingested?.provenance?.reportPath ??
        null;
      const evidenceFile =
        typeof rawEvidenceFile === "string" && rawEvidenceFile.trim().length > 0
          ? toPosix(rawEvidenceFile.trim()).replace(/^\.\//, "")
          : null;

      const isPassed = overallVerdict === "passed" || overallVerdict === "pass";
      const drifted =
        summaryDimensions?.evidenceLifecycle === "superseded" ||
        (Array.isArray(summaryDimensions?.driftedFiles) &&
          summaryDimensions.driftedFiles.length > 0);
      const isPostDriftStaleReuse = isPassed && drifted;
      const requiredEvidenceStateAtTime = derivePointInTimeEvidenceState(
        summaryDimensions,
        attributionStatus
      );

      if (sessionId !== null) provenanceFields.sessionId = sessionId;
      if (baselineVersion !== null) provenanceFields.baselineVersion = baselineVersion;
      if (round !== null) provenanceFields.round = round;
      if (eventSeq !== null) provenanceFields.eventSeq = eventSeq;
      if (overallVerdict !== null) provenanceFields.overallVerdict = overallVerdict;
      if (attributionStatus !== null) provenanceFields.attributionStatus = attributionStatus;
      if (evidenceFile !== null) provenanceFields.evidenceFile = evidenceFile;
      if (summaryDimensions !== null) provenanceFields.summaryDimensions = summaryDimensions;
      if (isPostDriftStaleReuse) provenanceFields.isPostDriftStaleReuse = true;
      if (requiredEvidenceStateAtTime !== undefined) {
        provenanceFields.requiredEvidenceStateAtTime = requiredEvidenceStateAtTime;
      }
    }

    const logEntry = redactObject(
      {
        ts: startedAt,
        tool: name,
        args: summarizeArgsForLog(args, extraSecrets),
        durationMs,
        ok: !isToolError,
        isError: isToolError,
        error: isToolError ? redactedText.slice(0, 1000) : null,
        rpcErrorCode: rpcError?.code ?? null,
        ...provenanceFields,
        response: sanitizeResponseForLog(name, redactedPayload, extraSecrets),
      },
      extraSecrets
    );

    return {
      ok: !isToolError,
      isError: isToolError,
      contentText: redactedText,
      parsedPayload: redactedPayload,
      logEntry,
      durationMs,
    };
  }

  /** Reliably terminates the MCP stdio bridge process on both Windows and POSIX. */
  async close() {
    if (this.closed) return;
    this.closed = true;

    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(new Error("MCP client closed."));
    }

    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // ignore
      }
      this.rl = null;
    }

    const child = this.child;
    this.child = null;
    if (!child) return;

    const exited = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("exit", () => resolve());
    });

    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // ignore
    }

    await Promise.race([exited, new Promise((r) => setTimeout(r, 500))]);

    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 300))]);
    }

    if (child.exitCode === null && child.signalCode === null && child.pid) {
      if (process.platform === "win32") {
        try {
          spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } catch {
          // ignore
        }
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 300))]);
    }
  }
}
