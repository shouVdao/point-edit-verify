#!/usr/bin/env node
/**
 * Standalone external-project release verification script.
 *
 * Installs the packed GitHub Release `@pev/*` tarballs into brand-new temp projects
 * OUTSIDE this monorepo (zero workspace:* links, zero packageExtensions hacks) and
 * verifies all 3 supported standalone paths:
 *   1. SHA-256 integrity of every tarball against `release-manifest.json`.
 *   2. React + Vite project: `pnpm install` via `pnpm-workspace.yaml` overrides,
 *      `pev --help`, zero-leak production `vite build`, real Vite dev server +
 *      `/__pev/boot.js` (zero `node:`) + JSX `data-pev-loc` instrumentation.
 *   3. Vue 3 + Vite project: `pnpm install` via `pnpm-workspace.yaml` overrides,
 *      zero-leak production `vite build`, real Vite dev server + `/__pev/boot.js`
 *      (zero `node:`) + Vue SFC `data-pev-loc` instrumentation.
 *   4. Pure-backend headless project (zero Vite/React/Vue): `pnpm install`,
 *      explicit non-headless failure when Vite is absent, `pev dev --headless
 *      --enable-mode headless_context` + `pev health` + `pev mcp` dynamic loading
 *      of optional peer `@pev/mcp` returning all 8 read-only tools and `.agent/skill`.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

function parseArgs(argv) {
  const opts = { releaseDir: undefined, keepTemp: false, offline: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--keep-temp") {
      opts.keepTemp = true;
      continue;
    }
    if (arg === "--offline") {
      opts.offline = true;
      continue;
    }
    if (arg === "--release-dir") {
      const val = argv[i + 1];
      if (!val || val.startsWith("--")) {
        throw new Error("Missing value for --release-dir.");
      }
      opts.releaseDir = path.resolve(REPO_ROOT, val);
      i += 1;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "Usage: node scripts/verify-release-install.mjs [--release-dir <dir>] [--offline] [--keep-temp]\n"
      );
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function resolveDefaultReleaseDir() {
  const daemonPkg = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "packages/daemon/package.json"), "utf8")
  );
  return path.join(REPO_ROOT, "release", `v${daemonPkg.version}`);
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function runCommandSync(cmd, args, cwd, extraEnv = {}) {
  const env = { ...process.env, CI: "1", ...extraEnv };
  const isWin = process.platform === "win32";
  const actualCmd = isWin && cmd.endsWith(".cmd") ? "cmd.exe" : cmd;
  const actualArgs = isWin && cmd.endsWith(".cmd") ? ["/d", "/s", "/c", cmd, ...args] : args;
  const res = spawnSync(actualCmd, actualArgs, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return res;
}

function runPnpmSync(args, cwd) {
  const cmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const res = runCommandSync(cmd, args, cwd);
  if (res.status !== 0) {
    throw new Error(
      `pnpm ${args.join(" ")} failed (exit ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
    );
  }
  return res;
}

function resolveBin(projectDir, binName) {
  return path.join(
    projectDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? `${binName}.cmd` : binName
  );
}

function spawnBin(projectDir, binName, args, extraEnv = {}) {
  const binPath = resolveBin(projectDir, binName);
  if (!existsSync(binPath)) {
    throw new Error(`Expected installed CLI binary at ${binPath}`);
  }
  const env = { ...process.env, ...extraEnv };
  if (process.platform === "win32") {
    return spawn("cmd.exe", ["/d", "/s", "/c", binPath, ...args], {
      cwd: projectDir,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
  return spawn(binPath, args, {
    cwd: projectDir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

async function waitForFile(filePath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      try {
        const raw = readFileSync(filePath, "utf8");
        if (raw.trim().length > 0) return raw;
      } catch {
        // Retry until atomic write finishes.
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for file ${filePath}`);
}

async function terminateProcess(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  } else {
    child.kill("SIGTERM");
  }
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function collectFilesRecursive(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(abs));
    } else if (entry.isFile()) {
      results.push(abs);
    }
  }
  return results;
}

async function runMcpStdioSmoke(
  projectDir,
  expectedVersion,
  targetFile = "src/App.tsx"
) {
  const child = spawnBin(projectDir, "pev", ["mcp", "--root", projectDir]);
  let stderr = "";
  let buffer = "";
  const responses = new Map();
  const waiters = new Map();

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined) {
        responses.set(msg.id, msg);
        const resolve = waiters.get(msg.id);
        if (resolve) {
          waiters.delete(msg.id);
          resolve(msg);
        }
      }
    }
  });

  const request = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`MCP request "${method}" timed out. stderr:\n${stderr}`));
      }, 10_000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
      );
    });

  try {
    const initRes = await request(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "release-verify", version: "1.0.0" },
    });
    if (initRes.error) {
      throw new Error(`MCP initialize failed: ${JSON.stringify(initRes.error)}`);
    }
    if (initRes.result?.serverInfo?.version !== expectedVersion) {
      throw new Error(
        `MCP serverInfo.version mismatch: expected ${expectedVersion}, got ${initRes.result?.serverInfo?.version}`
      );
    }

    const listRes = await request(2, "tools/list", {});
    const tools = listRes.result?.tools ?? [];
    if (tools.length !== 8) {
      throw new Error(`Expected 8 read-only MCP tools, got ${tools.length}`);
    }
    for (const tool of tools) {
      if (
        tool.annotations?.readOnlyHint !== true ||
        tool.annotations?.destructiveHint !== false ||
        tool.annotations?.openWorldHint !== false
      ) {
        throw new Error(`Tool "${tool.name}" violated read-only MCP annotations.`);
      }
    }

    const ctxRes = await request(3, "tools/call", {
      name: "pev_get_feature_context",
      arguments: { file: targetFile, includeContent: true },
    });
    if (ctxRes.result?.isError === true) {
      throw new Error(`pev_get_feature_context returned isError: ${JSON.stringify(ctxRes.result)}`);
    }
    const text = ctxRes.result?.content?.[0]?.text ?? "";
    const parsed = JSON.parse(text);
    if (
      parsed.trustLevel !== "repo_advisory" ||
      !Array.isArray(parsed.skills) ||
      parsed.skills.length !== 1
    ) {
      throw new Error(`Unexpected pev_get_feature_context result: ${text}`);
    }
    if (!String(parsed.skills[0].content ?? "").includes("Release smoke invariant")) {
      throw new Error(`Expected Skill content from external project, got: ${text}`);
    }

    child.stdin.end();
    await terminateProcess(child);
    return { toolCount: tools.length, matchedSkills: parsed.skills.length };
  } catch (error) {
    await terminateProcess(child);
    throw error;
  }
}

async function runRealViteSmoke(projectDir) {
  const smokeScript = path.join(projectDir, "verify-vite-runtime.mjs");
  writeFileSync(
    smokeScript,
    `
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import { pevVitePlugin } from "@pev/vite";
import { PevDaemon } from "@pev/daemon";

const daemon = new PevDaemon({
  projectRoot: process.cwd(),
  port: 0,
  requireProxySecret: true,
});
const reg = await daemon.start();
const server = await createServer({
  root: process.cwd(),
  configFile: false,
  logLevel: "silent",
  server: { host: "127.0.0.1", port: 0, strictPort: false },
  plugins: [
    pevVitePlugin({ daemonPort: reg.port, proxySecret: daemon.proxySecret }),
    react(),
  ],
});

try {
  await server.listen();
  const address = server.httpServer?.address();
  const vitePort = typeof address === "object" && address ? address.port : 0;
  if (!vitePort) throw new Error("Failed to determine Vite listening port.");
  daemon.setVitePort(vitePort);

  const bootRes = await fetch(\`http://127.0.0.1:\${vitePort}/__pev/boot.js\`);
  if (bootRes.status !== 200) {
    throw new Error(\`Expected /__pev/boot.js HTTP 200, got \${bootRes.status}\`);
  }
  const bootText = await bootRes.text();
  if (bootText.length < 10_000) {
    throw new Error(\`Unexpectedly small /__pev/boot.js payload: \${bootText.length} bytes\`);
  }
  if (/(?:from|require|import)\\s*\\(?["']node:/.test(bootText)) {
    throw new Error("/__pev/boot.js contains forbidden node: import");
  }

  const appRes = await fetch(\`http://127.0.0.1:\${vitePort}/src/App.tsx\`);
  if (appRes.status !== 200) {
    throw new Error(\`Expected /src/App.tsx HTTP 200, got \${appRes.status}\`);
  }
  const appJs = await appRes.text();
  if (!appJs.includes("data-pev-loc")) {
    throw new Error("Expected transformed /src/App.tsx to contain data-pev-loc instrumentation.");
  }

  process.stdout.write(JSON.stringify({ ok: true, vitePort, bootBytes: bootText.length }) + "\\n");
} finally {
  await server.close();
  await daemon.stop();
}
`,
    "utf8"
  );

  const res = runCommandSync(process.execPath, [smokeScript], projectDir);
  if (res.status !== 0) {
    throw new Error(
      `Standalone Vite+Daemon smoke failed (exit ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
    );
  }
  const line = res.stdout.trim().split(/\r?\n/).pop() ?? "{}";
  return JSON.parse(line);
}

async function runRealVueViteSmoke(projectDir) {
  const smokeScript = path.join(projectDir, "verify-vue-vite-runtime.mjs");
  writeFileSync(
    smokeScript,
    `
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import { pevVitePlugin } from "@pev/vite";
import { PevDaemon } from "@pev/daemon";

const daemon = new PevDaemon({
  projectRoot: process.cwd(),
  port: 0,
  requireProxySecret: true,
});
const reg = await daemon.start();
const server = await createServer({
  root: process.cwd(),
  configFile: false,
  logLevel: "silent",
  server: { host: "127.0.0.1", port: 0, strictPort: false },
  plugins: [
    pevVitePlugin({ daemonPort: reg.port, proxySecret: daemon.proxySecret }),
    vue(),
  ],
});

try {
  await server.listen();
  const address = server.httpServer?.address();
  const vitePort = typeof address === "object" && address ? address.port : 0;
  if (!vitePort) throw new Error("Failed to determine Vue Vite listening port.");
  daemon.setVitePort(vitePort);

  const bootRes = await fetch(\`http://127.0.0.1:\${vitePort}/__pev/boot.js\`);
  if (bootRes.status !== 200) {
    throw new Error(\`Expected /__pev/boot.js HTTP 200, got \${bootRes.status}\`);
  }
  const bootText = await bootRes.text();
  if (bootText.length < 10_000) {
    throw new Error(\`Unexpectedly small /__pev/boot.js payload: \${bootText.length} bytes\`);
  }
  if (/(?:from|require|import)\\s*\\(?["']node:/.test(bootText)) {
    throw new Error("/__pev/boot.js contains forbidden node: import");
  }

  const appRes = await fetch(\`http://127.0.0.1:\${vitePort}/src/App.vue\`);
  if (appRes.status !== 200) {
    throw new Error(\`Expected /src/App.vue HTTP 200, got \${appRes.status}\`);
  }
  const appJs = await appRes.text();
  if (!appJs.includes("data-pev-loc")) {
    throw new Error("Expected transformed /src/App.vue to contain data-pev-loc instrumentation.");
  }

  process.stdout.write(JSON.stringify({ ok: true, vitePort, bootBytes: bootText.length }) + "\\n");
} finally {
  await server.close();
  await daemon.stop();
}
`,
    "utf8"
  );

  const res = runCommandSync(process.execPath, [smokeScript], projectDir);
  if (res.status !== 0) {
    throw new Error(
      `Standalone Vue Vite+Daemon smoke failed (exit ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
    );
  }
  const line = res.stdout.trim().split(/\r?\n/).pop() ?? "{}";
  return JSON.parse(line);
}

function copyVerifiedTarballs(releaseDir, manifest, projectDir) {
  const tarballDir = path.join(projectDir, "pev-tarballs");
  mkdirSync(tarballDir, { recursive: true });
  const overrides = {};
  for (const pkg of manifest.packages) {
    const src = path.join(releaseDir, pkg.filename);
    const dest = path.join(tarballDir, pkg.filename);
    if (!existsSync(src)) {
      throw new Error(`Missing release tarball ${src}`);
    }
    const actualHash = sha256File(src);
    if (actualHash !== pkg.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${pkg.filename}: expected ${pkg.sha256}, got ${actualHash}`
      );
    }
    copyFileSync(src, dest);
    overrides[pkg.name] = `file:./pev-tarballs/${pkg.filename}`;
  }
  const pnpmWorkspaceYaml = [
    "overrides:",
    ...Object.entries(overrides).map(([name, target]) => `  "${name}": "${target}"`),
    "",
  ].join("\n");
  writeFileSync(
    path.join(projectDir, "pnpm-workspace.yaml"),
    pnpmWorkspaceYaml,
    "utf8"
  );
  return overrides;
}

function verifyZeroLeakProdBuild(projectDir) {
  runPnpmSync(["run", "build"], projectDir);
  const distFiles = collectFilesRecursive(path.join(projectDir, "dist"));
  if (distFiles.length === 0) {
    throw new Error(`vite build produced zero dist files in ${projectDir}.`);
  }
  for (const file of distFiles) {
    const text = readFileSync(file, "utf8");
    if (text.includes("data-pev-") || text.includes("/__pev/")) {
      throw new Error(`Production build leaked PEV marker in ${file}`);
    }
  }
  return distFiles.length;
}

async function verifyVueStandaloneProject(releaseDir, manifest, installArgs, projectDir) {
  copyVerifiedTarballs(releaseDir, manifest, projectDir);
  const refVuePkg = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "examples/vue-vite-probe/package.json"), "utf8")
  );
  writeFileSync(
    path.join(projectDir, "package.json"),
    `${JSON.stringify(
      {
        name: "pev-external-vue-smoke",
        version: "0.0.0",
        private: true,
        type: "module",
        scripts: { build: "vite build", pev: "pev dev" },
        dependencies: { vue: refVuePkg.dependencies.vue },
        devDependencies: {
          "@pev/daemon": `file:./pev-tarballs/pev-daemon-${manifest.version}.tgz`,
          "@pev/vite": `file:./pev-tarballs/pev-vite-${manifest.version}.tgz`,
          "@vitejs/plugin-vue": refVuePkg.devDependencies["@vitejs/plugin-vue"],
          vite: refVuePkg.devDependencies.vite,
        },
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  writeFileSync(
    path.join(projectDir, "vite.config.ts"),
    `import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { pevVitePlugin } from "@pev/vite";

export default defineConfig({
  plugins: [pevVitePlugin(), vue()],
});
`,
    "utf8"
  );
  writeFileSync(
    path.join(projectDir, "index.html"),
    `<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8" /><title>PEV Vue External Smoke</title></head>
  <body><div id="app"></div><script type="module" src="/src/main.ts"></script></body>
</html>
`,
    "utf8"
  );
  mkdirSync(path.join(projectDir, "src"), { recursive: true });
  writeFileSync(
    path.join(projectDir, "src/main.ts"),
    `import { createApp } from "vue";
import App from "./App.vue";
createApp(App).mount("#app");
`,
    "utf8"
  );
  writeFileSync(
    path.join(projectDir, "src/App.vue"),
    `<template>
  <main class="p-4">
    <button type="button" class="px-4 py-2">Submit Vue Order</button>
  </main>
</template>
`,
    "utf8"
  );

  process.stdout.write(
    `[release:verify] Installing v${manifest.version} tarballs into standalone Vue 3 project ${projectDir}...\n`
  );
  runPnpmSync(installArgs, projectDir);
  const vueProdBuildFiles = verifyZeroLeakProdBuild(projectDir);
  const vueViteStats = await runRealVueViteSmoke(projectDir);
  return { vueProdBuildFiles, vueBootBytes: vueViteStats.bootBytes };
}

async function verifyPureBackendHeadlessProject(
  releaseDir,
  manifest,
  installArgs,
  projectDir
) {
  copyVerifiedTarballs(releaseDir, manifest, projectDir);
  writeFileSync(
    path.join(projectDir, "package.json"),
    `${JSON.stringify(
      {
        name: "pev-external-headless-smoke",
        version: "0.0.0",
        private: true,
        type: "module",
        scripts: { pev: "pev dev --headless" },
        devDependencies: {
          "@pev/daemon": `file:./pev-tarballs/pev-daemon-${manifest.version}.tgz`,
          "@pev/mcp": `file:./pev-tarballs/pev-mcp-${manifest.version}.tgz`,
        },
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  mkdirSync(path.join(projectDir, "src"), { recursive: true });
  writeFileSync(
    path.join(projectDir, "src/service.ts"),
    `export function chargeOnce(id: string) { return { id, charged: true }; }\n`,
    "utf8"
  );
  mkdirSync(path.join(projectDir, ".agent/skill"), { recursive: true });
  writeFileSync(
    path.join(projectDir, ".agent/skill/demo.md"),
    `# Backend Feature Skill\n\n- Release smoke invariant: chargeOnce must remain idempotent.\n`,
    "utf8"
  );
  writeFileSync(
    path.join(projectDir, ".agent/skill/feature-map.json"),
    `${JSON.stringify(
      {
        version: 1,
        skillDir: ".agent/skill",
        rules: [
          {
            id: "backend-service",
            source: "declared",
            files: ["src/service.ts"],
            skills: [".agent/skill/demo.md"],
          },
        ],
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  process.stdout.write(
    `[release:verify] Installing v${manifest.version} tarballs into standalone pure-backend headless project ${projectDir}...\n`
  );
  runPnpmSync(installArgs, projectDir);

  // Confirm running non-headless `pev dev` without Vite fails cleanly with a clear error message.
  const noViteRes = runCommandSync(
    resolveBin(projectDir, "pev"),
    ["dev", "--root", projectDir, "--daemon-port", "0"],
    projectDir
  );
  if (noViteRes.status === 0) {
    throw new Error(
      "Expected non-headless `pev dev` without Vite installed to fail explicitly, but it exited 0."
    );
  }
  const combinedErr = `${noViteRes.stdout}\n${noViteRes.stderr}`;
  if (!/vite/i.test(combinedErr)) {
    throw new Error(
      `Expected non-headless pev dev failure to mention missing Vite, got:\n${combinedErr}`
    );
  }
  rmSync(path.join(projectDir, ".pev"), { recursive: true, force: true });

  // Now launch `pev dev --headless --enable-mode headless_context` and verify health + MCP.
  const headlessChild = spawnBin(projectDir, "pev", [
    "dev",
    "--root",
    projectDir,
    "--headless",
    "--daemon-port",
    "0",
    "--enable-mode",
    "headless_context",
  ]);
  let headlessStderr = "";
  headlessChild.stderr.on("data", (chunk) => {
    headlessStderr += chunk.toString("utf8");
  });

  try {
    const lockfilePath = path.join(projectDir, ".pev/daemon.json");
    await waitForFile(lockfilePath, 15_000);

    const healthRes = runCommandSync(
      resolveBin(projectDir, "pev"),
      ["health", "--root", projectDir],
      projectDir
    );
    if (healthRes.status !== 0) {
      throw new Error(
        `Pure-backend pev health failed (exit ${healthRes.status}):\n${healthRes.stderr}\nDaemon stderr:\n${headlessStderr}`
      );
    }
    const healthJson = JSON.parse(healthRes.stdout);
    if (healthJson.ok !== true || healthJson.enabledModes?.headlessContext !== true) {
      throw new Error(`Unexpected pure-backend pev health payload: ${healthRes.stdout}`);
    }

    const mcpStats = await runMcpStdioSmoke(
      projectDir,
      manifest.version,
      "src/service.ts"
    );
    return { mcpToolCount: mcpStats.toolCount, matchedSkills: mcpStats.matchedSkills };
  } finally {
    await terminateProcess(headlessChild);
    rmSync(path.join(projectDir, ".pev"), { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const releaseDir = opts.releaseDir ?? resolveDefaultReleaseDir();
  const manifestPath = path.join(releaseDir, "release-manifest.json");

  if (!existsSync(manifestPath)) {
    throw new Error(
      `Missing ${manifestPath}. Run "pnpm release:pack" before "pnpm release:verify".`
    );
  }

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "pev-release-verify-"));
  const reactDir = path.join(tempRoot, "react-app");
  const vueDir = path.join(tempRoot, "vue-app");
  const backendDir = path.join(tempRoot, "backend-headless");
  mkdirSync(reactDir, { recursive: true });
  mkdirSync(vueDir, { recursive: true });
  mkdirSync(backendDir, { recursive: true });

  const installArgs = [
    "install",
    "--no-frozen-lockfile",
    "--ignore-scripts",
    opts.offline ? "--offline" : "--prefer-offline",
  ];

  try {
    // 1. Copy & verify SHA-256 of tarballs into React standalone project.
    copyVerifiedTarballs(releaseDir, manifest, reactDir);

    // Read pinned versions from repo's example app so offline pnpm store hits cleanly.
    const refExamplePkg = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "examples/react-vite-tw/package.json"), "utf8")
    );

    // 2. Scaffold a completely standalone external React + Vite project.
    const externalPkg = {
      name: "pev-external-release-smoke",
      version: "0.0.0",
      private: true,
      type: "module",
      scripts: {
        build: "vite build",
        pev: "pev dev",
      },
      dependencies: {
        react: refExamplePkg.dependencies.react,
        "react-dom": refExamplePkg.dependencies["react-dom"],
      },
      devDependencies: {
        "@pev/daemon": `file:./pev-tarballs/pev-daemon-${manifest.version}.tgz`,
        "@pev/mcp": `file:./pev-tarballs/pev-mcp-${manifest.version}.tgz`,
        "@pev/vite": `file:./pev-tarballs/pev-vite-${manifest.version}.tgz`,
        "@vitejs/plugin-react": refExamplePkg.devDependencies["@vitejs/plugin-react"],
        vite: refExamplePkg.devDependencies.vite,
      },
    };
    writeFileSync(
      path.join(reactDir, "package.json"),
      `${JSON.stringify(externalPkg, null, 2)}\n`,
      "utf8"
    );
    writeFileSync(
      path.join(reactDir, "vite.config.ts"),
      `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { pevVitePlugin } from "@pev/vite";

export default defineConfig({
  plugins: [pevVitePlugin(), react()],
});
`,
      "utf8"
    );
    writeFileSync(
      path.join(reactDir, "index.html"),
      `<!doctype html>
<html lang="en">
  <head><meta charset="UTF-8" /><title>PEV External Smoke</title></head>
  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>
</html>
`,
      "utf8"
    );
    mkdirSync(path.join(reactDir, "src"), { recursive: true });
    writeFileSync(
      path.join(reactDir, "src/main.tsx"),
      `import { createRoot } from "react-dom/client";
import { App } from "./App";
createRoot(document.getElementById("root")!).render(<App />);
`,
      "utf8"
    );
    writeFileSync(
      path.join(reactDir, "src/App.tsx"),
      `export function App() {
  return (
    <main className="p-4">
      <button className="px-4 py-2">Submit Order</button>
    </main>
  );
}
`,
      "utf8"
    );

    // 3. Install React project via standard pnpm install (NO packageExtensions hacks!).
    process.stdout.write(
      `[release:verify] Installing v${manifest.version} tarballs into standalone React project ${reactDir}...\n`
    );
    runPnpmSync(installArgs, reactDir);

    // 4. Verify installed `pev --help` CLI entrypoint.
    const helpRes = runCommandSync(resolveBin(reactDir, "pev"), ["--help"], reactDir);
    if (
      helpRes.status !== 0 ||
      !helpRes.stdout.includes("pev dev") ||
      !helpRes.stdout.includes("pev report pack")
    ) {
      throw new Error(
        `Installed pev --help check failed (exit ${helpRes.status}):\n${helpRes.stdout}\n${helpRes.stderr}`
      );
    }

    // 5. Verify React production `vite build` zero-leak guarantee + real Vite dev server.
    const reactProdBuildFiles = verifyZeroLeakProdBuild(reactDir);
    const reactViteStats = await runRealViteSmoke(reactDir);

    // 6. Verify Vue 3 standalone external project (install + zero-leak build + real Vite dev server).
    const vueStats = await verifyVueStandaloneProject(
      releaseDir,
      manifest,
      installArgs,
      vueDir
    );

    // 7. Verify pure-backend headless project (zero Vite/React/Vue; explicit error without --headless;
    //    `pev dev --headless` + `pev health` + optional peer `@pev/mcp` 8 read-only tools).
    const backendStats = await verifyPureBackendHeadlessProject(
      releaseDir,
      manifest,
      installArgs,
      backendDir
    );

    process.stdout.write(
      `[release:verify] OK: standalone v${manifest.version} 3-path install verified ` +
        `(tarballs=${manifest.packages.length}, reactProdFiles=${reactProdBuildFiles} zero-leak, ` +
        `reactBootBytes=${reactViteStats.bootBytes}, vueProdFiles=${vueStats.vueProdBuildFiles} zero-leak, ` +
        `vueBootBytes=${vueStats.vueBootBytes}, headlessMcpTools=${backendStats.mcpToolCount})\n`
    );
  } finally {
    if (!opts.keepTemp) {
      rmSync(tempRoot, { recursive: true, force: true });
    } else {
      process.stdout.write(`[release:verify] Kept temp projects at ${tempRoot}\n`);
    }
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[release:verify] FAILED: ${message}\n`);
  process.exit(1);
});
