/**
 * Automated verification tests for Arm B Runtime Engineering Phase 2:
 *   - `benchmarks/m2-harness/runtime/arm-b-session.mjs` (headless + real browser)
 *   - `benchmarks/m2-harness/preflight.mjs` (`--mcp-command`, `--require-browser`, Arm A purity)
 *
 * Run:
 *   node --test benchmarks/m2-harness/runtime/arm-b-session.test.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { HARNESS_DIR, rmQuiet } from "../acceptance/lib.mjs";
import {
  findLatestArmBMirror,
  redactSecrets,
  scrubChildEnv,
  startArmBSession,
} from "./arm-b-session.mjs";

const PREPARE_RUN_SCRIPT = path.join(HARNESS_DIR, "prepare-run.mjs");
const PREFLIGHT_SCRIPT = path.join(HARNESS_DIR, "preflight.mjs");
const SESSION_CLI_SCRIPT = path.join(HARNESS_DIR, "runtime", "arm-b-session.mjs");
const MIRROR_CACHE_ROOT = path.join(HARNESS_DIR, ".cache", "arm-b-runtime");

const tempDirs = [];
const activeSessions = [];

function createTempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function resolveCachedMirrorOrFail() {
  const mirrorDir = findLatestArmBMirror(MIRROR_CACHE_ROOT);
  assert.ok(
    mirrorDir && existsSync(path.join(mirrorDir, "mirror-manifest.json")),
    `Missing cached Arm B runtime mirror under ${MIRROR_CACHE_ROOT}. ` +
      `Build one first with: node benchmarks/m2-harness/overlays/arm-b/build-runtime-mirror.mjs`
  );
  return mirrorDir;
}

function getMirrorPevLauncher(mirrorDir) {
  const launcher = path.join(
    mirrorDir,
    "bin",
    process.platform === "win32" ? "pev.cmd" : "pev"
  );
  assert.ok(existsSync(launcher), `Missing mirror pev launcher at ${launcher}`);
  return launcher;
}

function runPrepare({ task, arm, runDir, mirrorDir = null }) {
  const args = [
    PREPARE_RUN_SCRIPT,
    "--task",
    task,
    "--arm",
    arm,
    "--run-dir",
    runDir,
    "--json",
  ];
  if (mirrorDir) {
    args.push("--arm-b-mirror", mirrorDir);
  }
  const res = spawnSync(process.execPath, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
  });
  assert.equal(
    res.status,
    0,
    `prepare-run failed (exit ${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`
  );
  return JSON.parse(res.stdout);
}

function runPreflight(args, { env = process.env } = {}) {
  const res = spawnSync(process.execPath, [PREFLIGHT_SCRIPT, ...args], {
    encoding: "utf8",
    env,
    windowsHide: true,
    timeout: 30_000,
  });
  let parsed = null;
  if ((res.stdout ?? "").trim().length > 0) {
    parsed = JSON.parse(res.stdout);
  }
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    parsed,
  };
}

function readDaemonSecretsForLeakAssertion(cloneDir) {
  const lockfilePath = path.join(cloneDir, ".pev", "daemon.json");
  assert.ok(existsSync(lockfilePath), `Expected .pev/daemon.json at ${lockfilePath}`);
  const reg = JSON.parse(readFileSync(lockfilePath, "utf8"));
  return [reg.mcpToken, reg.proxySecret, reg.nonce].filter(
    (v) => typeof v === "string" && v.length >= 8
  );
}

async function assertPortUnreachable(url) {
  let reachable = false;
  try {
    await fetch(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    reachable = true;
  } catch {
    reachable = false;
  }
  assert.equal(reachable, false, `Expected ${url} to be unreachable after stop()`);
}

after(async () => {
  while (activeSessions.length > 0) {
    const s = activeSessions.pop();
    await s.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmQuiet(tempDirs.pop());
  }
});

describe("arm-b-session: secret hygiene & environment scrubbing", () => {
  it("scrubs API keys, tokens, and PEV_* vars from child environments and redacts secrets", () => {
    const fakeKey = "sk-test1234567890abcdef123456";
    const scrubbed = scrubChildEnv({
      PATH: "/usr/bin",
      DEEPSEEK_API_KEY: fakeKey,
      PEV_BENCH_API_KEY: fakeKey,
      OPENAI_API_KEY: fakeKey,
      PEV_MCP_TOKEN: "secret_mcp_token_value",
      PEV_DAEMON_PROXY_SECRET: "secret_proxy_value",
      NODE_ENV: "production",
    });

    assert.equal(scrubbed.PATH, "/usr/bin");
    assert.equal(scrubbed.CI, "1");
    assert.equal(scrubbed.TZ, "UTC");
    assert.equal("DEEPSEEK_API_KEY" in scrubbed, false);
    assert.equal("PEV_BENCH_API_KEY" in scrubbed, false);
    assert.equal("OPENAI_API_KEY" in scrubbed, false);
    assert.equal("PEV_MCP_TOKEN" in scrubbed, false);
    assert.equal("PEV_DAEMON_PROXY_SECRET" in scrubbed, false);
    assert.equal("NODE_ENV" in scrubbed, false);

    const sample = `Authorization: Bearer super_secret_bearer Cookie: pev_session=abcdef1234567890 key=${fakeKey} raw=my_exact_daemon_token`;
    const redacted = redactSecrets(sample, ["my_exact_daemon_token"]);
    assert.equal(redacted.text.includes("super_secret_bearer"), false);
    assert.equal(redacted.text.includes("abcdef1234567890"), false);
    assert.equal(redacted.text.includes(fakeKey), false);
    assert.equal(redacted.text.includes("my_exact_daemon_token"), false);
    assert.ok(redacted.redactedCount >= 3);
  });
});

describe("arm-b-session & preflight integration", () => {
  it("1. Headless Arm B session (T2): starts daemon, passes preflight --mcp-command, enforces --require-browser negative check, stops cleanly", async () => {
    const mirrorDir = resolveCachedMirrorOrFail();
    const pevLauncher = getMirrorPevLauncher(mirrorDir);
    const runDir = createTempDir("pev-m2-armb-t2-");
    const readyFile = path.join(runDir, "session-ready.json");

    const prepared = runPrepare({
      task: "T2",
      arm: "B",
      runDir,
      mirrorDir,
    });
    const cloneDir = prepared.cloneDir;
    assert.ok(existsSync(path.join(cloneDir, "package.json")));

    const session = await startArmBSession({
      cloneDir,
      mirrorDir,
      mode: "headless",
      readyFile,
      timeoutMs: 45_000,
    });
    activeSessions.push(session);

    try {
      assert.equal(session.mode, "headless");
      assert.equal(session.browserAttached, false);
      assert.equal(session.vitePort, null);
      assert.equal(session.viteOrigin, null);
      assert.equal(session.connectedTabs, 0);
      assert.ok(Number.isInteger(session.pid) && session.pid > 0);
      assert.ok(Number.isInteger(session.daemonPort) && session.daemonPort > 0);
      assert.equal(path.resolve(session.mcpCommand), path.resolve(pevLauncher));
      assert.deepEqual(session.mcpArgs, ["mcp", "--root", path.resolve(cloneDir)]);

      const secrets = readDaemonSecretsForLeakAssertion(cloneDir);
      assert.ok(secrets.length >= 2, "Expected mcpToken and nonce in .pev/daemon.json");

      // Ready file exists and contains zero secrets
      assert.ok(existsSync(readyFile));
      const readyText = readFileSync(readyFile, "utf8");
      const readyJson = JSON.parse(readyText);
      assert.equal(readyJson.ready, true);
      assert.equal(readyJson.mode, "headless");
      assert.equal(readyJson.tokenLogged, false);
      for (const secret of secrets) {
        assert.equal(readyText.includes(secret), false, "Ready file must never contain daemon secrets");
      }

      // Logs summary contains zero secrets
      const logsText = JSON.stringify(session.getLogsSummary());
      for (const secret of secrets) {
        assert.equal(logsText.includes(secret), false, "Logs summary must never contain daemon secrets");
      }

      // Preflight with explicit --mcp-command pointing to mirror pev launcher
      const pf = runPreflight([
        "--clone",
        cloneDir,
        "--arm",
        "B",
        "--require-daemon",
        "--mcp-smoke",
        "--mcp-command",
        pevLauncher,
      ]);
      assert.equal(pf.status, 0, `preflight exited ${pf.status}:\n${pf.stderr}\n${pf.stdout}`);
      assert.equal(pf.parsed.pass, true);
      assert.equal(pf.parsed.runtimeReady, true);
      assert.equal(pf.parsed.tokenLogged, false);
      assert.equal(pf.parsed.mcp.toolsOk, true);
      assert.equal(pf.parsed.mcp.annotationsOk, true);
      assert.equal(pf.parsed.mcp.commandSource, "explicit");
      assert.equal(pf.parsed.daemon.healthy, true);
      for (const secret of secrets) {
        assert.equal(pf.stdout.includes(secret), false, "Preflight output must never contain daemon secrets");
      }

      // Preflight with explicit --mcp-command AND explicit --mcp-args JSON array
      const pfExplicitArgs = runPreflight([
        "--clone",
        cloneDir,
        "--arm",
        "B",
        "--require-daemon",
        "--mcp-smoke",
        "--mcp-command",
        pevLauncher,
        "--mcp-args",
        JSON.stringify(["mcp", "--root", cloneDir]),
      ]);
      assert.equal(pfExplicitArgs.status, 0, `explicit-args preflight exited ${pfExplicitArgs.status}:\n${pfExplicitArgs.stderr}`);
      assert.equal(pfExplicitArgs.parsed.pass, true);
      assert.equal(pfExplicitArgs.parsed.runtimeReady, true);
      assert.equal(pfExplicitArgs.parsed.mcp.toolsOk, true);
      assert.equal(pfExplicitArgs.parsed.mcp.annotationsOk, true);

      // Backward compatibility: preflight without --mcp-command still works
      const pfLegacy = runPreflight([
        "--clone",
        cloneDir,
        "--arm",
        "B",
        "--require-daemon",
        "--mcp-smoke",
      ]);
      assert.equal(pfLegacy.status, 0, `legacy preflight exited ${pfLegacy.status}:\n${pfLegacy.stderr}`);
      assert.equal(pfLegacy.parsed.pass, true);
      assert.equal(pfLegacy.parsed.runtimeReady, true);
      assert.equal(pfLegacy.parsed.mcp.commandSource, "repo_default");

      // Negative check: --require-browser must FAIL in headless mode (0 tabs connected)
      const pfNeedsBrowser = runPreflight([
        "--clone",
        cloneDir,
        "--arm",
        "B",
        "--require-daemon",
        "--require-browser",
        "--mcp-smoke",
        "--mcp-command",
        pevLauncher,
      ]);
      assert.equal(pfNeedsBrowser.status, 1);
      assert.equal(pfNeedsBrowser.parsed.pass, false);
      assert.equal(pfNeedsBrowser.parsed.runtimeReady, false);
      const browserCheck = pfNeedsBrowser.parsed.checks.find(
        (c) => c.id === "browser_tab_connected"
      );
      assert.ok(browserCheck, "Expected browser_tab_connected check");
      assert.equal(browserCheck.ok, false);
      assert.equal(browserCheck.required, true);
    } finally {
      await session.stop();
      const idx = activeSessions.indexOf(session);
      if (idx >= 0) activeSessions.splice(idx, 1);
    }

    await assertPortUnreachable(`http://127.0.0.1:${session.daemonPort}/health`);
  });

  it("2. Real Browser Arm B session (T1): opens /checkout in headless Chromium, attaches overlay, passes preflight --require-browser, stops cleanly", async () => {
    const mirrorDir = resolveCachedMirrorOrFail();
    const pevLauncher = getMirrorPevLauncher(mirrorDir);
    const runDir = createTempDir("pev-m2-armb-t1-");
    const readyFile = path.join(runDir, "browser-ready.json");

    const prepared = runPrepare({
      task: "T1",
      arm: "B",
      runDir,
      mirrorDir,
    });
    const cloneDir = prepared.cloneDir;

    const session = await startArmBSession({
      cloneDir,
      mirrorDir,
      mode: "browser",
      route: "/checkout",
      readyFile,
      timeoutMs: 60_000,
    });
    activeSessions.push(session);

    try {
      assert.equal(session.mode, "browser");
      assert.equal(session.browserAttached, true);
      assert.ok(session.connectedTabs >= 1, `Expected connectedTabs >= 1, got ${session.connectedTabs}`);
      assert.ok(Number.isInteger(session.vitePort) && session.vitePort > 0);
      assert.equal(session.viteOrigin, `http://127.0.0.1:${session.vitePort}`);
      assert.ok(Number.isInteger(session.daemonPort) && session.daemonPort > 0);

      const secrets = readDaemonSecretsForLeakAssertion(cloneDir);
      const readyText = readFileSync(readyFile, "utf8");
      const readyJson = JSON.parse(readyText);
      assert.equal(readyJson.ready, true);
      assert.equal(readyJson.mode, "browser");
      assert.equal(readyJson.browserAttached, true);
      assert.ok(readyJson.connectedTabs >= 1);
      assert.equal(readyJson.route, "/checkout");
      assert.equal(readyJson.tokenLogged, false);
      for (const secret of secrets) {
        assert.equal(readyText.includes(secret), false, "Browser ready file must never contain daemon secrets");
      }

      const logsSummary = session.getLogsSummary();
      assert.equal(logsSummary.tokenLogged, false);
      const logsSerialized = JSON.stringify(logsSummary);
      for (const secret of secrets) {
        assert.equal(logsSerialized.includes(secret), false, "Browser logs summary must never contain daemon secrets");
      }

      // Preflight with --require-daemon --require-browser --mcp-smoke --mcp-command
      const pf = runPreflight([
        "--clone",
        cloneDir,
        "--arm",
        "B",
        "--require-daemon",
        "--require-browser",
        "--mcp-smoke",
        "--mcp-command",
        pevLauncher,
      ]);
      assert.equal(pf.status, 0, `browser preflight exited ${pf.status}:\n${pf.stderr}\n${pf.stdout}`);
      assert.equal(pf.parsed.pass, true);
      assert.equal(pf.parsed.runtimeReady, true);
      assert.equal(pf.parsed.tokenLogged, false);
      assert.equal(pf.parsed.mcp.toolsOk, true);
      assert.equal(pf.parsed.mcp.annotationsOk, true);
      assert.equal(pf.parsed.daemon.healthy, true);
      assert.ok((pf.parsed.daemon.health?.connectedTabs ?? 0) >= 1);

      const browserCheck = pf.parsed.checks.find((c) => c.id === "browser_tab_connected");
      assert.ok(browserCheck, "Expected browser_tab_connected in checks");
      assert.equal(browserCheck.ok, true);
      assert.equal(browserCheck.required, true);

      const runtimeBrowserCheck = pf.parsed.runtimeChecks.find(
        (c) => c.id === "browser_tab_connected"
      );
      assert.ok(runtimeBrowserCheck, "Expected browser_tab_connected in runtimeChecks");
      assert.equal(runtimeBrowserCheck.ok, true);

      for (const secret of secrets) {
        assert.equal(pf.stdout.includes(secret), false, "Browser preflight must never contain daemon secrets");
      }
    } finally {
      await session.stop();
      const idx = activeSessions.indexOf(session);
      if (idx >= 0) activeSessions.splice(idx, 1);
    }

    // Verify zero lingering daemon or Vite processes after stop()
    await assertPortUnreachable(`http://127.0.0.1:${session.daemonPort}/health`);
    await assertPortUnreachable(`${session.viteOrigin}/`);
  });

  it("3. Arm A purity guard: preflight --arm A passes with runtimeReady=true and arm-b-session refuses Arm A clones", async () => {
    const mirrorDir = resolveCachedMirrorOrFail();
    const runDir = createTempDir("pev-m2-arma-t2-");

    const prepared = runPrepare({
      task: "T2",
      arm: "A",
      runDir,
    });
    const cloneDir = prepared.cloneDir;

    // Run preflight --arm A with clean env (no PEV_* from test runner shell)
    const pf = runPreflight(["--clone", cloneDir, "--arm", "A"], {
      env: scrubChildEnv(process.env),
    });
    assert.equal(pf.status, 0, `Arm A preflight exited ${pf.status}:\n${pf.stderr}\n${pf.stdout}`);
    assert.equal(pf.parsed.arm, "A");
    assert.equal(pf.parsed.pass, true);
    assert.equal(pf.parsed.runtimeReady, true);
    assert.equal(pf.parsed.tokenLogged, false);

    // Arm A must reject Arm B-only preflight flags
    const pfRejected = runPreflight(
      ["--clone", cloneDir, "--arm", "A", "--require-browser"],
      { env: scrubChildEnv(process.env) }
    );
    assert.equal(pfRejected.status, 2);

    // startArmBSession must refuse an Arm A clone
    await assert.rejects(
      () =>
        startArmBSession({
          cloneDir,
          mirrorDir,
          mode: "headless",
          timeoutMs: 10_000,
        }),
      /Arm B overlay marker/i
    );
  });

  it("4. Standalone CLI invocation writes ready-file without secrets and exits cleanly on shutdown", async () => {
    const mirrorDir = resolveCachedMirrorOrFail();
    const runDir = createTempDir("pev-m2-armb-cli-");
    const readyFile = path.join(runDir, "cli-ready.json");

    const prepared = runPrepare({
      task: "T2",
      arm: "B",
      runDir,
      mirrorDir,
    });
    const cloneDir = prepared.cloneDir;

    const child = spawn(
      process.execPath,
      [
        SESSION_CLI_SCRIPT,
        "--clone",
        cloneDir,
        "--mirror",
        mirrorDir,
        "--mode",
        "headless",
        "--ready-file",
        readyFile,
        "--timeout-ms",
        "30000",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      }
    );

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });

    let readyJson = null;
    try {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          assert.fail(`arm-b-session CLI exited early (${child.exitCode}):\nstdout: ${stdout}\nstderr: ${stderr}`);
        }
        const firstLine = stdout.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
        if (firstLine && existsSync(readyFile)) {
          readyJson = JSON.parse(firstLine);
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }

      assert.ok(readyJson, `Timed out waiting for CLI ready output:\nstdout: ${stdout}\nstderr: ${stderr}`);
      assert.equal(readyJson.ready, true);
      assert.equal(readyJson.mode, "headless");
      assert.equal(readyJson.tokenLogged, false);
      assert.ok(Number.isInteger(readyJson.daemonPort) && readyJson.daemonPort > 0);

      const secrets = readDaemonSecretsForLeakAssertion(cloneDir);
      const readyFileText = readFileSync(readyFile, "utf8");
      for (const secret of secrets) {
        assert.equal(stdout.includes(secret), false, "CLI stdout must never contain daemon secrets");
        assert.equal(stderr.includes(secret), false, "CLI stderr must never contain daemon secrets");
        assert.equal(readyFileText.includes(secret), false, "CLI ready-file must never contain daemon secrets");
      }

      const healthRes = await fetch(`http://127.0.0.1:${readyJson.daemonPort}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(healthRes.ok, true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32" && child.pid) {
          spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 5000,
          });
        } else {
          child.kill("SIGTERM");
        }
        await new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          const t = setTimeout(resolve, 4000);
          child.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    }

    if (readyJson?.daemonPort) {
      await assertPortUnreachable(`http://127.0.0.1:${readyJson.daemonPort}/health`);
    }
  });
});
