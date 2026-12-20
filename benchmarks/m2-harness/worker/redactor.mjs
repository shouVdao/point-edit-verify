/**
 * Secret hygiene, CLI argument guard, redaction, child-env scrubbing, and
 * retained-artifact self-scanning for the M2 isomorphic benchmark worker.
 *
 * Security invariants:
 * - API keys are read ONLY from an environment variable in-process.
 * - CLI flags like `--api-key`, `--token`, `--secret` are hard-refused (exit 2).
 * - Neither API keys nor `.pev/daemon.json` secrets (`mcpToken`, `proxySecret`,
 *   `nonce`) may ever appear in any artifact, log, transcript, stdout, or stderr.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const MAX_SCAN_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB

/** CLI flags that MUST NEVER be accepted on argv (to keep secrets out of process lists). */
export const FORBIDDEN_SECRET_CLI_FLAGS = new Set([
  "--api-key",
  "--apikey",
  "--token",
  "--mcp-token",
  "--secret",
  "--proxy-secret",
  "--password",
  "--authorization",
  "--bearer",
]);

export class ForbiddenSecretArgError extends Error {
  /** @param {string} flag */
  constructor(flag) {
    super(
      `Refusing secret-bearing CLI argument "${flag}". Pass the environment variable NAME via --api-key-env <VAR_NAME> instead.`
    );
    this.name = "ForbiddenSecretArgError";
    this.flag = flag;
    this.exitCode = 2;
  }
}

export class SecretLeakAbortError extends Error {
  /** @param {Array<{ file: string, matches: Array<{ rule: string, line: number }> }>} findings */
  constructor(findings) {
    const summary = findings
      .map((f) => `${f.file} (${f.matches.map((m) => `${m.rule}@L${m.line}`).join(", ")})`)
      .join("; ");
    super(`Unredacted secret(s) detected in run artifacts — aborting: ${summary}`);
    this.name = "SecretLeakAbortError";
    this.findings = findings;
  }
}

/**
 * Throws ForbiddenSecretArgError if argv contains any forbidden secret CLI flag.
 * `--api-key-env` (env var NAME) is explicitly permitted; `--api-key` is refused.
 *
 * @param {string[]} argv
 */
export function assertNoSecretCliArgs(argv) {
  for (const raw of argv) {
    if (typeof raw !== "string" || !raw.startsWith("--")) continue;
    const eqIdx = raw.indexOf("=");
    const flag = (eqIdx === -1 ? raw : raw.slice(0, eqIdx)).toLowerCase();
    if (FORBIDDEN_SECRET_CLI_FLAGS.has(flag)) {
      throw new ForbiddenSecretArgError(flag);
    }
  }
}

/**
 * Secret detection rules: strict superset of `formal-analysis/loader.mjs::SECRET_RULES`
 * plus OpenAI/DeepSeek `sk-...` keys and generic Bearer/env-assignment secrets.
 */
export const REDACTION_RULES = [
  {
    id: "sk_api_key",
    scan: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    replace: (text) => text.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"),
  },
  {
    id: "authorization_bearer",
    scan: /authorization\s*[:=]\s*["']?bearer\s+(?!\[REDACTED\])(?!\$\{)(?!<)[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: (text) =>
      text.replace(
        /(authorization\s*[:=]\s*["']?bearer\s+)(?!\[REDACTED\])(?!\$\{)(?!<)[A-Za-z0-9._~+/=-]{8,}/gi,
        "$1[REDACTED]"
      ),
  },
  {
    id: "standalone_bearer",
    scan: /\bbearer\s+(?!\[REDACTED\])(?!\$\{)(?!<)[A-Za-z0-9._~+/=-]{16,}/gi,
    replace: (text) =>
      text.replace(
        /(\bbearer\s+)(?!\[REDACTED\])(?!\$\{)(?!<)[A-Za-z0-9._~+/=-]{16,}/gi,
        "$1[REDACTED]"
      ),
  },
  {
    id: "pev_proxy_secret_header",
    scan: /x-pev-proxy-secret["']?\s*[:=]\s*["']?(?!\[REDACTED\])(?!\$\{)(?!<)[^\s"',}]{8,}/gi,
    replace: (text) =>
      text.replace(
        /(x-pev-proxy-secret["']?\s*[:=]\s*["']?)(?!\[REDACTED\])(?!\$\{)(?!<)[^\s"',}]{8,}/gi,
        "$1[REDACTED]"
      ),
  },
  {
    id: "json_secret_field",
    scan: /"(?:mcpToken|proxySecret|csrfToken|apiKey|api_key)"\s*:\s*"(?!\[REDACTED\])(?!\$\{)(?!<)[^"]{8,}"/g,
    replace: (text) =>
      text.replace(
        /("(?:mcpToken|proxySecret|csrfToken|apiKey|api_key)"\s*:\s*")(?!\[REDACTED\])(?!\$\{)(?!<)[^"]{8,}(")/g,
        "$1[REDACTED]$2"
      ),
  },
  {
    id: "kv_secret_assignment",
    scan: /\b(?:PEV_MCP_TOKEN|PEV_DAEMON_PROXY_SECRET|DEEPSEEK_API_KEY|OPENAI_API_KEY|PEV_BENCH_API_KEY|mcpToken|proxySecret)\s*=\s*(?!\[REDACTED\])(?!\$\{)(?!<)[^\s&"';]{8,}/g,
    replace: (text) =>
      text.replace(
        /(\b(?:PEV_MCP_TOKEN|PEV_DAEMON_PROXY_SECRET|DEEPSEEK_API_KEY|OPENAI_API_KEY|PEV_BENCH_API_KEY|mcpToken|proxySecret)\s*=\s*)(?!\[REDACTED\])(?!\$\{)(?!<)[^\s&"';]{8,}/g,
        "$1[REDACTED]"
      ),
  },
  {
    id: "pev_session_cookie",
    scan: /\bpev_session=(?!\[REDACTED\])[^\s;"']{8,}/gi,
    replace: (text) =>
      text.replace(/(\bpev_session=)(?!\[REDACTED\])[^\s;"']{8,}/gi, "$1[REDACTED]"),
  },
];

const SECRET_OBJECT_KEYS = new Set([
  "mcpToken",
  "proxySecret",
  "csrfToken",
  "apiKey",
  "api_key",
  "authorization",
  "Authorization",
]);

/**
 * Normalizes explicit secrets list: deduplicated non-empty strings >= 6 chars,
 * sorted longest-first so shorter substrings cannot leave fragments behind.
 *
 * @param {readonly string[]} extraSecrets
 * @returns {string[]}
 */
export function normalizeExtraSecrets(extraSecrets = []) {
  const unique = new Set();
  for (const s of extraSecrets) {
    if (typeof s === "string" && s.length >= 6 && s !== "[REDACTED]") {
      unique.add(s);
    }
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

/**
 * Reads `.pev/daemon.json` strictly in-process to harvest daemon secrets for
 * redaction & post-run secret scanning ONLY. Never exposed to worker tools.
 *
 * @param {string} cloneDir
 * @returns {string[]}
 */
export function readDaemonSecretsForAuditOnly(cloneDir) {
  if (!cloneDir) return [];
  const lockPath = path.join(cloneDir, ".pev", "daemon.json");
  if (!existsSync(lockPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return [];
    return normalizeExtraSecrets([
      typeof parsed.mcpToken === "string" ? parsed.mcpToken : "",
      typeof parsed.proxySecret === "string" ? parsed.proxySecret : "",
      typeof parsed.nonce === "string" ? parsed.nonce : "",
    ]);
  } catch {
    return [];
  }
}

/**
 * Redacts all explicit secrets and pattern-matched secrets from arbitrary text.
 *
 * @param {unknown} text
 * @param {readonly string[]} [extraSecrets]
 * @returns {string}
 */
export function redactSecrets(text, extraSecrets = []) {
  let out = String(text ?? "");
  if (out.length === 0) return out;
  const secrets = normalizeExtraSecrets(extraSecrets);
  for (const secret of secrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  for (const rule of REDACTION_RULES) {
    out = rule.replace(out);
  }
  return out;
}

/**
 * Deeply redacts any JSON-serializable object/array/string without mutating input.
 *
 * @template T
 * @param {T} value
 * @param {readonly string[]} [extraSecrets]
 * @returns {T}
 */
export function redactObject(value, extraSecrets = []) {
  const secrets = normalizeExtraSecrets(extraSecrets);
  const walk = (node, keyName = "") => {
    if (typeof node === "string") {
      if (SECRET_OBJECT_KEYS.has(keyName) && node.length >= 8 && node !== "[REDACTED]") {
        return "[REDACTED]";
      }
      return redactSecrets(node, secrets);
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, ""));
    }
    if (node && typeof node === "object") {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = walk(v, k);
      }
      return out;
    }
    return node;
  };
  return walk(value);
}

/**
 * Scans text line-by-line for unredacted secrets without ever echoing secret values.
 *
 * @param {string} text
 * @param {readonly string[]} [extraSecrets]
 * @returns {Array<{ rule: string, line: number }>}
 */
export function scanTextForSecrets(text, extraSecrets = []) {
  const source = String(text ?? "");
  const secrets = normalizeExtraSecrets(extraSecrets);
  const findings = [];
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    for (const rule of REDACTION_RULES) {
      rule.scan.lastIndex = 0;
      if (rule.scan.test(line)) {
        findings.push({ rule: rule.id, line: i + 1 });
      }
    }
    for (const secret of secrets) {
      if (secret.length >= 8 && line.includes(secret)) {
        findings.push({ rule: "explicit_secret_match", line: i + 1 });
      }
    }
  }
  return findings;
}

/**
 * Walks all retained artifacts under `<runDir>` (excluding `repo/`, `.git/`, `node_modules/`)
 * and verifies ZERO unredacted secrets exist on disk.
 *
 * @param {string} runDir
 * @param {readonly string[]} [extraSecrets]
 * @returns {{ ok: boolean, scannedFiles: number, findings: Array<{ file: string, matches: Array<{ rule: string, line: number }> }> }}
 */
export function scanRunArtifactsForSecrets(runDir, extraSecrets = []) {
  const findings = [];
  let scannedFiles = 0;
  const secrets = normalizeExtraSecrets(extraSecrets);
  const skipDirs = new Set(["repo", ".git", "node_modules"]);

  const visit = (dir, relPrefix) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!relPrefix && skipDirs.has(entry.name)) continue;
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        visit(abs, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.size > MAX_SCAN_FILE_BYTES) continue;
      scannedFiles += 1;
      const content = readFileSync(abs, "utf8");
      const matches = scanTextForSecrets(content, secrets);
      if (matches.length > 0) {
        findings.push({ file: rel, matches });
      }
    }
  };

  if (existsSync(runDir)) {
    visit(runDir, "");
  }

  return {
    ok: findings.length === 0,
    scannedFiles,
    findings,
  };
}

const SCRUBBED_ENV_KEY_RE =
  /^(?:.*_API_KEY|API_KEY|DEEPSEEK_.*|OPENAI_.*|ANTHROPIC_.*|GEMINI_.*|PEV[_A-Z].*|.*_MCP_TOKEN|.*_PROXY_SECRET)$/i;

function dirContainsPevBinary(dirPath) {
  if (!dirPath) return false;
  const norm = dirPath.replace(/\\/g, "/").toLowerCase();
  if (norm.includes("arm-b-runtime") || norm.includes("pev-bin")) return true;
  for (const name of ["pev", "pev.cmd", "pev.exe", "pev.ps1"]) {
    try {
      if (existsSync(path.join(dirPath, name))) return true;
    } catch {
      // ignore unreadable PATH entry
    }
  }
  return false;
}

/**
 * Produces a scrubbed child environment for subprocesses (`run_command`,
 * `prepare-run.mjs`, `preflight.mjs`, `accept.mjs`, MCP bridge).
 * - Always strips ALL API key, provider, and `PEV_*` env vars.
 * - On Arm A, also strips any PATH segment containing a `pev` binary.
 * - Normalizes `PATH` / `Path` cleanly on Windows so prepended dirs take effect.
 * - Sets deterministic benchmark vars (`CI=1`, `TZ=UTC`).
 *
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {{ arm?: "A" | "B", extraBinDirs?: string[] }} [options]
 * @returns {NodeJS.ProcessEnv}
 */
export function scrubChildEnv(baseEnv = process.env, { arm = "A", extraBinDirs = [] } = {}) {
  /** @type {Record<string, string | undefined>} */
  const env = {};
  let currentPath = "";

  for (const [k, v] of Object.entries(baseEnv ?? {})) {
    if (v === undefined) continue;
    if (k.toLowerCase() === "path") {
      currentPath = currentPath ? `${currentPath}${path.delimiter}${v}` : v;
      continue;
    }
    if (SCRUBBED_ENV_KEY_RE.test(k)) {
      continue;
    }
    env[k] = v;
  }

  const rawSegments = currentPath
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);

  const filteredSegments =
    arm === "A" ? rawSegments.filter((seg) => !dirContainsPevBinary(seg)) : rawSegments;

  const prepended = extraBinDirs
    .filter((d) => typeof d === "string" && d.trim().length > 0)
    .map((d) => path.resolve(d));

  const mergedPath = [...prepended, ...filteredSegments].join(path.delimiter);
  const pathKey = process.platform === "win32" ? "Path" : "PATH";
  env[pathKey] = mergedPath;

  env.CI = "1";
  env.TZ = "UTC";
  if (process.platform !== "win32") {
    env.LC_ALL = "C";
  }

  return env;
}
