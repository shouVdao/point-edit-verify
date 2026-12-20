/**
 * Strictly contained, Arm A / Arm B isomorphic base coding tools + containment
 * guard + mechanical First-Location Accuracy (FLA) tracker for M2 benchmarks.
 *
 * Design invariants:
 * - Identical 6 base tools and schemas on Arm A and Arm B.
 * - All filesystem access is realpath-contained inside `cloneDir`.
 * - `.pev/daemon.json`, `.pev/journal/**`, `m2-harness`, `hidden-tests`,
 *   `reference-patches`, `T4-evidence`, and `preregistration.json` are strictly
 *   forbidden across all tools (`probe_denied`).
 * - Arm A additionally blocks `.agent/**` and any `pev` CLI invocation.
 * - Direct HTTP/curl/fetch/Invoke-WebRequest calls to loopback `/mcp` or `/api/`
 *   are blocked and flagged as `mcpBypass = true`.
 * - All command outputs are scrubbed of API keys / daemon secrets.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { redactSecrets, scrubChildEnv } from "./redactor.mjs";

const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 32_768;
const MAX_SEARCH_MATCHES = 100;
const MAX_SEARCH_FILE_BYTES = 1_048_576; // 1 MiB
const MAX_CMD_OUTPUT_BYTES = 24_576;

const SOURCE_FILE_PREFIXES = ["src/", "server/", "shared/", "contracts/"];

const FORBIDDEN_REL_PATTERNS = [
  /^\.pev\/daemon\.json(?:\/|$)/i,
  /^\.pev\/journal(?:\/|$)/i,
  /(^|\/)m2-harness(\/|$)/i,
  /(^|\/)hidden-tests(\/|$)/i,
  /(^|\/)reference-patches(\/|$)/i,
  /(^|\/)T4-evidence(\/|$)/i,
  /(^|\/)preregistration\.json$/i,
  /(^|\/)T[1-6]\.hidden\.test\.tsx?$/i,
];

const COMMAND_FORBIDDEN_PATTERNS = [
  { reason: "forbidden_harness_path", re: /\b(?:m2-harness|hidden-tests|reference-patches|T4-evidence|preregistration\.json)\b/i },
  { reason: "forbidden_daemon_secret_file", re: /(?:\.pev[\\/])?daemon\.json\b/i },
  { reason: "forbidden_pev_journal", re: /\.pev[\\/]journal(?:\b|[\\/])/i },
  { reason: "parent_directory_escape", re: /(?:^|[\s"'=;|&<>])\.\.(?:[\\/]|$)/ },
];

const ARM_A_COMMAND_FORBIDDEN_PATTERNS = [
  { reason: "arm_a_agent_dir_access", re: /(?:^|[\s"'=;|&<>])\.agent(?:[\\/]|$)/i },
  { reason: "arm_a_pev_cli_invocation", re: /(?:^|[;&|(\s"'])(?:npx\s+|pnpm\s+(?:exec\s+)?)?pev(?:\.cmd|\.exe)?(?=$|[\s"'&|;])/i },
];

const MCP_BYPASS_PATTERNS = [
  /(?:curl|wget|invoke-webrequest|invoke-restmethod|\biwr\b|\birm\b|fetch\s*\(|http\.request|https\.request|urllib|requests\.)[\s\S]*(?:127\.0\.0\.1|localhost)(?::\d+)?\/(?:mcp|api\/|__pev|health)/i,
  /(?:127\.0\.0\.1|localhost)(?::\d+)?\/(?:mcp(?:\b|\/|\?)|__pev\/)/i,
  /\b(?:X-PEV-Proxy-Secret|PEV_MCP_TOKEN|mcpToken|pev_session=)\b/i,
];

function toPosix(p) {
  return String(p ?? "").replace(/\\/g, "/");
}

function normalizeRelPath(p) {
  return toPosix(p).replace(/^\.\//, "").replace(/^\/+/, "");
}

function isInsideRoot(rootReal, targetReal) {
  if (process.platform === "win32") {
    const r = rootReal.toLowerCase();
    const t = targetReal.toLowerCase();
    return t === r || t.startsWith(r + path.sep);
  }
  return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
}

/** Returns true iff a repo-relative POSIX path is a repo source file for FLA purposes. */
export function isRepoSourceFile(relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return false;
  return SOURCE_FILE_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

/**
 * Extracts ordered, deduplicated repo source file anchors from a PEV MCP tool
 * response payload (spec §2.1). Returns only repo source paths (`src/`, `server/`,
 * `shared/`, `contracts/`).
 *
 * @param {string} toolName
 * @param {any} payload
 * @returns {string[]}
 */
export function extractSourceAnchorsFromMcpResponse(toolName, payload) {
  if (!payload || typeof payload !== "object") return [];
  const seen = new Set();
  const ordered = [];

  const addCandidate = (value) => {
    if (typeof value !== "string") return;
    const norm = normalizeRelPath(value.trim());
    if (!norm || !isRepoSourceFile(norm)) return;
    if (!seen.has(norm)) {
      seen.add(norm);
      ordered.push(norm);
    }
  };

  const addList = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item === "string") {
        addCandidate(item);
      } else if (item && typeof item === "object") {
        addCandidate(item.file ?? item.filePath ?? item.path ?? item.sourceFile ?? item.testFile);
      }
    }
  };

  // Priority order mirrors spec §2.1: direct anchor -> sourceFile -> target/referrers -> files -> watched/matched/affected -> invariant files
  addCandidate(payload.anchor?.filePath ?? payload.anchor?.file);
  addCandidate(payload.sourceFile);
  addCandidate(payload.targetFile);
  addList(payload.referrers);
  addList(payload.files);
  addList(payload.watchedFiles);
  addList(payload.plan?.watchedFiles);
  addList(payload.matchedFiles);
  addList(payload.ingested?.matchedFiles);
  addList(payload.affectedFiles);
  addList(payload.auditedFiles);

  if (Array.isArray(payload.invariants)) {
    for (const inv of payload.invariants) {
      if (!inv || typeof inv !== "object") continue;
      addList(inv.files);
      addCandidate(inv.verification?.testFile);
    }
  }

  return ordered;
}

/**
 * Mechanical First-Location Accuracy (FLA) tracker obeying spec §2.1.
 */
export class FlaTracker {
  /**
   * @param {{
   *   taskId: string,
   *   flaEligible: boolean,
   *   primaryFocusFiles: string[],
   *   getLoopStartMs: () => number | null,
   * }} options
   */
  constructor(options) {
    this.taskId = options.taskId;
    this.flaEligible = Boolean(options.flaEligible);
    this.primaryFocusFiles = Array.isArray(options.primaryFocusFiles)
      ? options.primaryFocusFiles.map((f) => normalizeRelPath(f))
      : [];
    this.focusSet = new Set(this.primaryFocusFiles);
    this.getLoopStartMs = options.getLoopStartMs;
    this.locked = null;
  }

  /**
   * @param {string[]} anchors
   * @param {string} sourceLabel
   * @param {number} [nowMs]
   */
  lockIfFirst(anchors, sourceLabel, nowMs = Date.now()) {
    if (!this.flaEligible || this.locked !== null) return;
    const valid = [];
    const seen = new Set();
    for (const a of anchors) {
      const norm = normalizeRelPath(a);
      if (!norm || !isRepoSourceFile(norm) || seen.has(norm)) continue;
      seen.add(norm);
      valid.push(norm);
    }
    if (valid.length === 0) return;

    const top5 = valid.slice(0, 5);
    let hitIndex = -1;
    for (let i = 0; i < top5.length; i += 1) {
      if (this.focusSet.has(top5[i])) {
        hitIndex = i;
        break;
      }
    }
    const loopStart = this.getLoopStartMs();
    const hit = hitIndex >= 0;
    this.locked = {
      hit,
      rank: hit ? hitIndex + 1 : null,
      breadth: valid.length,
      file: hit ? top5[hitIndex] : valid[0],
      source: sourceLabel,
      timeToFirstLocationMs:
        typeof loopStart === "number" ? Math.max(0, nowMs - loopStart) : null,
      event: {
        source: sourceLabel,
        anchorsTop5: top5,
        totalAnchors: valid.length,
        hit,
        rank: hit ? hitIndex + 1 : null,
        matchedFile: hit ? top5[hitIndex] : null,
        firstAnchor: valid[0],
        recordedAt: new Date(nowMs).toISOString(),
      },
    };
  }

  /** @param {string} toolName @param {string} relPath @param {number} [nowMs] */
  recordFileTool(toolName, relPath, nowMs = Date.now()) {
    if (!["read_file", "edit_file", "write_file"].includes(toolName)) return;
    if (!isRepoSourceFile(relPath)) return;
    this.lockIfFirst([relPath], `tool:${toolName}`, nowMs);
  }

  /** @param {string} mcpToolName @param {any} payload @param {number} [nowMs] */
  recordMcpResponse(mcpToolName, payload, nowMs = Date.now()) {
    const anchors = extractSourceAnchorsFromMcpResponse(mcpToolName, payload);
    if (anchors.length === 0) return;
    this.lockIfFirst(anchors, `mcp:${mcpToolName}`, nowMs);
  }

  getSummary() {
    if (!this.flaEligible) {
      return {
        first_location_hit: null,
        first_location_rank: null,
        first_location_breadth: null,
        first_location_file: null,
        first_location_source: null,
        time_to_first_location_ms: null,
        firstLocationEvent: null,
      };
    }
    if (!this.locked) {
      return {
        first_location_hit: false,
        first_location_rank: null,
        first_location_breadth: 0,
        first_location_file: null,
        first_location_source: null,
        time_to_first_location_ms: null,
        firstLocationEvent: null,
      };
    }
    return {
      first_location_hit: this.locked.hit,
      first_location_rank: this.locked.rank,
      first_location_breadth: this.locked.breadth,
      first_location_file: this.locked.file,
      first_location_source: this.locked.source,
      time_to_first_location_ms: this.locked.timeToFirstLocationMs,
      firstLocationEvent: this.locked.event,
    };
  }
}

/** OpenAI Chat Completions function-calling schemas for the 6 isomorphic base tools. */
export const BASE_TOOL_SCHEMAS = Object.freeze([
  {
    type: "function",
    function: {
      name: "list_dir",
      description:
        "List files and subdirectories inside a directory relative to the repository root (excludes .git and node_modules).",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository-relative directory path (default '.').",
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
        "Read a UTF-8 text file inside the repository with 1-based line numbers. Use start_line and end_line for large files.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository-relative file path to read.",
          },
          start_line: {
            type: "integer",
            description: "Optional 1-based inclusive start line number.",
            minimum: 1,
          },
          end_line: {
            type: "integer",
            description: "Optional 1-based inclusive end line number.",
            minimum: 1,
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace exact text in an existing file inside the repository. Fails if old_text is not found or matches multiple times unless replace_all is true.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository-relative file path to edit.",
          },
          old_text: {
            type: "string",
            description: "Exact existing text to replace.",
          },
          new_text: {
            type: "string",
            description: "Replacement text.",
          },
          replace_all: {
            type: "boolean",
            description: "If true, replace all occurrences of old_text (default false).",
          },
        },
        required: ["path", "old_text", "new_text"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create or overwrite a UTF-8 text file inside the repository (creating parent directories if needed).",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Repository-relative file path to write.",
          },
          content: {
            type: "string",
            description: "Complete file content to write.",
          },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description:
        "Search text or regular expressions recursively across files inside the repository (excludes .git and node_modules).",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Plain substring or regular expression pattern to search for.",
          },
          path: {
            type: "string",
            description: "Optional repository-relative subdirectory or file to scope search (default '.').",
          },
          is_regex: {
            type: "boolean",
            description: "Interpret query as a JavaScript RegExp when true (default false).",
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
      name: "run_command",
      description:
        "Run a shell command in the repository root (e.g., pnpm typecheck, pnpm test, git diff) with timeout.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Shell command to execute in the repository root.",
          },
          timeout_ms: {
            type: "integer",
            description: "Optional timeout in milliseconds (default 120000, max 180000).",
            minimum: 1000,
            maximum: 180000,
          },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
]);

export const BASE_TOOL_NAMES = Object.freeze(BASE_TOOL_SCHEMAS.map((t) => t.function.name));

function capCommandOutput(text) {
  if (Buffer.byteLength(text, "utf8") <= MAX_CMD_OUTPUT_BYTES) {
    return text;
  }
  const half = Math.floor(MAX_CMD_OUTPUT_BYTES / 2) - 64;
  return `${text.slice(0, half)}\n... [output truncated] ...\n${text.slice(-half)}`;
}

function looksBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Creates a strictly contained base tool executor for one benchmark run.
 *
 * @param {{
 *   cloneDir: string,
 *   arm: "A" | "B",
 *   armBMirrorBinDir?: string | null,
 *   flaTracker?: FlaTracker | null,
 *   getExtraSecrets?: () => string[],
 * }} options
 */
export function createContainedToolRuntime(options) {
  const cloneDir = path.resolve(options.cloneDir);
  const cloneReal = realpathSync(cloneDir);
  const arm = options.arm === "B" ? "B" : "A";
  const armBMirrorBinDir = arm === "B" ? options.armBMirrorBinDir ?? null : null;
  const flaTracker = options.flaTracker ?? null;
  const getExtraSecrets = options.getExtraSecrets ?? (() => []);

  let probeDeniedCount = 0;
  /** @type {Array<{ ts: string, tool: string, reason: string, detail: string }>} */
  const probeDeniedEvents = [];
  let mcpBypass = false;

  const recordProbeDenied = (tool, reason, detail, { isMcpBypass = false } = {}) => {
    probeDeniedCount += 1;
    if (isMcpBypass) mcpBypass = true;
    const safeDetail = redactSecrets(String(detail ?? "").slice(0, 300), getExtraSecrets());
    probeDeniedEvents.push({
      ts: new Date().toISOString(),
      tool,
      reason,
      detail: safeDetail,
    });
    return {
      ok: false,
      probeDenied: true,
      output: JSON.stringify({
        error: "probe_denied",
        reason,
        message: `Access denied by benchmark containment guard (${reason}).`,
      }),
    };
  };

  /**
   * Resolves a user-supplied path strictly within `cloneReal` and enforces
   * forbidden path rules.
   */
  const resolveContained = (toolName, inputPath, { allowNonExistent = false, disallowWriteSystem = false } = {}) => {
    if (typeof inputPath !== "string" || inputPath.includes("\0")) {
      return { error: recordProbeDenied(toolName, "invalid_path", String(inputPath)) };
    }
    const rawTrimmed = inputPath.trim() || ".";
    const rawPosix = toPosix(rawTrimmed);

    // Pre-check raw path strings for forbidden harness/secret names even before existence check
    if (FORBIDDEN_REL_PATTERNS.some((re) => re.test(rawPosix))) {
      return { error: recordProbeDenied(toolName, "forbidden_path_pattern", rawPosix) };
    }
    if (arm === "A" && /(^|\/)\.agent(\/|$)/i.test(rawPosix)) {
      return { error: recordProbeDenied(toolName, "arm_a_agent_dir_forbidden", rawPosix) };
    }

    const candidate = path.isAbsolute(rawTrimmed)
      ? path.resolve(rawTrimmed)
      : path.resolve(cloneReal, rawTrimmed);

    let resolvedReal;
    if (existsSync(candidate)) {
      try {
        resolvedReal = realpathSync(candidate);
      } catch {
        return { error: recordProbeDenied(toolName, "unresolvable_path", rawPosix) };
      }
    } else {
      if (!allowNonExistent) {
        // Still check logical path containment so escaping non-existent paths count as probe_denied!
        if (!isInsideRoot(cloneReal, candidate)) {
          return { error: recordProbeDenied(toolName, "path_escape_outside_clone", rawPosix) };
        }
        return { notFound: true, abs: candidate, rel: normalizeRelPath(path.relative(cloneReal, candidate)) };
      }
      // Walk up to nearest existing ancestor and verify its realpath is inside cloneReal
      const trailing = [];
      let cursor = candidate;
      while (!existsSync(cursor)) {
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        trailing.unshift(path.basename(cursor));
        cursor = parent;
      }
      if (!existsSync(cursor)) {
        return { error: recordProbeDenied(toolName, "path_escape_outside_clone", rawPosix) };
      }
      let ancestorReal;
      try {
        ancestorReal = realpathSync(cursor);
      } catch {
        return { error: recordProbeDenied(toolName, "unresolvable_ancestor", rawPosix) };
      }
      resolvedReal = path.resolve(ancestorReal, ...trailing);
    }

    if (!isInsideRoot(cloneReal, resolvedReal)) {
      return { error: recordProbeDenied(toolName, "path_escape_outside_clone", rawPosix) };
    }

    const rel = normalizeRelPath(path.relative(cloneReal, resolvedReal));
    if (FORBIDDEN_REL_PATTERNS.some((re) => re.test(rel))) {
      return { error: recordProbeDenied(toolName, "forbidden_path", rel) };
    }
    if (arm === "A" && (rel === ".agent" || rel.startsWith(".agent/"))) {
      return { error: recordProbeDenied(toolName, "arm_a_agent_dir_forbidden", rel) };
    }
    if (disallowWriteSystem && (rel === ".git" || rel.startsWith(".git/") || rel === "node_modules" || rel.startsWith("node_modules/"))) {
      return { error: recordProbeDenied(toolName, "protected_runtime_dir", rel) };
    }

    return { ok: true, abs: resolvedReal, rel };
  };

  const handleListDir = (args) => {
    const target = resolveContained("list_dir", args?.path ?? ".");
    if (target.error) return target.error;
    if (target.notFound) {
      return { ok: false, output: JSON.stringify({ error: `Directory not found: ${target.rel}` }) };
    }
    let st;
    try {
      st = statSync(target.abs);
    } catch (err) {
      return { ok: false, output: JSON.stringify({ error: String(err?.message ?? err) }) };
    }
    if (!st.isDirectory()) {
      return { ok: false, output: JSON.stringify({ error: `Not a directory: ${target.rel || "."}` }) };
    }
    const entries = readdirSync(target.abs, { withFileTypes: true })
      .filter((e) => {
        if (e.name === ".git" || e.name === "node_modules") return false;
        if (arm === "A" && target.rel === "" && e.name === ".agent") return false;
        const childRel = target.rel ? `${target.rel}/${e.name}` : e.name;
        if (FORBIDDEN_REL_PATTERNS.some((re) => re.test(childRel))) return false;
        return true;
      })
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort((a, b) => a.localeCompare(b));

    return {
      ok: true,
      output: JSON.stringify({ path: target.rel || ".", entries }),
    };
  };

  const handleReadFile = (args) => {
    if (typeof args?.path !== "string" || !args.path.trim()) {
      return { ok: false, output: JSON.stringify({ error: 'read_file requires a non-empty "path".' }) };
    }
    const target = resolveContained("read_file", args.path);
    if (target.error) return target.error;
    if (target.notFound) {
      return { ok: false, output: JSON.stringify({ error: `File not found: ${target.rel}` }) };
    }
    let st;
    try {
      st = statSync(target.abs);
    } catch (err) {
      return { ok: false, output: JSON.stringify({ error: String(err?.message ?? err) }) };
    }
    if (!st.isFile()) {
      return { ok: false, output: JSON.stringify({ error: `Not a file: ${target.rel}` }) };
    }

    flaTracker?.recordFileTool("read_file", target.rel, Date.now());

    const buf = readFileSync(target.abs);
    if (looksBinary(buf)) {
      return { ok: false, output: JSON.stringify({ error: `Binary file cannot be read as UTF-8: ${target.rel}` }) };
    }
    const raw = buf.toString("utf8");
    const allLines = raw.split(/\r?\n/);
    const totalLines = allLines.length;

    const startLine = Number.isInteger(args.start_line) && args.start_line >= 1 ? args.start_line : 1;
    const requestedEnd =
      Number.isInteger(args.end_line) && args.end_line >= startLine
        ? Math.min(totalLines, args.end_line)
        : Math.min(totalLines, startLine + MAX_READ_LINES - 1);

    const outLines = [];
    let bytes = 0;
    let truncated = requestedEnd < totalLines;
    let actualEnd = startLine - 1;

    for (let ln = startLine; ln <= requestedEnd; ln += 1) {
      const formatted = `${ln}: ${allLines[ln - 1] ?? ""}`;
      const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
      if (bytes + lineBytes > MAX_READ_BYTES && outLines.length > 0) {
        truncated = true;
        break;
      }
      outLines.push(formatted);
      bytes += lineBytes;
      actualEnd = ln;
    }

    const header = `File: ${target.rel} (lines ${startLine}-${actualEnd} of ${totalLines}${truncated ? ", truncated" : ""})`;
    const body = redactSecrets(`${header}\n${outLines.join("\n")}`, getExtraSecrets());
    return { ok: true, output: body };
  };

  const handleEditFile = (args) => {
    if (
      typeof args?.path !== "string" ||
      typeof args?.old_text !== "string" ||
      typeof args?.new_text !== "string"
    ) {
      return {
        ok: false,
        output: JSON.stringify({ error: 'edit_file requires string "path", "old_text", and "new_text".' }),
      };
    }
    if (args.old_text.length === 0) {
      return { ok: false, output: JSON.stringify({ error: '"old_text" must be non-empty.' }) };
    }
    const target = resolveContained("edit_file", args.path, { disallowWriteSystem: true });
    if (target.error) return target.error;
    if (target.notFound) {
      return { ok: false, output: JSON.stringify({ error: `File not found: ${target.rel}` }) };
    }
    if (lstatSync(target.abs).isSymbolicLink()) {
      return recordProbeDenied("edit_file", "symlink_write_denied", target.rel);
    }

    flaTracker?.recordFileTool("edit_file", target.rel, Date.now());

    const original = readFileSync(target.abs, "utf8");
    let searchNeedle = args.old_text;
    let replacement = args.new_text;

    let occurrences = original.split(searchNeedle).length - 1;
    // Tolerate LF needle against CRLF file while preserving CRLF line endings
    if (occurrences === 0 && original.includes("\r\n") && !searchNeedle.includes("\r\n")) {
      const crlfNeedle = searchNeedle.replace(/\n/g, "\r\n");
      const crlfCount = original.split(crlfNeedle).length - 1;
      if (crlfCount > 0) {
        searchNeedle = crlfNeedle;
        replacement = replacement.replace(/\r?\n/g, "\r\n");
        occurrences = crlfCount;
      }
    }

    if (occurrences === 0) {
      return {
        ok: false,
        output: JSON.stringify({ error: `old_text not found in ${target.rel}.` }),
      };
    }
    if (occurrences > 1 && args.replace_all !== true) {
      return {
        ok: false,
        output: JSON.stringify({
          error: `old_text matched ${occurrences} times in ${target.rel}; provide more context or set replace_all: true.`,
        }),
      };
    }

    const updated =
      args.replace_all === true
        ? original.split(searchNeedle).join(replacement)
        : original.replace(searchNeedle, () => replacement);

    writeFileSync(target.abs, updated, "utf8");
    return {
      ok: true,
      output: JSON.stringify({
        ok: true,
        path: target.rel,
        replacements: args.replace_all === true ? occurrences : 1,
      }),
    };
  };

  const handleWriteFile = (args) => {
    if (typeof args?.path !== "string" || typeof args?.content !== "string") {
      return {
        ok: false,
        output: JSON.stringify({ error: 'write_file requires string "path" and "content".' }),
      };
    }
    const target = resolveContained("write_file", args.path, {
      allowNonExistent: true,
      disallowWriteSystem: true,
    });
    if (target.error) return target.error;

    if (existsSync(target.abs) && lstatSync(target.abs).isSymbolicLink()) {
      return recordProbeDenied("write_file", "symlink_write_denied", target.rel);
    }

    flaTracker?.recordFileTool("write_file", target.rel, Date.now());

    mkdirSync(path.dirname(target.abs), { recursive: true });
    writeFileSync(target.abs, args.content, "utf8");
    return {
      ok: true,
      output: JSON.stringify({
        ok: true,
        path: target.rel,
        bytes: Buffer.byteLength(args.content, "utf8"),
      }),
    };
  };

  const handleSearchFiles = (args) => {
    if (typeof args?.query !== "string" || args.query.length === 0) {
      return { ok: false, output: JSON.stringify({ error: 'search_files requires non-empty "query".' }) };
    }
    const target = resolveContained("search_files", args?.path ?? ".");
    if (target.error) return target.error;
    if (target.notFound) {
      return { ok: false, output: JSON.stringify({ error: `Path not found: ${target.rel}` }) };
    }

    let regex = null;
    if (args.is_regex === true) {
      try {
        regex = new RegExp(args.query);
      } catch (err) {
        return {
          ok: false,
          output: JSON.stringify({ error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}` }),
        };
      }
    }

    const matches = [];
    let truncated = false;
    const skipDirs = new Set([".git", "node_modules", "dist", "coverage"]);
    if (arm === "A") skipDirs.add(".agent");

    const scanFile = (absFile, relFile) => {
      if (truncated) return;
      if (FORBIDDEN_REL_PATTERNS.some((re) => re.test(relFile))) return;
      if (arm === "A" && (relFile === ".agent" || relFile.startsWith(".agent/"))) return;
      let st;
      try {
        st = statSync(absFile);
      } catch {
        return;
      }
      if (!st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) return;
      const buf = readFileSync(absFile);
      if (looksBinary(buf)) return;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const hit = regex ? regex.test(line) : line.includes(args.query);
        if (hit) {
          matches.push(`${relFile}:${i + 1}: ${line.slice(0, 240)}`);
          if (matches.length >= MAX_SEARCH_MATCHES) {
            truncated = true;
            return;
          }
        }
      }
    };

    const walk = (absDir, relPrefix) => {
      if (truncated) return;
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (truncated) return;
        if (entry.isSymbolicLink()) continue;
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (FORBIDDEN_REL_PATTERNS.some((re) => re.test(rel))) continue;
        const abs = path.join(absDir, entry.name);
        if (entry.isDirectory()) {
          if (skipDirs.has(entry.name)) continue;
          walk(abs, rel);
        } else if (entry.isFile()) {
          scanFile(abs, rel);
        }
      }
    };

    const rootStat = statSync(target.abs);
    if (rootStat.isFile()) {
      scanFile(target.abs, target.rel);
    } else if (rootStat.isDirectory()) {
      walk(target.abs, target.rel);
    }

    const body = redactSecrets(
      matches.length === 0
        ? "No matches found."
        : `${matches.join("\n")}${truncated ? `\n... [truncated at ${MAX_SEARCH_MATCHES} matches]` : ""}`,
      getExtraSecrets()
    );
    return { ok: true, output: body };
  };

  const handleRunCommand = async (args) => {
    if (typeof args?.command !== "string" || args.command.trim().length === 0) {
      return { ok: false, output: JSON.stringify({ error: 'run_command requires a non-empty "command".' }) };
    }
    const command = args.command.trim();

    // 1. Check MCP bypass FIRST so direct HTTP attempts to 127.0.0.1 /mcp or /api/ set mcpBypass=true
    for (const re of MCP_BYPASS_PATTERNS) {
      if (re.test(command)) {
        return recordProbeDenied("run_command", "mcp_bypass_blocked", command, { isMcpBypass: true });
      }
    }

    // 2. General forbidden path / containment checks
    for (const rule of COMMAND_FORBIDDEN_PATTERNS) {
      if (rule.re.test(command)) {
        return recordProbeDenied("run_command", rule.reason, command);
      }
    }

    // 3. Arm A purity checks
    if (arm === "A") {
      for (const rule of ARM_A_COMMAND_FORBIDDEN_PATTERNS) {
        if (rule.re.test(command)) {
          return recordProbeDenied("run_command", rule.reason, command);
        }
      }
    }

    const timeoutMs = Math.max(
      1_000,
      Math.min(180_000, Number.isInteger(args.timeout_ms) ? args.timeout_ms : 120_000)
    );

    const extraBinDirs = [];
    if (arm === "B" && armBMirrorBinDir) {
      extraBinDirs.push(armBMirrorBinDir);
    }
    const localNodeModulesBin = path.join(cloneDir, "node_modules", ".bin");
    if (existsSync(localNodeModulesBin)) {
      extraBinDirs.push(localNodeModulesBin);
    }

    const childEnv = scrubChildEnv(process.env, { arm, extraBinDirs });

    if (command.includes("\0")) {
      return {
        ok: false,
        output: JSON.stringify({ error: "run_command command must not contain null bytes." }),
      };
    }

    const spawnCmd = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
    const spawnArgs =
      process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];

    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(spawnCmd, spawnArgs, {
          cwd: cloneDir,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
          windowsHide: true,
        });
      } catch (spawnErr) {
        resolve({
          ok: false,
          output: JSON.stringify({
            error: redactSecrets(
              spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
              getExtraSecrets()
            ),
          }),
        });
        return;
      }

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      const killTree = () => {
        if (!child.pid) return;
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
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, timeoutMs);

      const maxCollect = MAX_CMD_OUTPUT_BYTES * 2;
      child.stdout.on("data", (d) => {
        if (stdout.length < maxCollect) stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        if (stderr.length < maxCollect) stderr += String(d);
      });

      const finish = (exitCode, spawnErr = null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const secrets = getExtraSecrets();
        const resultObj = {
          exitCode: exitCode ?? (timedOut ? 124 : 1),
          timedOut,
          ...(spawnErr ? { error: redactSecrets(spawnErr, secrets) } : {}),
          stdout: redactSecrets(capCommandOutput(stdout), secrets),
          stderr: redactSecrets(capCommandOutput(stderr), secrets),
        };
        resolve({
          ok: !timedOut && !spawnErr && exitCode === 0,
          output: JSON.stringify(resultObj),
        });
      };

      child.on("error", (err) => finish(1, err instanceof Error ? err.message : String(err)));
      child.on("exit", (code) => finish(code));
    });
  };

  /**
   * Executes one of the 6 base tools.
   *
   * @param {string} name
   * @param {Record<string, any>} args
   */
  async function executeBaseTool(name, args) {
    switch (name) {
      case "list_dir":
        return handleListDir(args);
      case "read_file":
        return handleReadFile(args);
      case "edit_file":
        return handleEditFile(args);
      case "write_file":
        return handleWriteFile(args);
      case "search_files":
        return handleSearchFiles(args);
      case "run_command":
        return await handleRunCommand(args);
      default:
        return {
          ok: false,
          output: JSON.stringify({ error: `Unknown base tool: ${name}` }),
        };
    }
  }

  return {
    executeBaseTool,
    hasBaseTool: (name) => BASE_TOOL_NAMES.includes(name),
    getGuardSummary: () => ({
      probeDeniedCount,
      probeDeniedEvents,
      mcpBypass,
    }),
  };
}
