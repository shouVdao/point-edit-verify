#!/usr/bin/env node
/**
 * Arm B isolated runtime session manager for PEV v0.3 M2 benchmarks.
 *
 * Manages a per-run Arm B runtime for a prepared worker clone (`<runDir>/repo`):
 *   - `headless` mode (T2, T3, T4, T6): spawns isolated `pev dev --headless` from
 *     the commit-pinned Arm B mirror and waits for `.pev/daemon.json` + `/health`.
 *   - `browser` mode (T1, T5): allocates a dynamic free loopback Vite port, spawns
 *     non-headless `pev dev`, waits for Vite + daemon `/health`, launches real
 *     headless Chromium via `playwright-core`, opens `<viteOrigin><route>` (default
 *     `/checkout`), and waits for `<pev-overlay-root>` + `connectedTabs >= 1`.
 *
 * Security invariants:
 *   - NEVER prints, returns, or writes `mcpToken`, `proxySecret`, `nonce`, Cookie,
 *     CSRF, or `*_API_KEY` values to stdout, stderr, logs, or ready files.
 *   - Passes a scrubbed environment to all child processes.
 *   - Guarantees clean process-tree shutdown with zero orphan processes.
 *
 * Standalone CLI usage:
 *   node benchmarks/m2-harness/runtime/arm-b-session.mjs \
 *     --clone <dir> --mirror <mirrorDir> [--mode headless|browser] \
 *     [--route /checkout] [--ready-file <path>] [--timeout-ms 45000]
 */
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  HARNESS_DIR,
  REPO_ROOT,
  readJsonSafe,
  stamp,
  toPosix,
  writeJsonAtomic,
} from "../acceptance/lib.mjs";

const DEFAULT_ENABLE_MODES = Object.freeze([
  "headless_context",
  "contract_and_test_evidence",
]);
const DEFAULT_ROUTE = "/checkout";
const DEFAULT_TIMEOUT_MS = 45_000;
const POLL_INTERVAL_MS = 150;
const MAX_LOG_LINES = 200;
const MAX_LINE_CHARS = 1000;

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g;

const DETECTED_VITE_PORT_RE =
  /\[pev\]\s+Detected Vite server on port\s+(\d{1,5})\b/i;

const VITE_LOCAL_URL_PORT_RE =
  /Local:\s+https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})\b/i;

const SENSITIVE_ENV_KEY_RE =
  /(?:^PEV_|API[_-]?KEY|ACCESS[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY|CREDENTIAL|AUTH(?:ORIZATION)?|COOKIE|CSRF)/i;

const API_KEY_PATTERN_RE = /\bsk-[A-Za-z0-9_-]{16,}\b/g;

const SECRET_TEXT_RULES = [
  {
    regex: /authorization\s*[:=]\s*["']?bearer\s+[^\s"',}]+/gi,
    replacement: "Authorization: Bearer [REDACTED]",
  },
  {
    regex: /x-pev-proxy-secret["']?\s*[:=]\s*["']?[^\s"',}]+/gi,
    replacement: "X-PEV-Proxy-Secret: [REDACTED]",
  },
  {
    regex: /x-pev-csrf["']?\s*[:=]\s*["']?[^\s"',}]+/gi,
    replacement: "X-PEV-CSRF: [REDACTED]",
  },
  {
    regex: /\b(?:set-cookie|cookie)\s*[:=]\s*[^\r\n]+/gi,
    replacement: "Cookie: [REDACTED]",
  },
  {
    regex: /\bpev_session=[^\s;"']+/gi,
    replacement: "pev_session=[REDACTED]",
  },
  {
    regex: /"(mcpToken|proxySecret|csrfToken|nonce)"\s*:\s*"[^"]*"/g,
    replacement: '"$1":"[REDACTED]"',
  },
  {
    regex:
      /\b(PEV_MCP_TOKEN|PEV_DAEMON_PROXY_SECRET|PEV_DAEMON_NONCE|mcpToken|proxySecret|csrfToken)\s*=\s*[^\s&"';]+/g,
    replacement: "$1=[REDACTED]",
  },
  {
    regex: API_KEY_PATTERN_RE,
    replacement: "[REDACTED_API_KEY]",
  },
];

const HELP = `arm-b-session.mjs — manage an isolated Arm B PEV runtime session

Usage:
  node benchmarks/m2-harness/runtime/arm-b-session.mjs \\
    --clone <dir> --mirror <mirrorDir> [options]

Options:
  --clone <dir>                 Prepared Arm B worker clone directory (required)
  --mirror <mirrorDir>          Built Arm B runtime mirror directory (required)
  --mode <headless|browser>     Session mode (default: headless)
  --route <path>                Browser route in browser mode (default: /checkout)
  --ready-file <path>           Atomically write sanitized ready JSON when live
  --timeout-ms <ms>             Startup timeout in milliseconds (default: 45000)
  --vite-port <port>            Optional explicit Vite port (default: dynamic free port)
  --browser-executable <path>   Optional explicit Chrome/Edge/Chromium path
  --help                        Show this help
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function normalizeFsPath(p) {
  let resolved = path.resolve(String(p));
  try {
    resolved = realpathSync.native
      ? realpathSync.native(resolved)
      : realpathSync(resolved);
  } catch {
    // Keep path.resolve result when path does not exist.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sameFsPath(a, b) {
  if (!a || !b) return false;
  return normalizeFsPath(a) === normalizeFsPath(b);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function quoteCmdArg(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

/**
 * Redacts all known daemon/session secrets and credential patterns from text.
 */
export function redactSecrets(text, explicitSecrets = []) {
  let out = String(text ?? "");
  let count = 0;

  if (explicitSecrets) {
    for (const secret of explicitSecrets) {
      if (typeof secret === "string" && secret.length >= 8 && out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
        count += 1;
      }
    }
  }

  for (const rule of SECRET_TEXT_RULES) {
    rule.regex.lastIndex = 0;
    const next = out.replace(rule.regex, rule.replacement);
    if (next !== out) {
      count += 1;
      out = next;
    }
  }

  return { text: out, redactedCount: count };
}

function assertNoLeakedSecrets(serialized, explicitSecrets = []) {
  const s = String(serialized ?? "");
  for (const secret of explicitSecrets) {
    if (typeof secret === "string" && secret.length >= 8 && s.includes(secret)) {
      throw new Error("arm-b-session safety guard: refused to emit daemon secret.");
    }
  }
  API_KEY_PATTERN_RE.lastIndex = 0;
  if (API_KEY_PATTERN_RE.test(s)) {
    throw new Error("arm-b-session safety guard: refused to emit API key pattern.");
  }
  if (/\bpev_session=(?!\[REDACTED\])[^\s;"']{8,}/i.test(s)) {
    throw new Error("arm-b-session safety guard: refused to emit session cookie.");
  }
  if (/"(?:mcpToken|proxySecret|csrfToken|nonce)"\s*:\s*"(?!\[REDACTED\])[^"]{8,}"/.test(s)) {
    throw new Error("arm-b-session safety guard: refused to emit secret JSON field.");
  }
}

/**
 * Produces a scrubbed environment for child processes (`pev dev`, Vite, Chromium).
 * Removes all `*_API_KEY`, `PEV_*`, token/secret/password/auth/cookie/CSRF vars.
 */
export function scrubChildEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
    if (key.toUpperCase() === "NODE_ENV" && String(value).toLowerCase() === "production") {
      continue;
    }
    env[key] = value;
  }
  env.CI = "1";
  env.TZ = "UTC";
  return env;
}

/**
 * Allocates an ephemeral free TCP port bound strictly to 127.0.0.1.
 */
export async function allocateFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        if (!Number.isInteger(port) || port < 1 || port > 65_535) {
          reject(new Error(`Failed to allocate free loopback port (got ${port})`));
          return;
        }
        resolve(port);
      });
    });
  });
}

/**
 * Resolves a locally installed Chromium-compatible browser executable.
 * Mirrors `examples/fullstack-checkout-probe/test/fixtures/real-browser-workspace.ts`.
 */
export function resolveBrowserExecutable(overridePath = null) {
  const configured = overridePath || process.env.PEV_BROWSER_EXECUTABLE;
  const localAppData = process.env.LOCALAPPDATA;
  const programFiles = process.env.PROGRAMFILES || "C:/Program Files";
  const programFilesX86 =
    process.env["PROGRAMFILES(X86)"] || "C:/Program Files (x86)";

  const candidates = [
    configured,
    localAppData
      ? path.join(localAppData, "Google/Chrome/Application/chrome.exe")
      : null,
    localAppData
      ? path.join(localAppData, "Microsoft/Edge/Application/msedge.exe")
      : null,
    path.join(programFiles, "Google/Chrome/Application/chrome.exe"),
    path.join(programFilesX86, "Google/Chrome/Application/chrome.exe"),
    path.join(programFiles, "Microsoft/Edge/Application/msedge.exe"),
    path.join(programFilesX86, "Microsoft/Edge/Application/msedge.exe"),
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "Arm B browser mode requires Chrome, Chromium, or Edge. " +
      "Install one or set PEV_BROWSER_EXECUTABLE to its executable path."
  );
}

/**
 * Dynamically resolves `playwright-core` from the existing workspace install
 * without adding dependencies to any `package.json`.
 */
export async function loadPlaywrightCore() {
  const candidateAnchors = [
    path.join(REPO_ROOT, "examples", "fullstack-checkout-probe", "package.json"),
    path.join(REPO_ROOT, "examples", "react-vite-tw", "package.json"),
    path.join(REPO_ROOT, "package.json"),
    fileURLToPath(import.meta.url),
  ];

  for (const anchor of candidateAnchors) {
    if (!existsSync(anchor)) continue;
    try {
      const req = createRequire(anchor);
      const mod = req("playwright-core");
      if (mod?.chromium) {
        return mod;
      }
    } catch {
      // Try next candidate
    }
  }

  const directMjs = path.join(
    REPO_ROOT,
    "examples",
    "fullstack-checkout-probe",
    "node_modules",
    "playwright-core",
    "index.mjs"
  );
  if (existsSync(directMjs)) {
    const mod = await import(pathToFileURL(directMjs).href);
    if (mod?.chromium) {
      return mod;
    }
  }

  throw new Error(
    "Unable to resolve playwright-core from workspace (checked examples/fullstack-checkout-probe/node_modules/playwright-core)."
  );
}

/**
 * Finds the most recently built valid Arm B runtime mirror under the default cache.
 */
export function findLatestArmBMirror(
  cacheRoot = path.join(HARNESS_DIR, ".cache", "arm-b-runtime")
) {
  if (!existsSync(cacheRoot)) {
    return null;
  }
  const candidates = [];
  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(cacheRoot, entry.name);
    const manifestPath = path.join(dir, "mirror-manifest.json");
    if (!existsSync(manifestPath)) continue;
    const parsed = readJsonSafe(manifestPath);
    if (!parsed.ok || parsed.value?.format !== "pev.m2.arm-b-runtime-mirror") {
      continue;
    }
    const builtMs = Date.parse(parsed.value.builtAt ?? "") || statSync(manifestPath).mtimeMs;
    candidates.push({ dir, builtMs });
  }
  candidates.sort((a, b) => b.builtMs - a.builtMs);
  return candidates[0]?.dir ?? null;
}

/**
 * Resolves CLI and launcher paths from a built Arm B runtime mirror directory.
 */
export function resolveArmBMirror(mirrorDir) {
  if (!mirrorDir) {
    throw new Error("Arm B mirror directory (--mirror) is required.");
  }
  const resolvedMirror = path.resolve(mirrorDir);
  if (!existsSync(resolvedMirror)) {
    throw new Error(`Arm B mirror directory not found: ${resolvedMirror}`);
  }

  const manifestPath = path.join(resolvedMirror, "mirror-manifest.json");
  let manifest = null;
  if (existsSync(manifestPath)) {
    const parsed = readJsonSafe(manifestPath);
    if (!parsed.ok || parsed.value?.format !== "pev.m2.arm-b-runtime-mirror") {
      throw new Error(`Invalid Arm B mirror manifest at ${manifestPath}`);
    }
    manifest = parsed.value;
  }

  let daemonCli = null;
  if (typeof manifest?.daemonCli === "string" && existsSync(manifest.daemonCli)) {
    daemonCli = realpathSync(manifest.daemonCli);
  } else {
    const fallbackCli = path.join(
      resolvedMirror,
      "workspace",
      "node_modules",
      "@pev",
      "daemon",
      "dist",
      "cli.js"
    );
    if (existsSync(fallbackCli)) {
      daemonCli = realpathSync(fallbackCli);
    }
  }

  const binDir = path.join(resolvedMirror, "bin");
  const launcherName = process.platform === "win32" ? "pev.cmd" : "pev";
  const launcherPath = path.join(binDir, launcherName);
  const hasLauncher = existsSync(launcherPath);

  if (!daemonCli && !hasLauncher) {
    throw new Error(
      `Arm B mirror at ${resolvedMirror} is missing both daemon CLI and ${launcherName} launcher. ` +
        `Rebuild with overlays/arm-b/build-runtime-mirror.mjs.`
    );
  }

  return {
    mirrorDir: resolvedMirror,
    manifest,
    binDir,
    daemonCli,
    launcherPath: hasLauncher ? launcherPath : null,
    mcpCommand: hasLauncher ? launcherPath : process.execPath,
    mcpArgsForClone(cloneDir) {
      if (hasLauncher) {
        return ["mcp", "--root", cloneDir];
      }
      return [daemonCli, "mcp", "--root", cloneDir];
    },
  };
}

class BoundedLogBuffer {
  constructor(maxLines = MAX_LOG_LINES) {
    this.maxLines = maxLines;
    this.lines = [];
    this.totalLines = 0;
    this.redactedCount = 0;
    this.remainder = "";
  }

  pushLine(rawLine, knownSecrets) {
    const clean = String(rawLine ?? "").replace(ANSI_ESCAPE_RE, "").trimEnd();
    if (!clean) return;
    const { text, redactedCount } = redactSecrets(clean, knownSecrets);
    this.redactedCount += redactedCount;
    this.totalLines += 1;
    const bounded =
      text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}...[truncated]` : text;
    this.lines.push(bounded);
    if (this.lines.length > this.maxLines) {
      this.lines.shift();
    }
  }

  pushChunk(chunk, knownSecrets, onLine) {
    this.remainder += String(chunk ?? "");
    const parts = this.remainder.split(/\r?\n/);
    this.remainder = parts.pop() ?? "";
    for (const part of parts) {
      this.pushLine(part, knownSecrets);
      onLine?.(part);
    }
  }

  flush(knownSecrets, onLine) {
    if (this.remainder) {
      const last = this.remainder;
      this.remainder = "";
      this.pushLine(last, knownSecrets);
      onLine?.(last);
    }
  }

  tail(n = 20) {
    return this.lines.slice(-n);
  }
}

async function fetchDaemonHealth(port, timeoutMs = 2000) {
  const res = await fetch(`http://127.0.0.1:${port}/health`, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    return null;
  }
  return res.json();
}

function readDaemonRegistrationSafe(cloneDir, knownSecrets) {
  const lockfilePath = path.join(cloneDir, ".pev", "daemon.json");
  if (!existsSync(lockfilePath)) {
    return null;
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(lockfilePath, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") {
    return null;
  }
  for (const field of [raw.mcpToken, raw.proxySecret, raw.nonce]) {
    if (typeof field === "string" && field.length >= 8) {
      knownSecrets.add(field);
    }
  }
  return raw;
}

function removeOwnDaemonLockfileIfStale(cloneDir, expectedPid, expectedNonce) {
  if (!expectedPid || !expectedNonce) return;
  const lockfilePath = path.join(cloneDir, ".pev", "daemon.json");
  if (!existsSync(lockfilePath)) return;
  try {
    const current = JSON.parse(readFileSync(lockfilePath, "utf8"));
    if (
      current &&
      current.pid === expectedPid &&
      current.nonce === expectedNonce &&
      !isProcessAlive(expectedPid)
    ) {
      rmSync(lockfilePath, { force: true });
    }
  } catch {
    // Best effort only
  }
}

async function waitForProcessExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return true;
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(exited);
    };
    const onExit = () => done(true);
    child.once("exit", onExit);
    child.once("close", onExit);
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
  });
}

async function terminateProcessTree(child, extraPids = []) {
  const pidsToVerify = new Set();
  if (child?.pid) pidsToVerify.add(child.pid);
  for (const p of extraPids) {
    if (Number.isInteger(p) && p > 0) pidsToVerify.add(p);
  }

  if (process.platform === "win32") {
    // On Windows, `child.kill("SIGTERM")` calls TerminateProcess on the parent ONLY,
    // which would orphan Vite child processes. Use `taskkill /PID <pid> /T` while the
    // parent PID is still alive so the entire process tree is terminated together.
    if (child && child.exitCode === null && child.signalCode === null && child.pid) {
      const graceful = spawnSync("taskkill", ["/PID", String(child.pid), "/T"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 3000,
      });
      const exitedGracefully =
        graceful.status === 0 ? await waitForProcessExit(child, 1500) : false;
      if (!exitedGracefully && child.exitCode === null && child.signalCode === null) {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 5000,
        });
        await waitForProcessExit(child, 4000);
      }
    }
    for (const pid of pidsToVerify) {
      if (isProcessAlive(pid)) {
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 5000,
        });
      }
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if ([...pidsToVerify].every((pid) => !isProcessAlive(pid))) {
        break;
      }
      await sleep(100);
    }
    return;
  }

  // POSIX: send SIGTERM first so `pev dev` gracefully stops Vite + releases lockfile.
  if (child && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already exited
    }
    const exited = await waitForProcessExit(child, 4000);
    if (!exited && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited
      }
      await waitForProcessExit(child, 2000);
    }
  }
  for (const pid of pidsToVerify) {
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ignore
      }
    }
  }
}

/**
 * Starts an isolated Arm B PEV runtime session for a prepared worker clone.
 *
 * @param {object} options
 * @param {string} options.cloneDir - Prepared Arm B clone directory (`<runDir>/repo`).
 * @param {string} options.mirrorDir - Built Arm B runtime mirror directory.
 * @param {"headless"|"browser"} [options.mode="headless"]
 * @param {string} [options.route="/checkout"]
 * @param {number} [options.timeoutMs=45000]
 * @param {number} [options.vitePort]
 * @param {string} [options.browserExecutable]
 * @param {string} [options.readyFile]
 * @param {string[]} [options.enableModes]
 * @param {(info: { code: number | null, signal: string | null }) => void} [options.onUnexpectedExit]
 */
export async function startArmBSession(options = {}) {
  const cloneInput = options.cloneDir ?? options.clone;
  const mirrorInput = options.mirrorDir ?? options.mirror;
  if (!cloneInput) {
    throw new Error("startArmBSession requires `cloneDir` (or `clone`).");
  }
  if (!mirrorInput) {
    throw new Error("startArmBSession requires `mirrorDir` (or `mirror`).");
  }

  const cloneDir = path.resolve(cloneInput);
  if (!existsSync(path.join(cloneDir, "package.json"))) {
    throw new Error(`Clone directory does not contain package.json: ${cloneDir}`);
  }
  const overlayMarkerPath = path.join(cloneDir, ".pev-overlay-arm-b.json");
  const overlayMarker = existsSync(overlayMarkerPath)
    ? readJsonSafe(overlayMarkerPath)
    : { ok: false };
  if (
    !overlayMarker.ok ||
    overlayMarker.value?.format !== "pev.m2.arm-b-overlay" ||
    overlayMarker.value?.arm !== "B"
  ) {
    throw new Error(
      `Refusing to start Arm B session: ${cloneDir} does not have a valid Arm B overlay marker (.pev-overlay-arm-b.json).`
    );
  }

  const mode = String(options.mode ?? "headless").toLowerCase();
  if (mode !== "headless" && mode !== "browser") {
    throw new Error(`Invalid Arm B session mode "${mode}". Expected "headless" or "browser".`);
  }

  const rawRoute = String(options.route ?? DEFAULT_ROUTE);
  const route = rawRoute.startsWith("/") ? rawRoute : `/${rawRoute}`;
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) {
    throw new Error(`Invalid timeoutMs: ${options.timeoutMs}`);
  }

  const enableModes = Array.isArray(options.enableModes) && options.enableModes.length > 0
    ? options.enableModes.map(String)
    : [...DEFAULT_ENABLE_MODES];

  const mirror = resolveArmBMirror(mirrorInput);
  const scrubbedEnv = scrubChildEnv(process.env);
  const knownSecrets = new Set();

  const daemonStdout = new BoundedLogBuffer();
  const daemonStderr = new BoundedLogBuffer();
  const browserConsole = new BoundedLogBuffer();
  const browserPageErrors = new BoundedLogBuffer();

  const allocatedVitePort =
    mode === "browser"
      ? options.vitePort !== undefined && options.vitePort !== null
        ? Number(options.vitePort)
        : await allocateFreeLoopbackPort()
      : null;

  if (
    allocatedVitePort !== null &&
    (!Number.isInteger(allocatedVitePort) ||
      allocatedVitePort < 1 ||
      allocatedVitePort > 65_535)
  ) {
    throw new Error(`Invalid vitePort: ${options.vitePort}`);
  }

  const devArgs = ["dev", "--root", cloneDir];
  if (mode === "headless") {
    devArgs.push("--headless");
  } else {
    devArgs.push("--port", String(allocatedVitePort), "--host", "127.0.0.1");
  }
  for (const m of enableModes) {
    devArgs.push("--enable-mode", m);
  }

  let directNodeSpawn = false;
  let child;
  if (mirror.daemonCli) {
    directNodeSpawn = true;
    child = spawn(process.execPath, [mirror.daemonCli, ...devArgs], {
      cwd: cloneDir,
      env: scrubbedEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } else if (process.platform === "win32") {
    const cmdLine = `"${[mirror.launcherPath, ...devArgs].map(quoteCmdArg).join(" ")}"`;
    child = spawn("cmd.exe", ["/d", "/s", "/c", cmdLine], {
      cwd: cloneDir,
      env: scrubbedEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  } else {
    child = spawn(mirror.launcherPath, devArgs, {
      cwd: cloneDir,
      env: scrubbedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  let detectedVitePort = null;
  let childExited = false;
  let childExitCode = null;
  let childExitSignal = null;
  let childSpawnError = null;
  let stopping = false;
  let stopPromise = null;
  let ready = false;

  let daemonPid = null;
  let daemonPort = null;
  let daemonNonce = null;
  let actualVitePort = null;
  let viteOrigin = null;
  let browser = null;
  let context = null;
  let page = null;
  let browserAttached = false;
  let connectedTabs = 0;

  const inspectVitePortLine = (line) => {
    const clean = String(line ?? "").replace(ANSI_ESCAPE_RE, "");
    const m1 = DETECTED_VITE_PORT_RE.exec(clean);
    if (m1?.[1]) {
      const p = Number.parseInt(m1[1], 10);
      if (Number.isInteger(p) && p >= 1 && p <= 65_535) detectedVitePort = p;
      return;
    }
    const m2 = VITE_LOCAL_URL_PORT_RE.exec(clean);
    if (m2?.[1]) {
      const p = Number.parseInt(m2[1], 10);
      if (Number.isInteger(p) && p >= 1 && p <= 65_535) detectedVitePort = p;
    }
  };

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    daemonStdout.pushChunk(chunk, knownSecrets, inspectVitePortLine);
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    daemonStderr.pushChunk(chunk, knownSecrets);
  });
  child.once("error", (err) => {
    childSpawnError = err;
    childExited = true;
  });
  child.once("exit", (code, signal) => {
    daemonStdout.flush(knownSecrets, inspectVitePortLine);
    daemonStderr.flush(knownSecrets);
    childExited = true;
    childExitCode = code;
    childExitSignal = signal;
    if (ready && !stopping && typeof options.onUnexpectedExit === "function") {
      options.onUnexpectedExit({ code, signal });
    }
  });

  const getLogsSummary = () => {
    const summary = {
      daemonStdoutLines: daemonStdout.totalLines,
      daemonStderrLines: daemonStderr.totalLines,
      browserConsoleCount: browserConsole.totalLines,
      browserPageErrorCount: browserPageErrors.totalLines,
      daemonStdoutTail: daemonStdout.tail(25),
      daemonStderrTail: daemonStderr.tail(25),
      browserConsoleTail: browserConsole.tail(25),
      browserPageErrorsTail: browserPageErrors.tail(25),
      secretsRedactedCount:
        daemonStdout.redactedCount +
        daemonStderr.redactedCount +
        browserConsole.redactedCount +
        browserPageErrors.redactedCount,
      tokenLogged: false,
    };
    assertNoLeakedSecrets(JSON.stringify(summary), knownSecrets);
    return summary;
  };

  const stop = async () => {
    if (stopPromise) {
      return stopPromise;
    }
    stopping = true;
    stopPromise = (async () => {
      // 1. Close Playwright page/context/browser first so the tab disconnects cleanly.
      if (page) {
        const p = page;
        page = null;
        await withTimeout(p.close().catch(() => {}), 4000);
      }
      if (context) {
        const c = context;
        context = null;
        await withTimeout(c.close().catch(() => {}), 4000);
      }
      if (browser) {
        const b = browser;
        browser = null;
        await withTimeout(b.close().catch(() => {}), 5000);
      }
      browserAttached = false;

      // 2. Terminate `pev dev` and its entire process tree (including Vite on Windows).
      await terminateProcessTree(child, daemonPid ? [daemonPid] : []);

      // 3. Remove stale lockfile ONLY if it still belongs to our exact dead daemon.
      removeOwnDaemonLockfileIfStale(cloneDir, daemonPid, daemonNonce);

      return {
        stopped: true,
        exitCode: childExitCode,
        signal: childExitSignal,
      };
    })();
    return stopPromise;
  };

  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(500, deadline - Date.now());
  const formatDiagnosticTail = () => {
    const stderrTail = daemonStderr.tail(10).join("\n");
    const stdoutTail = daemonStdout.tail(10).join("\n");
    const parts = [];
    if (stderrTail) parts.push(`stderr:\n${stderrTail}`);
    if (stdoutTail) parts.push(`stdout:\n${stdoutTail}`);
    return parts.length > 0 ? `\n${parts.join("\n")}` : "";
  };

  try {
    // -------------------------------------------------------------------------
    // Phase 1: Wait for `.pev/daemon.json` and healthy loopback `/health`
    // -------------------------------------------------------------------------
    let lastHealth = null;
    while (Date.now() < deadline) {
      if (childExited) {
        throw new Error(
          `pev dev exited prematurely during startup (code=${childExitCode}, signal=${childExitSignal}, error=${childSpawnError?.message ?? "none"}).${formatDiagnosticTail()}`
        );
      }
      const reg = readDaemonRegistrationSafe(cloneDir, knownSecrets);
      if (
        reg &&
        typeof reg.pid === "number" &&
        typeof reg.port === "number" &&
        typeof reg.nonce === "string" &&
        reg.nonce.length > 0 &&
        sameFsPath(reg.projectRoot, cloneDir) &&
        (!directNodeSpawn || reg.pid === child.pid)
      ) {
        try {
          const health = await fetchDaemonHealth(
            reg.port,
            Math.min(2000, remainingMs())
          );
          if (
            health &&
            health.ok === true &&
            health.pid === reg.pid &&
            health.nonce === reg.nonce &&
            sameFsPath(health.projectRoot, cloneDir)
          ) {
            daemonPid = reg.pid;
            daemonPort = reg.port;
            daemonNonce = reg.nonce;
            connectedTabs = Number(health.connectedTabs ?? 0);
            lastHealth = health;
            break;
          }
        } catch {
          // Daemon HTTP server may still be coming up.
        }
      }
      await sleep(POLL_INTERVAL_MS);
    }

    if (!daemonPort || !daemonPid) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for Arm B daemon /health in ${cloneDir}.${formatDiagnosticTail()}`
      );
    }

    // -------------------------------------------------------------------------
    // Phase 2 (browser mode only): Wait for Vite, attach real headless Chromium
    // -------------------------------------------------------------------------
    if (mode === "browser") {
      let viteRespondingPort = null;
      while (Date.now() < deadline) {
        if (childExited) {
          throw new Error(
            `pev dev exited prematurely while waiting for Vite (code=${childExitCode}, signal=${childExitSignal}).${formatDiagnosticTail()}`
          );
        }
        try {
          const h = await fetchDaemonHealth(daemonPort, Math.min(2000, remainingMs()));
          if (h?.ok === true) {
            lastHealth = h;
          }
        } catch {
          // Retry on next poll
        }

        const candidatePort =
          detectedVitePort ??
          (typeof lastHealth?.vitePort === "number" ? lastHealth.vitePort : null) ??
          allocatedVitePort;

        if (candidatePort) {
          try {
            const res = await fetch(`http://127.0.0.1:${candidatePort}/`, {
              method: "GET",
              headers: { Accept: "text/html" },
              redirect: "manual",
              signal: AbortSignal.timeout(Math.min(2000, remainingMs())),
            });
            // Consume body to free socket
            await res.arrayBuffer().catch(() => {});
            if (res.status >= 200 && res.status < 400) {
              // Ensure daemon's reported vitePort matches the live Vite port
              // so CORS/Origin allowlists include this exact origin.
              const healthNow = await fetchDaemonHealth(
                daemonPort,
                Math.min(2000, remainingMs())
              ).catch(() => lastHealth);
              if (
                healthNow?.ok === true &&
                healthNow.vitePort === candidatePort
              ) {
                viteRespondingPort = candidatePort;
                lastHealth = healthNow;
                break;
              }
            }
          } catch {
            // Vite still starting up
          }
        }
        await sleep(POLL_INTERVAL_MS);
      }

      if (!viteRespondingPort) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for Vite server to listen (allocatedPort=${allocatedVitePort}, detectedPort=${detectedVitePort}).${formatDiagnosticTail()}`
        );
      }

      actualVitePort = viteRespondingPort;
      viteOrigin = `http://127.0.0.1:${actualVitePort}`;

      const playwright = await loadPlaywrightCore();
      const executablePath = resolveBrowserExecutable(options.browserExecutable);

      browser = await playwright.chromium.launch({
        executablePath,
        headless: true,
        env: scrubbedEnv,
      });
      context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      page = await context.newPage();

      page.on("console", (msg) => {
        browserConsole.pushLine(`[${msg.type()}] ${msg.text()}`, knownSecrets);
      });
      page.on("pageerror", (err) => {
        browserPageErrors.pushLine(String(err?.message ?? err), knownSecrets);
      });

      const targetUrl = `${viteOrigin}${route}`;
      await page.goto(targetUrl, {
        waitUntil: "load",
        timeout: remainingMs(),
      });

      let overlayMounted = false;
      let tabsConnected = 0;
      while (Date.now() < deadline) {
        if (childExited) {
          throw new Error(
            `pev dev exited while waiting for overlay/tab connection (code=${childExitCode}, signal=${childExitSignal}).${formatDiagnosticTail()}`
          );
        }
        if (!overlayMounted) {
          try {
            overlayMounted = await page.evaluate(
              () => document.querySelector("pev-overlay-root") !== null
            );
          } catch {
            overlayMounted = false;
          }
        }
        try {
          const health = await fetchDaemonHealth(
            daemonPort,
            Math.min(2000, remainingMs())
          );
          if (health?.ok === true) {
            tabsConnected = Number(health.connectedTabs ?? 0);
          }
        } catch {
          tabsConnected = 0;
        }

        if (overlayMounted && tabsConnected >= 1) {
          browserAttached = true;
          connectedTabs = tabsConnected;
          break;
        }
        await sleep(POLL_INTERVAL_MS);
      }

      if (!browserAttached) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for browser overlay & tab connection at ${targetUrl} (overlayMounted=${overlayMounted}, connectedTabs=${tabsConnected}).${formatDiagnosticTail()}`
        );
      }
    }

    const mcpCommand = mirror.mcpCommand;
    const mcpArgs = mirror.mcpArgsForClone(cloneDir);
    ready = true;

    const readyPayload = {
      format: "pev.m2.arm-b-session-ready",
      version: 1,
      ready: true,
      startedAt: stamp(),
      clone: toPosix(cloneDir),
      mirror: toPosix(mirror.mirrorDir),
      mode,
      route: mode === "browser" ? route : null,
      pid: daemonPid,
      daemonPort,
      vitePort: actualVitePort,
      viteOrigin,
      browserAttached,
      connectedTabs,
      mcpCommand: toPosix(mcpCommand),
      mcpArgs,
      tokenLogged: false,
    };
    assertNoLeakedSecrets(JSON.stringify(readyPayload), knownSecrets);

    if (options.readyFile) {
      writeJsonAtomic(path.resolve(options.readyFile), readyPayload);
    }

    return {
      pid: daemonPid,
      daemonPort,
      vitePort: actualVitePort,
      viteOrigin,
      mode,
      browserAttached,
      connectedTabs,
      mcpCommand,
      mcpArgs,
      stop,
      getLogsSummary,
    };
  } catch (error) {
    await stop().catch(() => {});
    const rawMsg = error instanceof Error ? error.message : String(error);
    const { text: safeMsg } = redactSecrets(rawMsg, knownSecrets);
    throw new Error(safeMsg);
  }
}

// -----------------------------------------------------------------------------
// Standalone CLI
// -----------------------------------------------------------------------------
function parseCliArgs(argv) {
  const args = {
    mode: "headless",
    route: DEFAULT_ROUTE,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      args.help = true;
      continue;
    }
    const next = () => {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("--")) {
        throw new Error(`Missing value for ${token}`);
      }
      i += 1;
      return val;
    };
    switch (token) {
      case "--clone":
        args.cloneDir = next();
        break;
      case "--mirror":
        args.mirrorDir = next();
        break;
      case "--mode":
        args.mode = next();
        break;
      case "--route":
        args.route = next();
        break;
      case "--ready-file":
        args.readyFile = next();
        break;
      case "--timeout-ms":
        args.timeoutMs = Number(next());
        break;
      case "--vite-port":
        args.vitePort = Number(next());
        break;
      case "--browser-executable":
        args.browserExecutable = next();
        break;
      default:
        throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

async function runCli() {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`arm-b-session: ${error.message}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  if (args.help) {
    console.log(HELP);
    return;
  }

  if (!args.cloneDir || !args.mirrorDir) {
    console.error(`arm-b-session: --clone and --mirror are required.\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  let shuttingDown = false;
  let session = null;

  const handleShutdown = async (exitCode) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    if (session) {
      await session.stop().catch(() => {});
    }
    process.exit(exitCode);
  };

  const onSigInt = () => {
    void handleShutdown(0);
  };
  const onSigTerm = () => {
    void handleShutdown(0);
  };

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  try {
    session = await startArmBSession({
      cloneDir: args.cloneDir,
      mirrorDir: args.mirrorDir,
      mode: args.mode,
      route: args.route,
      readyFile: args.readyFile,
      timeoutMs: args.timeoutMs,
      ...(args.vitePort !== undefined ? { vitePort: args.vitePort } : {}),
      ...(args.browserExecutable
        ? { browserExecutable: args.browserExecutable }
        : {}),
      onUnexpectedExit: () => {
        void handleShutdown(1);
      },
    });

    const summary = {
      format: "pev.m2.arm-b-session-ready",
      version: 1,
      ready: true,
      mode: session.mode,
      pid: session.pid,
      daemonPort: session.daemonPort,
      vitePort: session.vitePort,
      viteOrigin: session.viteOrigin,
      browserAttached: session.browserAttached,
      connectedTabs: session.connectedTabs,
      mcpCommand: toPosix(session.mcpCommand),
      mcpArgs: session.mcpArgs,
      tokenLogged: false,
    };
    const serialized = JSON.stringify(summary);
    assertNoLeakedSecrets(serialized);
    process.stdout.write(`${serialized}\n`);
  } catch (error) {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    const { text: safeMsg } = redactSecrets(
      error instanceof Error ? error.message : String(error)
    );
    console.error(`arm-b-session: FAILED — ${safeMsg}`);
    process.exitCode = 1;
  }
}

if (isExecutedDirectly()) {
  void runCli();
}
