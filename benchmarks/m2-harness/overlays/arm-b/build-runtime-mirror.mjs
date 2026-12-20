#!/usr/bin/env node
/**
 * Builds a commit-pinned, offline Arm B runtime mirror for PEV M2 benchmarks:
 *   1. Verifies pre-built `dist/` artifacts and zero `node:` references in `packages/overlay/dist/boot.js`;
 *   2. Packs the 8 `@pev/*` packages into deterministic local tarballs `<outDir>/tarballs/<short>-<version>.tgz`;
 *   3. Assembles an isolated offline `node_modules` mirror at `<outDir>/workspace/node_modules`
 *      starting from S0's frozen `package.json` + `pnpm-lock.yaml` with `overrides` pointing all
 *      internal `@pev/*` edges to the local tarballs and `packageExtensions` wiring `@pev/mcp` for
 *      `pev mcp` dynamic loading — leaving S0 and Arm A completely untouched;
 *   4. Creates an isolated `pev` launcher directory `<outDir>/bin/` (never modifies global PATH);
 *   5. Runs smoke checks (`@pev/vite` import, `pev --help`, `@pev/mcp` bridge presence) and writes
 *      `<outDir>/mirror-manifest.json`.
 *
 * Usage:
 *   node benchmarks/m2-harness/overlays/arm-b/build-runtime-mirror.mjs \
 *     [--out-dir <dir>] [--s0 <S0 dir>] [--pev-commit <sha>] [--force] [--json]
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  DEFAULT_S0,
  HARNESS_DIR,
  REPO_ROOT,
  readJsonSafe,
  sha256File,
  stamp,
  toPosix,
  writeJsonAtomic,
} from "../../acceptance/lib.mjs";

const PEV_PACKAGES = [
  { name: "@pev/protocol", short: "protocol", dir: "packages/protocol" },
  { name: "@pev/core", short: "core", dir: "packages/core" },
  { name: "@pev/adapter-react", short: "adapter-react", dir: "packages/adapters/react" },
  { name: "@pev/adapter-vue", short: "adapter-vue", dir: "packages/adapters/vue" },
  { name: "@pev/overlay", short: "overlay", dir: "packages/overlay" },
  { name: "@pev/vite", short: "vite", dir: "packages/vite" },
  { name: "@pev/daemon", short: "daemon", dir: "packages/daemon" },
  { name: "@pev/mcp", short: "mcp", dir: "packages/integrations/mcp" },
];

const HELP = `build-runtime-mirror.mjs — build offline Arm B tarball set & frozen node_modules mirror

Usage:
  node benchmarks/m2-harness/overlays/arm-b/build-runtime-mirror.mjs [options]

Options:
  --out-dir <dir>        Mirror output dir (default benchmarks/m2-harness/.cache/arm-b-runtime/<pevCommit>)
  --s0 <dir>             S0 benchmark directory (default benchmarks/midsize-commerce-probe)
  --pev-commit <sha>     Pin commit label (default: git HEAD short sha)
  --force                Rebuild even if mirror-manifest.json already exists
  --json                 Print only JSON summary
  --help                 Show this help
`;

function parseArgs(argv) {
  const args = { force: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      args.help = true;
      continue;
    }
    if (token === "--force") {
      args.force = true;
      continue;
    }
    if (token === "--json") {
      args.json = true;
      continue;
    }
    if (["--out-dir", "--s0", "--pev-commit"].includes(token)) {
      const val = argv[i + 1];
      if (!val || val.startsWith("--")) {
        throw new Error(`Missing value for ${token}`);
      }
      args[token.slice(2)] = val;
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

function runPnpm(args, cwd) {
  const env = { ...process.env, CI: "1" };
  if (process.platform === "win32") {
    const res = spawnSync("cmd.exe", ["/d", "/s", "/c", "pnpm.cmd", ...args], {
      cwd,
      env,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    });
    return {
      status: res.status ?? 1,
      stdout: (res.stdout ?? "").trim(),
      stderr: (res.stderr ?? "").trim(),
      error: res.error ? String(res.error.message ?? res.error) : null,
    };
  }
  const res = spawnSync("pnpm", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
    error: res.error ? String(res.error.message ?? res.error) : null,
  };
}

function resolveDefaultPevCommit() {
  const res = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "--short=12", "HEAD"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status === 0 && (res.stdout ?? "").trim().length > 0) {
    return res.stdout.trim();
  }
  return "local";
}

function verifyBuiltPackages() {
  const bootJsPath = path.join(REPO_ROOT, "packages", "overlay", "dist", "boot.js");
  if (!existsSync(bootJsPath)) {
    throw new Error(
      `Missing ${bootJsPath}. Run "pnpm build" at repository root before building the Arm B mirror.`
    );
  }
  const bootSource = readFileSync(bootJsPath, "utf8");
  if (/\b(?:from|require|import)\s*\(?\s*["']node:/i.test(bootSource)) {
    throw new Error(`Boundary violation: ${bootJsPath} contains a forbidden "node:" reference.`);
  }

  const versions = {};
  for (const pkg of PEV_PACKAGES) {
    const pkgDir = path.join(REPO_ROOT, ...pkg.dir.split("/"));
    const pkgJsonPath = path.join(pkgDir, "package.json");
    const distDir = path.join(pkgDir, "dist");
    if (!existsSync(pkgJsonPath) || !existsSync(distDir)) {
      throw new Error(
        `Missing built dist/ for ${pkg.name} at ${distDir}. Run "pnpm build" first.`
      );
    }
    const parsed = readJsonSafe(pkgJsonPath);
    if (!parsed.ok || !parsed.value?.version) {
      throw new Error(`Invalid package.json for ${pkg.name}: ${pkgJsonPath}`);
    }
    versions[pkg.name] = String(parsed.value.version);
  }
  return versions;
}

function packAllPevPackages(tarballsDir, versions) {
  rmSync(tarballsDir, { recursive: true, force: true });
  mkdirSync(tarballsDir, { recursive: true });

  const packed = [];
  for (const pkg of PEV_PACKAGES) {
    const version = versions[pkg.name];
    const tmpDest = path.join(tarballsDir, `_tmp_${pkg.short}`);
    mkdirSync(tmpDest, { recursive: true });
    const res = runPnpm(
      ["--filter", pkg.name, "pack", "--pack-destination", tmpDest],
      REPO_ROOT
    );
    if (res.status !== 0) {
      throw new Error(
        `pnpm pack failed for ${pkg.name} (exit ${res.status}):\n${res.stderr || res.stdout || res.error}`
      );
    }
    const tgzFiles = readdirSync(tmpDest).filter((f) => f.endsWith(".tgz"));
    if (tgzFiles.length !== 1) {
      throw new Error(
        `Expected 1 tarball from pnpm pack for ${pkg.name}, found ${tgzFiles.length} in ${tmpDest}`
      );
    }
    const targetName = `${pkg.short}-${version}.tgz`;
    const targetPath = path.join(tarballsDir, targetName);
    renameSync(path.join(tmpDest, tgzFiles[0]), targetPath);
    rmSync(tmpDest, { recursive: true, force: true });

    const st = statSync(targetPath);
    packed.push({
      name: pkg.name,
      short: pkg.short,
      version,
      file: targetName,
      bytes: st.size,
      sha256: sha256File(targetPath),
    });
  }
  return packed;
}

function installOfflineMirrorWorkspace({ workspaceDir, s0Dir, packed }) {
  rmSync(workspaceDir, { recursive: true, force: true });
  mkdirSync(workspaceDir, { recursive: true });

  const s0PkgPath = path.join(s0Dir, "package.json");
  const s0LockPath = path.join(s0Dir, "pnpm-lock.yaml");
  if (!existsSync(s0PkgPath) || !existsSync(s0LockPath)) {
    throw new Error(`S0 package.json or pnpm-lock.yaml missing under ${s0Dir}`);
  }

  const pkg = JSON.parse(readFileSync(s0PkgPath, "utf8"));
  pkg.name = "midsize-commerce-probe-arm-b-mirror";
  pkg.devDependencies ??= {};

  const overrideLines = [];
  for (const entry of packed) {
    const relRef = `file:../tarballs/${entry.file}`;
    pkg.devDependencies[entry.name] = relRef;
    overrideLines.push(`  "${entry.name}": "${relRef}"`);
  }

  writeFileSync(
    path.join(workspaceDir, "package.json"),
    `${JSON.stringify(pkg, null, 2)}\n`,
    "utf8"
  );
  copyFileSync(s0LockPath, path.join(workspaceDir, "pnpm-lock.yaml"));

  // pnpm v11 workspace config: map all internal @pev/* edges to local tarballs
  // and wire @pev/mcp as an optional dependency of @pev/daemon so `pev mcp`
  // dynamic import resolves cleanly under strict pnpm isolation.
  const mcpVersion = packed.find((p) => p.name === "@pev/mcp")?.version ?? "0.2.0";
  const workspaceYaml = [
    "packages:",
    '  - "."',
    "",
    "allowBuilds:",
    "  esbuild: true",
    "",
    "overrides:",
    ...overrideLines,
    "",
    "packageExtensions:",
    '  "@pev/daemon":',
    "    optionalDependencies:",
    `      "@pev/mcp": "${mcpVersion}"`,
    "",
  ].join("\n");
  writeFileSync(path.join(workspaceDir, "pnpm-workspace.yaml"), workspaceYaml, "utf8");

  const installRes = runPnpm(
    ["install", "--offline", "--no-frozen-lockfile", "--ignore-scripts"],
    workspaceDir
  );
  if (installRes.status !== 0) {
    throw new Error(
      `Offline pnpm install failed for Arm B mirror (exit ${installRes.status}):\n${installRes.stderr || installRes.stdout || installRes.error}`
    );
  }
}

function writeIsolatedPevLaunchers(binDir, workspaceDir) {
  rmSync(binDir, { recursive: true, force: true });
  mkdirSync(binDir, { recursive: true });

  const daemonCliAbs = path.join(
    workspaceDir,
    "node_modules",
    "@pev",
    "daemon",
    "dist",
    "cli.js"
  );
  const mcpCliAbs = path.join(
    workspaceDir,
    "node_modules",
    "@pev",
    "mcp",
    "dist",
    "cli.js"
  );
  if (!existsSync(daemonCliAbs)) {
    throw new Error(`Installed @pev/daemon CLI missing at ${daemonCliAbs}`);
  }
  if (!existsSync(mcpCliAbs)) {
    throw new Error(`Installed @pev/mcp CLI missing at ${mcpCliAbs}`);
  }

  // Resolve realpath so `@pev/daemon/dist/cli.js`'s `isMainModule` check matches
  // `fileURLToPath(import.meta.url)` even through pnpm symlinked `node_modules`.
  const daemonCliReal = realpathSync(daemonCliAbs);
  const mcpCliReal = realpathSync(mcpCliAbs);

  // Windows cmd launcher
  const pevCmd = `@echo off\r\n"${process.execPath}" "${daemonCliReal}" %*\r\n`;
  writeFileSync(path.join(binDir, "pev.cmd"), pevCmd, "utf8");

  // POSIX shell launcher
  const pevSh = `#!/usr/bin/env sh\nexec "${toPosix(process.execPath)}" "${toPosix(daemonCliReal)}" "$@"\n`;
  const pevShPath = path.join(binDir, "pev");
  writeFileSync(pevShPath, pevSh, "utf8");
  try {
    chmodSync(pevShPath, 0o755);
  } catch {
    // Ignore on Windows NTFS
  }

  const pevMcpCmd = `@echo off\r\n"${process.execPath}" "${mcpCliReal}" %*\r\n`;
  writeFileSync(path.join(binDir, "pev-mcp.cmd"), pevMcpCmd, "utf8");

  return { daemonCliAbs: daemonCliReal, mcpCliAbs: mcpCliReal };
}

function runMirrorSmokeChecks(workspaceDir, binDir) {
  const nodeModulesDir = path.join(workspaceDir, "node_modules");
  const installedPevPkgs = PEV_PACKAGES.map((p) => ({
    name: p.name,
    present: existsSync(path.join(nodeModulesDir, "@pev", p.short, "package.json")),
  }));
  const allInstalled = installedPevPkgs.every((p) => p.present);
  if (!allInstalled) {
    const missing = installedPevPkgs.filter((p) => !p.present).map((p) => p.name);
    throw new Error(`Arm B mirror missing installed packages: ${missing.join(", ")}`);
  }

  // Smoke 1: ESM import @pev/vite from workspaceDir
  const viteImport = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import { pevVitePlugin } from "@pev/vite"; if (typeof pevVitePlugin !== "function") process.exit(1); console.log("PEV_VITE_OK");',
    ],
    { cwd: workspaceDir, encoding: "utf8", windowsHide: true }
  );
  if (viteImport.status !== 0 || !(viteImport.stdout ?? "").includes("PEV_VITE_OK")) {
    throw new Error(
      `Arm B mirror @pev/vite import smoke failed: ${viteImport.stderr || viteImport.stdout}`
    );
  }

  // Smoke 2: isolated `pev --help` launcher
  const pevLauncher =
    process.platform === "win32"
      ? spawnSync("cmd.exe", ["/d", "/s", "/c", path.join(binDir, "pev.cmd"), "--help"], {
          cwd: workspaceDir,
          encoding: "utf8",
          windowsHide: true,
        })
      : spawnSync(path.join(binDir, "pev"), ["--help"], {
          cwd: workspaceDir,
          encoding: "utf8",
        });
  if (
    pevLauncher.status !== 0 ||
    !(pevLauncher.stdout ?? "").includes("pev dev")
  ) {
    throw new Error(
      `Arm B mirror pev launcher smoke failed (exit ${pevLauncher.status}): ${pevLauncher.stderr || pevLauncher.stdout || "(empty stdout)"}`
    );
  }

  // Smoke 3: verify @pev/daemon can dynamically resolve @pev/mcp from the mirror
  const daemonDir = path.join(nodeModulesDir, "@pev", "daemon");
  const mcpImport = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import("@pev/mcp").then((m) => { if (typeof m.createStdioMcpBridge !== "function") process.exit(1); console.log("PEV_MCP_OK"); });',
    ],
    { cwd: daemonDir, encoding: "utf8", windowsHide: true }
  );
  if (mcpImport.status !== 0 || !(mcpImport.stdout ?? "").includes("PEV_MCP_OK")) {
    throw new Error(
      `Arm B mirror @pev/daemon -> @pev/mcp dynamic import smoke failed: ${mcpImport.stderr || mcpImport.stdout}`
    );
  }

  return {
    allPevPackagesInstalled: allInstalled,
    vitePluginImportOk: true,
    pevLauncherHelpOk: true,
    daemonDynamicMcpImportOk: true,
  };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`build-runtime-mirror: ${error.message}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  if (args.help) {
    console.log(HELP);
    return;
  }

  const s0Dir = path.resolve(args.s0 ?? DEFAULT_S0);
  const pevCommit = String(args["pev-commit"] ?? resolveDefaultPevCommit());
  const safeCommitDir = pevCommit.replace(/[^a-zA-Z0-9._-]/g, "_");
  const outDir = path.resolve(
    args["out-dir"] ??
      path.join(HARNESS_DIR, ".cache", "arm-b-runtime", safeCommitDir)
  );
  const manifestPath = path.join(outDir, "mirror-manifest.json");

  if (!args.force && existsSync(manifestPath)) {
    const existing = readJsonSafe(manifestPath);
    if (
      existing.ok &&
      existing.value?.format === "pev.m2.arm-b-runtime-mirror" &&
      existsSync(path.join(outDir, "workspace", "node_modules", "@pev", "vite")) &&
      existsSync(path.join(outDir, "tarballs", "vite-0.2.0.tgz"))
    ) {
      if (args.json) {
        console.log(JSON.stringify({ ok: true, reused: true, ...existing.value }, null, 2));
      } else {
        console.log(
          `[arm-b-mirror] Reusing existing mirror at ${outDir} (pevCommit=${existing.value.pevCommit})`
        );
      }
      return;
    }
  }

  const versions = verifyBuiltPackages();
  const pnpmVerRes = runPnpm(["--version"], REPO_ROOT);
  const pnpmVersion = pnpmVerRes.status === 0 ? pnpmVerRes.stdout : "unknown";

  mkdirSync(outDir, { recursive: true });
  const tarballsDir = path.join(outDir, "tarballs");
  const workspaceDir = path.join(outDir, "workspace");
  const binDir = path.join(outDir, "bin");

  const packed = packAllPevPackages(tarballsDir, versions);
  installOfflineMirrorWorkspace({ workspaceDir, s0Dir, packed });
  const launchers = writeIsolatedPevLaunchers(binDir, workspaceDir);
  const smokeChecks = runMirrorSmokeChecks(workspaceDir, binDir);

  const manifest = {
    format: "pev.m2.arm-b-runtime-mirror",
    version: 1,
    pevCommit,
    builtAt: stamp(),
    node: process.version,
    pnpm: pnpmVersion,
    platform: process.platform,
    s0: toPosix(s0Dir),
    outDir: toPosix(outDir),
    tarballsDir: toPosix(tarballsDir),
    nodeModulesDir: toPosix(path.join(workspaceDir, "node_modules")),
    binDir: toPosix(binDir),
    daemonCli: toPosix(launchers.daemonCliAbs),
    mcpCli: toPosix(launchers.mcpCliAbs),
    tarballs: packed,
    smokeChecks,
  };
  writeJsonAtomic(manifestPath, manifest);

  if (args.json) {
    console.log(JSON.stringify({ ok: true, reused: false, ...manifest }, null, 2));
  } else {
    console.log(
      `[arm-b-mirror] Built offline Arm B mirror at ${outDir} (pevCommit=${pevCommit}, tarballs=${packed.length})`
    );
    console.log(`[arm-b-mirror] node_modules=${manifest.nodeModulesDir}`);
    console.log(`[arm-b-mirror] bin=${manifest.binDir}`);
    console.log(`[arm-b-mirror] smokeChecks=${JSON.stringify(smokeChecks)}`);
  }
}

try {
  main();
} catch (error) {
  console.error(
    `build-runtime-mirror: FAILED — ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
}
