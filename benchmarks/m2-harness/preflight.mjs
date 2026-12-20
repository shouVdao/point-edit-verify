#!/usr/bin/env node
/**
 * PEV v0.3 M2-2B Arm A / Arm B minimal preflight audit.
 *
 *   node benchmarks/m2-harness/preflight.mjs --clone <runDir>/repo --arm A
 *   node benchmarks/m2-harness/preflight.mjs --clone <runDir>/repo --arm B \
 *        [--require-daemon] [--require-browser] [--mcp-smoke] \
 *        [--mcp-command <path>] [--mcp-args <json-array>] [--out preflight.json]
 *
 * Reads prepare-run.mjs output (or any S0 clone). NEVER prints `.pev/daemon.json`
 * contents (mcpToken / proxySecret); it only reports booleans and the
 * `/health` check. Token values are read in-process only to compare and to
 * assert they do not appear in this report.
 *
 * Exit code 0 iff the arm's required checks pass (Arm B runtimeReady is
 * reported separately and is false when deps/daemon/MCP are not assembled).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_S0,
  HARNESS_DIR,
  readJsonSafe,
  REPO_ROOT,
  sha256File,
  stamp,
  toPosix,
  walkFiles,
  writeJsonAtomic,
} from "./acceptance/lib.mjs";

const argv = process.argv.slice(2);
function opt(name, fallback = undefined) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
}
function flag(name) {
  return argv.includes(name);
}

const cloneArg = opt("--clone");
const arm = String(opt("--arm", "A")).toUpperCase();
if (!cloneArg || !["A", "B"].includes(arm)) {
  console.error("usage: node preflight.mjs --clone <dir> --arm A|B [--s0 <dir>] [--out <json>] [--require-daemon] [--require-browser] [--mcp-smoke] [--mcp-command <path>] [--mcp-args <json-array>]");
  process.exit(2);
}
const cloneDir = path.resolve(cloneArg);
if (!existsSync(path.join(cloneDir, "package.json"))) {
  console.error(`preflight.mjs: ${cloneDir} does not look like the S0 repo (no package.json)`);
  process.exit(2);
}
const s0 = path.resolve(opt("--s0", DEFAULT_S0));
const outOpt = opt("--out", null);
const requireDaemon = flag("--require-daemon");
const requireBrowser = flag("--require-browser");
const mcpSmoke = flag("--mcp-smoke");
const mcpCommandOpt = opt("--mcp-command", null);
const mcpArgsRaw = opt("--mcp-args", null);
const pevBinOpt = opt("--pev-bin", null);

let mcpArgsOpt = null;
if (mcpArgsRaw !== null) {
  try {
    const parsed = JSON.parse(mcpArgsRaw);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      throw new Error("expected a JSON array of strings");
    }
    mcpArgsOpt = parsed;
  } catch (error) {
    console.error(`preflight.mjs: invalid --mcp-args (${error instanceof Error ? error.message : String(error)})`);
    process.exit(2);
  }
}

if (arm === "A" && (requireBrowser || mcpCommandOpt !== null || mcpArgsOpt !== null)) {
  console.error("preflight.mjs: --require-browser / --mcp-command / --mcp-args are only valid for --arm B");
  process.exit(2);
}

function normalizeFsPath(p) {
  let resolved = path.resolve(String(p));
  try {
    resolved = realpathSync.native ? realpathSync.native(resolved) : realpathSync(resolved);
  } catch {
    // Keep path.resolve fallback
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sameFsPath(a, b) {
  if (!a || !b) return false;
  return normalizeFsPath(a) === normalizeFsPath(b);
}

function quoteCmdArg(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function scrubMcpEnv(baseEnv = process.env) {
  const sensitiveRe = /(?:^PEV_|API[_-]?KEY|ACCESS[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY|CREDENTIAL|AUTH(?:ORIZATION)?|COOKIE|CSRF)/i;
  const out = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue;
    if (sensitiveRe.test(key)) continue;
    out[key] = value;
  }
  out.CI = "1";
  return out;
}

const checks = [];
function check(id, ok, detail = null, { required = true } = {}) {
  checks.push({ id, ok: Boolean(ok), required, detail });
}

function pathExists(rel) {
  return existsSync(path.join(cloneDir, ...rel.split("/")));
}
function readText(rel) {
  const p = path.join(cloneDir, ...rel.split("/"));
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

// ---------------------------------------------------------------------------
// Common: hidden harness / answer leak scan
// ---------------------------------------------------------------------------
const LEAK_PATTERNS = [
  /(^|\/)hidden-tests(\/|$)/i,
  /(^|\/)reference-patches(\/|$)/i,
  /(^|\/)m2-harness(\/|$)/i,
  /(^|\/)T[1-6]\.hidden\.test\.tsx?$/i,
  /(^|\/)preregistration\.json$/i,
  /(^|\/)(accept\.mjs|score\.mjs)$/i,
  /(^|\/)T4-evidence(\/|$)/i,
  /(^|\/)D[26]\.patch$|(^|\/)R[45]\.patch$/i,
];
const leakHits = [];
if (existsSync(cloneDir)) {
  for (const rel of walkFiles(cloneDir, { mode: "all" })) {
    if (rel.startsWith("node_modules/") || rel.startsWith(".git/")) continue;
    if (LEAK_PATTERNS.some((re) => re.test(rel))) leakHits.push(rel);
  }
}
check("no_hidden_harness_files_in_clone", leakHits.length === 0, { hits: leakHits.slice(0, 20), scanned: "clone excluding node_modules/.git" });

// ---------------------------------------------------------------------------
// Arm A checks
// ---------------------------------------------------------------------------
let nodeModulesPresent = existsSync(path.join(cloneDir, "node_modules"));
let pevDepsInstalled = false;
let pevOnPath = false;
let pevPathDetail = null;
let envPevVars = [];
let daemonInfo = { present: false };
let browserTabConnected = false;
let mcpInfo = { ran: false, tools: null, toolsOk: null, annotationsOk: null, error: null };
let daemonSecretValues = [];
let armB = null;

function detectPevOnPath() {
  if (process.platform === "win32") {
    const r = spawnSync("where", ["pev"], { encoding: "utf8", windowsHide: true });
    return { found: r.status === 0 && Boolean((r.stdout ?? "").trim()), detail: (r.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).slice(0, 3).join("; ") || "not found" };
  }
  const r = spawnSync("which", ["pev"], { encoding: "utf8" });
  return { found: r.status === 0 && Boolean((r.stdout ?? "").trim()), detail: (r.stdout ?? "").trim() || "not found" };
}
function detectPevBin() {
  if (pevBinOpt) return { found: existsSync(pevBinOpt), detail: pevBinOpt };
  return detectPevOnPath();
}

if (arm === "A") {
  check("agent_dir_absent", !pathExists(".agent"), { path: ".agent" });
  check("pev_dir_absent", !pathExists(".pev"), { path: ".pev" });
  const pkgText = readText("package.json");
  const lockText = readText("pnpm-lock.yaml");
  const viteText = readText("vite.config.ts");
  const pkgJson = readJsonSafe(path.join(cloneDir, "package.json"));
  const deps = pkgJson.ok ? { ...(pkgJson.value.dependencies ?? {}), ...(pkgJson.value.devDependencies ?? {}) } : {};
  const pevDepsInPkg = Object.keys(deps).filter((d) => d.startsWith("@pev/"));
  const scripts = pkgJson.ok ? Object.keys(pkgJson.value.scripts ?? {}) : [];
  const pevScripts = scripts.filter((s) => /pev/i.test(s));
  check("package_json_no_pev_deps_or_scripts", pevDepsInPkg.length === 0 && pevScripts.length === 0, { pevDepsInPkg, pevScripts });
  check("lockfile_no_pev", !/@pev\//.test(lockText), { containsAtPev: /@pev\//.test(lockText) });
  check("vite_config_no_pev", !/pevVitePlugin|@pev\/vite/.test(viteText), { hasPevVitePlugin: /pevVitePlugin/.test(viteText) });
  const mcpConfigPaths = [".mcp.json", "mcp.json", ".cursor/mcp.json", ".vscode/mcp.json", ".pev/mcp-registration.json"].filter(pathExists);
  check("mcp_config_absent", mcpConfigPaths.length === 0, { found: mcpConfigPaths });

  // node_modules: must contain no @pev/* and no pnpm store entries named @pev+
  if (nodeModulesPresent) {
    const directPevDirs = ["@pev"].filter((d) => existsSync(path.join(cloneDir, "node_modules", d)));
    const pnpmDir = path.join(cloneDir, "node_modules", ".pnpm");
    let storePevEntries = [];
    try {
      if (existsSync(pnpmDir)) {
        storePevEntries = readdirSync(pnpmDir)
          .filter((n) => /^@pev\+/i.test(n) || /(^|\+)@pev\+/i.test(n))
          .slice(0, 20);
      }
    } catch {
      storePevEntries = [];
    }
    check("node_modules_without_pev", directPevDirs.length === 0 && storePevEntries.length === 0, { directPevDirs, storePevEntries });
  } else {
    check("node_modules_without_pev", true, { nodeModulesPresent: false, note: "frozen dependency mirror not attached yet (runtimeReady=false)" }, { required: false });
  }

  envPevVars = Object.keys(process.env).filter((k) => /^PEV[_A-Z]/.test(k));
  check("no_pev_env_vars", envPevVars.length === 0, { names: envPevVars });
  const pevBin = detectPevBin();
  pevOnPath = pevBin.found;
  pevPathDetail = pevBin.detail;
  check("pev_not_on_path", !pevOnPath, { detail: pevPathDetail });
} else {
  // -------------------------------------------------------------------------
  // Arm B checks
  // -------------------------------------------------------------------------
  const agentFiles = walkFiles(path.join(cloneDir, ".agent"), { mode: "all" }).filter((f) => f.startsWith("skill/"));
  const featureMapOk = existsSync(path.join(cloneDir, ".agent", "skill", "feature-map.json"));
  const skillMd = agentFiles.filter((f) => f.endsWith(".md"));
  check("agent_skill_present", featureMapOk && skillMd.length >= 5, { featureMapOk, skillNotes: skillMd.length, files: agentFiles.slice(0, 20) });

  const markerPath = path.join(cloneDir, ".pev-overlay-arm-b.json");
  const markerParsed = existsSync(markerPath) ? readJsonSafe(markerPath) : { ok: false };
  const marker = markerParsed.ok ? markerParsed.value : null;
  check("overlay_marker_present", Boolean(marker && marker.format === "pev.m2.arm-b-overlay" && marker.arm === "B"), { exists: existsSync(markerPath), format: marker?.format ?? null, pevCommit: marker?.pevCommit ?? null, needsInstall: marker?.needsInstall ?? null });

  const viteText = readText("vite.config.ts");
  check("vite_config_enables_pevVitePlugin", /pevVitePlugin\s*\(/.test(viteText) && /from\s+["']@pev\/vite["']/.test(viteText), { hasImport: /from\s+["']@pev\/vite["']/.test(viteText), hasCall: /pevVitePlugin\s*\(/.test(viteText) });

  const pkgText = readText("package.json");
  let pkg = null;
  try {
    pkg = JSON.parse(pkgText);
  } catch {
    /* ignore */
  }
  const pevDeps = Object.keys({ ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }).filter((d) => d.startsWith("@pev/"));
  check("package_json_has_pev_deps", pevDeps.includes("@pev/vite") && pevDeps.length >= 2, { pevDeps, tarballRefs: marker?.tarballRefs ?? null });

  const mcpRegPath = path.join(cloneDir, ".pev", "mcp-registration.json");
  const mcpRegParsed = existsSync(mcpRegPath) ? readJsonSafe(mcpRegPath) : { ok: false };
  const mcpReg = mcpRegParsed.ok ? mcpRegParsed.value : null;
  const regTools = Array.isArray(mcpReg?.tools) ? mcpReg.tools : [];
  check("mcp_registration_present", Boolean(mcpReg && mcpReg.transport === "stdio" && regTools.length === 8 && mcpReg.tokenIncluded === false), { file: ".pev/mcp-registration.json", transport: mcpReg?.transport ?? null, toolCount: regTools.length, tokenIncluded: mcpReg?.tokenIncluded ?? null });

  // Optional runtime pieces (reported; drive runtimeReady).
  nodeModulesPresent = existsSync(path.join(cloneDir, "node_modules"));
  const pevDirPresent = existsSync(path.join(cloneDir, "node_modules", "@pev"));
  pevDepsInstalled = nodeModulesPresent && pevDirPresent && existsSync(path.join(cloneDir, "node_modules", "@pev", "vite"));
  check("pev_deps_installed", pevDepsInstalled, { nodeModulesPresent, nodeModulesAtPev: pevDirPresent, needsInstall: marker?.needsInstall ?? null }, { required: false });

  // Daemon health: read daemon.json IN-PROCESS only; never echo secrets.
  const daemonJsonPath = path.join(cloneDir, ".pev", "daemon.json");
  daemonInfo = { present: existsSync(daemonJsonPath) };
  if (daemonInfo.present) {
    let reg = null;
    try {
      reg = JSON.parse(readFileSync(daemonJsonPath, "utf8"));
    } catch {
      daemonInfo.parseError = true;
    }
    if (reg && typeof reg === "object") {
      daemonSecretValues.push(
        ...[reg.mcpToken, reg.proxySecret, reg.nonce].map((s) => String(s ?? "")).filter((s) => s.length >= 8)
      );
      let mode = null;
      try {
        mode = statSync(daemonJsonPath).mode & 0o777;
      } catch {
        mode = null;
      }
      daemonInfo.mode = mode === null ? null : `0${mode.toString(8)}`;
      daemonInfo.modeCheck = process.platform === "win32" ? "not_applicable_windows_ntfs" : mode === 0o600 ? "ok_0600" : `unexpected_${daemonInfo.mode}`;
      daemonInfo.pid = reg.pid ?? null;
      daemonInfo.port = reg.port ?? null;
      daemonInfo.projectRootMatches = typeof reg.projectRoot === "string" && sameFsPath(reg.projectRoot, cloneDir);
      daemonInfo.registrationFieldsOk = typeof reg.mcpToken === "string" && reg.mcpToken.length > 0 && typeof reg.nonce === "string" && reg.nonce.length > 0 && typeof reg.pid === "number" && typeof reg.port === "number";
      try {
        const res = await fetch(`http://127.0.0.1:${reg.port}/health`, { headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(3000) });
        if (res.ok) {
          const health = await res.json();
          daemonInfo.health = {
            ok: health.ok === true,
            pidMatches: health.pid === reg.pid,
            nonceMatches: health.nonce === reg.nonce,
            projectRootMatches: typeof health.projectRoot === "string" ? sameFsPath(health.projectRoot, cloneDir) : null,
            enabledModes: health.enabledModes ?? null,
            vitePort: typeof health.vitePort === "number" ? health.vitePort : null,
            connectedTabs: health.connectedTabs ?? null,
          };
          daemonInfo.healthy = daemonInfo.health.ok && daemonInfo.health.pidMatches && daemonInfo.health.nonceMatches && daemonInfo.health.projectRootMatches !== false;
        } else {
          daemonInfo.healthy = false;
          daemonInfo.health = { httpStatus: res.status };
        }
      } catch (error) {
        daemonInfo.healthy = false;
        daemonInfo.healthError = String(error?.message ?? error);
      }
    }
    daemonInfo.modeOk = process.platform === "win32" ? null : daemonInfo.modeCheck === "ok_0600";
    daemonInfo.tokenLogged = false;
  }
  check("daemon_json_present", daemonInfo.present, { present: daemonInfo.present }, { required: requireDaemon });
  if (daemonInfo.present) {
    check("daemon_health_pid_nonce_match", daemonInfo.healthy === true, { health: daemonInfo.health ?? null }, { required: requireDaemon });
    check("daemon_json_mode_0600", process.platform === "win32" ? true : daemonInfo.modeOk === true, { mode: daemonInfo.mode ?? null, check: daemonInfo.modeCheck ?? null, note: process.platform === "win32" ? "Windows NTFS does not expose POSIX 0600; worker-unreadable must be enforced by worker tool containment" : undefined }, { required: false });
  }

  browserTabConnected = daemonInfo.healthy === true && (daemonInfo.health?.connectedTabs ?? 0) >= 1;
  if (requireBrowser) {
    check(
      "browser_tab_connected",
      browserTabConnected,
      { daemonHealthy: daemonInfo.healthy === true, connectedTabs: daemonInfo.health?.connectedTabs ?? 0 },
      { required: true }
    );
  }

  if (mcpSmoke) {
    const mcpInfoRun = await runMcpSmoke(cloneDir, { mcpCommand: mcpCommandOpt, mcpArgs: mcpArgsOpt });
    mcpInfo = mcpInfoRun;
    check("mcp_stdio_bridge_8_tools", mcpInfo.toolsOk === true, { toolNames: mcpInfo.tools?.map((t) => t.name) ?? null, error: mcpInfo.error }, { required: true });
    check("mcp_tools_readonly_annotations", mcpInfo.annotationsOk === true, { annotations: mcpInfo.tools ?? null }, { required: true });
  }
}

// ---------------------------------------------------------------------------
// MCP stdio smoke: speaks newline-delimited JSON-RPC to the real @pev/mcp
// stdio bridge (or explicit --mcp-command launcher), never prints raw bridge
// stdout/stderr or the bearer token.
// ---------------------------------------------------------------------------
function isPevLauncherCommand(resolvedCmd) {
  const base = path.basename(resolvedCmd).toLowerCase();
  if (/^pev(?:\.(?:cmd|bat|sh|exe))?$/.test(base)) {
    return true;
  }
  const posix = toPosix(resolvedCmd).toLowerCase();
  return posix.endsWith("/@pev/daemon/dist/cli.js");
}

function terminateSmokeChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.stdin?.end();
  } catch {
    /* ignore */
  }
  if (process.platform === "win32" && child.pid) {
    try {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
    } catch {
      /* ignore */
    }
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
}

async function runMcpSmoke(dir, { mcpCommand = null, mcpArgs = null } = {}) {
  let spawnExe;
  let spawnArgs;
  let spawnExtra = {};
  let displayCommand;
  let displayArgs;
  const commandSource = mcpCommand ? "explicit" : "repo_default";

  if (mcpCommand) {
    const resolvedCmd = path.resolve(mcpCommand);
    if (!existsSync(resolvedCmd)) {
      return {
        ran: false,
        commandSource,
        command: toPosix(resolvedCmd),
        args: null,
        error: `mcp command missing: ${resolvedCmd}`,
        toolsOk: false,
        annotationsOk: false,
        tokenLogged: false,
      };
    }
    const resolvedArgs = Array.isArray(mcpArgs)
      ? mcpArgs
      : isPevLauncherCommand(resolvedCmd)
        ? ["mcp", "--root", dir]
        : [];
    displayCommand = toPosix(resolvedCmd);
    displayArgs = resolvedArgs.map((a) => redact(a));

    if (/\.(?:m?js|cjs)$/i.test(resolvedCmd)) {
      spawnExe = process.execPath;
      spawnArgs = [resolvedCmd, ...resolvedArgs];
    } else if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(resolvedCmd)) {
      spawnExe = "cmd.exe";
      const cmdLine = `"${[resolvedCmd, ...resolvedArgs].map(quoteCmdArg).join(" ")}"`;
      spawnArgs = ["/d", "/s", "/c", cmdLine];
      spawnExtra = { windowsVerbatimArguments: true };
    } else {
      spawnExe = resolvedCmd;
      spawnArgs = resolvedArgs;
    }
  } else {
    const bridge = path.join(REPO_ROOT, "packages", "integrations", "mcp", "dist", "cli.js");
    if (!existsSync(bridge)) {
      return {
        ran: false,
        commandSource,
        command: toPosix(bridge),
        args: [],
        error: `bridge CLI missing: ${bridge}`,
        toolsOk: false,
        annotationsOk: false,
        tokenLogged: false,
      };
    }
    spawnExe = process.execPath;
    spawnArgs = [bridge];
    displayCommand = toPosix(bridge);
    displayArgs = [];
  }

  return new Promise((resolve) => {
    const child = spawn(spawnExe, spawnArgs, {
      cwd: dir,
      env: scrubMcpEnv(process.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...spawnExtra,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let finishTimer = null;

    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (finishTimer) clearTimeout(finishTimer);
      terminateSmokeChild(child);
      const responses = [];
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && typeof msg === "object") responses.push(msg);
        } catch {
          /* ignore non-JSON line */
        }
      }
      const init = responses.find((r) => r.id === 1);
      const list = responses.find((r) => r.id === 2);
      const rawTools = list?.result?.tools;
      const tools = Array.isArray(rawTools)
        ? rawTools.map((t) => ({ name: t.name, readOnlyHint: t.annotations?.readOnlyHint ?? null, destructiveHint: t.annotations?.destructiveHint ?? null, openWorldHint: t.annotations?.openWorldHint ?? null }))
        : null;
      const expected = ["pev_get_selection", "pev_get_impact", "pev_get_verification", "pev_get_journal", "pev_audit_changes", "pev_get_feature_context", "pev_begin_external_verify", "pev_ingest_check_report"];
      const toolsOk = Boolean(tools && tools.length === 8 && expected.every((n) => tools.some((t) => t.name === n)) && init && !init.error);
      const annotationsOk = Boolean(tools && tools.every((t) => t.readOnlyHint === true && t.destructiveHint === false && t.openWorldHint === false));
      resolve({
        ran: true,
        commandSource,
        command: displayCommand,
        args: displayArgs,
        responses: responses.length,
        initialized: Boolean(init && !init.error && init.result),
        toolNames: tools?.map((t) => t.name) ?? null,
        tools,
        toolsOk,
        annotationsOk,
        error: extra.error ?? (toolsOk ? null : redact(String(list?.error?.message ?? init?.error?.message ?? (stderr.trim() || "no tools/list response"))).slice(0, 500)),
        tokenLogged: false,
      });
    };
    const hardTimer = setTimeout(() => finish({ error: "mcp smoke timeout" }), 9000);
    child.stdout.on("data", (d) => {
      stdout += String(d);
      if ((stdout.includes('"id":2') || stdout.includes('"id": 2')) && !finishTimer) {
        try {
          child.stdin.end();
        } catch {
          /* ignore */
        }
        finishTimer = setTimeout(() => finish(), 150);
      }
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", (e) => finish({ error: redact(String(e?.message ?? e)).slice(0, 500) }));
    child.on("close", () => finish());
    const send = (obj) => {
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
      } catch {
        /* ignore */
      }
    };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "m2-preflight", version: "1.0.0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  });
}

const API_KEY_LEAK_RE = /\bsk-[A-Za-z0-9]{16,}/;

function redact(text) {
  let out = String(text ?? "");
  for (const secret of daemonSecretValues) {
    if (secret && secret.length >= 8) out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/authorization\s*[:=]\s*["']?bearer\s+[^\s"',}]+/gi, "Authorization: Bearer [REDACTED]");
  out = out.replace(/\bpev_session=[^\s;"']+/gi, "pev_session=[REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9]{16,}\b/g, "[REDACTED_API_KEY]");
  out = out.replace(/\b[a-f0-9]{32,}\b/gi, "[REDACTED_HEX]");
  return out;
}

const requiredChecks = checks.filter((c) => c.required);
const pass = requiredChecks.every((c) => c.ok);
const runtimeChecks = [];
if (arm === "A") {
  runtimeChecks.push({ id: "node_modules_present", ok: nodeModulesPresent });
  runtimeChecks.push({ id: "pev_not_on_path", ok: !pevOnPath });
  var runtimeReady = pass && nodeModulesPresent;
} else {
  runtimeChecks.push({ id: "pev_deps_installed", ok: pevDepsInstalled });
  runtimeChecks.push({ id: "daemon_healthy", ok: daemonInfo.healthy === true });
  runtimeChecks.push({ id: "mcp_tools_verified", ok: mcpInfo.ran === true && mcpInfo.toolsOk === true && mcpInfo.annotationsOk === true });
  if (requireBrowser) {
    runtimeChecks.push({ id: "browser_tab_connected", ok: browserTabConnected });
  }
  var runtimeReady =
    pass &&
    pevDepsInstalled &&
    daemonInfo.healthy === true &&
    mcpInfo.toolsOk === true &&
    mcpInfo.annotationsOk === true &&
    (!requireBrowser || browserTabConnected);
}

const result = {
  format: "pev.m2.preflight",
  version: "1.0.0",
  generatedAt: stamp(),
  arm,
  clone: toPosix(cloneDir),
  s0: toPosix(s0),
  pass,
  runtimeReady,
  runtimeChecks,
  checks,
  env: {
    node: process.version,
    platform: process.platform,
    pevOnPath,
    pevPathDetail,
    pevEnvVarNames: envPevVars,
  },
  nodeModulesPresent,
  pevDepsInstalled,
  daemon: daemonInfo,
  mcp: mcpInfo,
  tokenLogged: false,
  notes: arm === "B"
    ? [
        runtimeReady
          ? `Arm B runtime mirror, daemon, MCP stdio bridge${requireBrowser ? ", and real browser tab" : ""} verified ready (runtimeReady=true).`
          : `Arm B runtimeReady reflects actual presence of installed @pev/* mirror deps, live daemon /health, verified 8-tool MCP stdio bridge${requireBrowser ? ", and connected browser tab" : ""}.`,
        "Windows: POSIX 0600 on .pev/daemon.json is not enforceable via NTFS mode; containment must be enforced by the worker tool layer.",
      ]
    : [
        runtimeReady
          ? "Arm A purity audit passed with frozen node_modules attached and zero @pev/* presence (runtimeReady=true)."
          : "Arm A audit is file-level; frozen node_modules mirror must be attached at run time (runtimeReady).",
      ],
};
let serialized = JSON.stringify(result, null, 2);
for (const secret of daemonSecretValues) {
  if (secret && secret.length >= 8) serialized = serialized.split(secret).join("[REDACTED]");
}
// Final safety assertion: neither daemon secrets nor sk-* API keys may ever appear in the report.
const daemonSecretLeaked = daemonSecretValues.some((s) => s && s.length >= 8 && serialized.includes(s));
const apiKeyLeaked = API_KEY_LEAK_RE.test(serialized);
result.tokenLogged = daemonSecretLeaked || apiKeyLeaked;
if (result.tokenLogged) throw new Error("preflight would have logged a secret; aborting");

if (outOpt) writeJsonAtomic(path.resolve(outOpt), JSON.parse(serialized));
console.log(serialized);
process.exitCode = pass ? 0 : 1;
