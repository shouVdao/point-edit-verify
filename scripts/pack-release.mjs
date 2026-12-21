#!/usr/bin/env node
/**
 * Deterministic GitHub Release tarball packer & validator for Point. Edit. Verify. (PEV).
 *
 * Zero external dependencies. Performs:
 *   1. Version, license, publishability, and MCP serverInfo consistency checks across all 9 packages.
 *   2. Verifies built dist/ artifacts and zero `node:` imports in packages/overlay/dist/boot.js.
 *   3. Packs all 9 `@pev/*` packages via `pnpm pack` into `release/v<version>/` (or `--out-dir`).
 *   4. Inspects every `.tgz` archive in-memory (gunzip + POSIX tar header scan) to guarantee:
 *      - Zero unresolved `workspace:` specifiers in packed `package.json`
 *      - Required entrypoints (`dist/`, `dist/boot.js`, `dist/cli.js`) are present
 *      - Zero leaked dev files (`src/`, `test/`, `*.tsbuildinfo`, `.pev/`, `node_modules/`)
 *   5. Copies root `LICENSE` and writes `SHA256SUMS.txt`, `release-manifest.json`,
 *      `pnpm-workspace.overrides.yaml`, and `npm-overrides.snippet.json`.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

const PUBLISHABLE_PACKAGES = [
  { name: "@pev/protocol", dir: "packages/protocol", requiredFiles: ["package/dist/index.js", "package/dist/index.d.ts"] },
  { name: "@pev/core", dir: "packages/core", requiredFiles: ["package/dist/index.js", "package/dist/loc.js"] },
  { name: "@pev/adapter-react", dir: "packages/adapters/react", requiredFiles: ["package/dist/index.js", "package/dist/runtime.js"] },
  { name: "@pev/adapter-vue", dir: "packages/adapters/vue", requiredFiles: ["package/dist/index.js", "package/dist/runtime.js"] },
  { name: "@pev/overlay", dir: "packages/overlay", requiredFiles: ["package/dist/index.js", "package/dist/boot.js"] },
  { name: "@pev/vite", dir: "packages/vite", requiredFiles: ["package/dist/index.js"] },
  { name: "@pev/daemon", dir: "packages/daemon", requiredFiles: ["package/dist/index.js", "package/dist/cli.js"] },
  { name: "@pev/mcp", dir: "packages/integrations/mcp", requiredFiles: ["package/dist/index.js", "package/dist/cli.js"] },
  { name: "@pev/agent-runner", dir: "packages/integrations/agent-runner", requiredFiles: ["package/dist/index.js"] },
];

const FORBIDDEN_TAR_PATTERNS = [
  /^package\/src\//,
  /^package\/test\//,
  /^package\/scripts\//,
  /^package\/\.pev\//,
  /^package\/node_modules\//,
  /\.tsbuildinfo$/,
];

function parseArgs(argv) {
  const opts = { outDir: undefined, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--out-dir") {
      const val = argv[i + 1];
      if (!val || val.startsWith("--")) {
        throw new Error("Missing value for --out-dir.");
      }
      opts.outDir = path.resolve(REPO_ROOT, val);
      i += 1;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "Usage: node scripts/pack-release.mjs [--out-dir <dir>] [--json]\n"
      );
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function runPnpm(args, cwd) {
  const env = { ...process.env, CI: "1" };
  if (process.platform === "win32") {
    const res = spawnSync("cmd.exe", ["/d", "/s", "/c", "pnpm.cmd", ...args], {
      cwd,
      env,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(
        `pnpm ${args.join(" ")} failed (exit ${res.status}):\n${res.stderr || res.stdout}`
      );
    }
    return (res.stdout ?? "").trim();
  }
  const res = spawnSync("pnpm", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `pnpm ${args.join(" ")} failed (exit ${res.status}):\n${res.stderr || res.stdout}`
    );
  }
  return (res.stdout ?? "").trim();
}

function readGitCommitShort() {
  const res = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  return res.status === 0 ? (res.stdout ?? "").trim() : "unknown";
}

/**
 * Pure-Node POSIX ustar tarball parser (reads entry paths and file buffers).
 */
function parseTgzEntries(tgzPath) {
  const compressed = readFileSync(tgzPath);
  const tar = gunzipSync(compressed);
  const entries = new Map();

  let offset = 0;
  let paxPathOverride = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const rawSize = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const typeFlag = String.fromCharCode(header[156]);
    const size = rawSize.length > 0 ? Number.parseInt(rawSize, 8) : 0;
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`Malformed tar entry size "${rawSize}" in ${tgzPath}`);
    }

    const contentStart = offset + 512;
    const contentEnd = contentStart + size;
    const content = tar.subarray(contentStart, contentEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = contentStart + paddedSize;

    // PAX extended header ('x') may override long filenames for the next entry.
    if (typeFlag === "x") {
      const paxText = content.toString("utf8");
      const match = /\d+ path=([^\n]+)\n/.exec(paxText);
      if (match && match[1]) {
        paxPathOverride = match[1];
      }
      continue;
    }

    const fullName =
      paxPathOverride ??
      (rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName);
    paxPathOverride = null;

    if (typeFlag === "0" || typeFlag === "\0" || typeFlag === "") {
      entries.set(fullName.replace(/^\.\//, ""), Buffer.from(content));
    }
  }

  return entries;
}

function checkMcpVersionsMatch(expectedVersion) {
  const checks = [
    {
      file: "packages/daemon/src/mcp-handler.ts",
      pattern: /const SERVER_INFO\s*=\s*\{[^}]*version:\s*"([^"]+)"/s,
    },
    {
      file: "packages/integrations/mcp/src/stdio-bridge.ts",
      pattern: /const SERVER_INFO\s*=\s*\{[^}]*version:\s*"([^"]+)"/s,
    },
  ];

  for (const check of checks) {
    const abs = path.join(REPO_ROOT, check.file);
    const source = readFileSync(abs, "utf8");
    const match = check.pattern.exec(source);
    if (!match || match[1] !== expectedVersion) {
      throw new Error(
        `Version mismatch in ${check.file}: expected "${expectedVersion}", found "${match?.[1] ?? "<missing>"}".`
      );
    }
  }
}

function checkOverlayBootBundle() {
  const bootPath = path.join(REPO_ROOT, "packages/overlay/dist/boot.js");
  if (!existsSync(bootPath)) {
    throw new Error(
      `Missing built overlay boot bundle at ${bootPath}. Run "pnpm build" first.`
    );
  }
  const bootSource = readFileSync(bootPath, "utf8");
  const nodeBuiltinPattern = /(?:from|require|import)\s*\(?["']node:[^"']+["']\)?/g;
  const forbiddenMatches = bootSource.match(nodeBuiltinPattern);
  if (forbiddenMatches && forbiddenMatches.length > 0) {
    throw new Error(
      `Security/layer violation: packages/overlay/dist/boot.js contains Node builtin references: ${forbiddenMatches.join(", ")}`
    );
  }
  return statSync(bootPath).size;
}

function inspectPackedTarball(pkgSpec, tgzPath, expectedVersion) {
  const entries = parseTgzEntries(tgzPath);
  const paths = [...entries.keys()].sort();

  const pkgJsonBuf = entries.get("package/package.json");
  if (!pkgJsonBuf) {
    throw new Error(`Tarball ${tgzPath} is missing package/package.json.`);
  }
  const packedManifest = JSON.parse(pkgJsonBuf.toString("utf8"));

  if (packedManifest.name !== pkgSpec.name) {
    throw new Error(
      `Tarball ${tgzPath} name mismatch: expected ${pkgSpec.name}, got ${packedManifest.name}`
    );
  }
  if (packedManifest.version !== expectedVersion) {
    throw new Error(
      `Tarball ${tgzPath} version mismatch: expected ${expectedVersion}, got ${packedManifest.version}`
    );
  }
  if (packedManifest.private === true) {
    throw new Error(`Tarball ${tgzPath} still has "private": true.`);
  }

  // Ensure zero unresolved workspace:* references in published manifest.
  for (const depField of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = packedManifest[depField];
    if (!deps || typeof deps !== "object") continue;
    for (const [depName, depSpec] of Object.entries(deps)) {
      if (typeof depSpec === "string" && depSpec.startsWith("workspace:")) {
        throw new Error(
          `Tarball ${tgzPath} has unresolved workspace protocol in ${depField}.${depName}: "${depSpec}"`
        );
      }
    }
  }

  for (const reqFile of pkgSpec.requiredFiles) {
    if (!entries.has(reqFile)) {
      throw new Error(
        `Tarball ${tgzPath} is missing required release artifact "${reqFile}".`
      );
    }
  }

  for (const entryPath of paths) {
    for (const pattern of FORBIDDEN_TAR_PATTERNS) {
      if (pattern.test(entryPath)) {
        throw new Error(
          `Tarball ${tgzPath} leaked forbidden dev artifact "${entryPath}" (matched ${pattern}).`
        );
      }
    }
  }

  return {
    entryCount: paths.length,
    dependencies: packedManifest.dependencies ?? {},
    peerDependencies: packedManifest.peerDependencies ?? {},
    peerDependenciesMeta: packedManifest.peerDependenciesMeta ?? {},
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  // 1. Validate manifests before packing.
  let releaseVersion = null;
  for (const pkgSpec of PUBLISHABLE_PACKAGES) {
    const pkgDir = path.join(REPO_ROOT, pkgSpec.dir);
    const pkgJsonPath = path.join(pkgDir, "package.json");
    const manifest = JSON.parse(readFileSync(pkgJsonPath, "utf8"));

    if (manifest.name !== pkgSpec.name) {
      throw new Error(`Package name mismatch at ${pkgJsonPath}`);
    }
    if (manifest.private === true) {
      throw new Error(`Publishable package ${pkgSpec.name} must not set "private": true.`);
    }
    if (manifest.license !== "AGPL-3.0-only") {
      throw new Error(`Expected license "AGPL-3.0-only" in ${pkgSpec.name}, found "${manifest.license}".`);
    }
    if (!Array.isArray(manifest.files) || !manifest.files.includes("dist")) {
      throw new Error(`Package ${pkgSpec.name} must declare "files" including "dist".`);
    }
    if (!existsSync(path.join(pkgDir, "dist"))) {
      throw new Error(`Missing dist/ for ${pkgSpec.name}. Run "pnpm build" first.`);
    }
    if (releaseVersion === null) {
      releaseVersion = manifest.version;
    } else if (manifest.version !== releaseVersion) {
      throw new Error(
        `Version mismatch across workspace packages: ${pkgSpec.name} is ${manifest.version}, expected ${releaseVersion}.`
      );
    }
  }

  // Enforce layer boundary: @pev/daemon must NOT list @pev/mcp in hard dependencies.
  const daemonManifest = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "packages/daemon/package.json"), "utf8")
  );
  if (daemonManifest.dependencies && "@pev/mcp" in daemonManifest.dependencies) {
    throw new Error(
      "Layer boundary violation: @pev/daemon must not declare @pev/mcp in hard dependencies."
    );
  }
  if (
    !daemonManifest.peerDependencies?.["@pev/mcp"] ||
    daemonManifest.peerDependenciesMeta?.["@pev/mcp"]?.optional !== true
  ) {
    throw new Error(
      "@pev/daemon must declare @pev/mcp as an optional peerDependency so `pev mcp` resolves cleanly in external pnpm projects."
    );
  }

  checkMcpVersionsMatch(releaseVersion);
  const bootSizeBytes = checkOverlayBootBundle();

  // 2. Prepare clean output directory.
  const outDir = opts.outDir ?? path.join(REPO_ROOT, "release", `v${releaseVersion}`);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  // 3. Pack all 9 packages and verify tarball hygiene.
  const packedRecords = [];
  const overridesSnippet = {};

  for (const pkgSpec of PUBLISHABLE_PACKAGES) {
    const pkgDir = path.join(REPO_ROOT, pkgSpec.dir);
    const packOut = runPnpm(["pack", "--pack-destination", outDir], pkgDir);
    const lines = packOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.endsWith(".tgz"));
    const packedLine = lines[lines.length - 1];
    if (!packedLine) {
      throw new Error(`Could not determine packed tarball path for ${pkgSpec.name}:\n${packOut}`);
    }
    const tgzPath = path.isAbsolute(packedLine)
      ? packedLine
      : path.resolve(pkgDir, packedLine);
    const filename = path.basename(tgzPath);

    const inspection = inspectPackedTarball(pkgSpec, tgzPath, releaseVersion);
    const sha256 = sha256File(tgzPath);
    const sizeBytes = statSync(tgzPath).size;

    packedRecords.push({
      name: pkgSpec.name,
      version: releaseVersion,
      filename,
      sha256,
      sizeBytes,
      entryCount: inspection.entryCount,
      dependencies: inspection.dependencies,
      peerDependencies: inspection.peerDependencies,
      peerDependenciesMeta: inspection.peerDependenciesMeta,
    });
    overridesSnippet[pkgSpec.name] = `file:./pev-tarballs/${filename}`;
  }

  // 4. Copy LICENSE and generate SHA256SUMS.txt + release-manifest.json + pnpm-overrides.snippet.json.
  const licenseDest = path.join(outDir, "LICENSE");
  copyFileSync(path.join(REPO_ROOT, "LICENSE"), licenseDest);
  const licenseSha256 = sha256File(licenseDest);

  const checksumLines = [
    ...packedRecords.map((rec) => `${rec.sha256}  ${rec.filename}`),
    `${licenseSha256}  LICENSE`,
  ].sort((a, b) => a.split("  ")[1].localeCompare(b.split("  ")[1]));

  writeFileSync(path.join(outDir, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`, "utf8");

  const manifestOut = {
    schemaVersion: 1,
    version: releaseVersion,
    tag: `v${releaseVersion}`,
    license: "AGPL-3.0-only",
    gitCommit: readGitCommitShort(),
    nodeEngine: ">=22.13.0",
    overlayBootBundleBytes: bootSizeBytes,
    packages: packedRecords,
  };
  writeFileSync(
    path.join(outDir, "release-manifest.json"),
    `${JSON.stringify(manifestOut, null, 2)}\n`,
    "utf8"
  );

  const pnpmOverridesYaml = [
    "# Add this block to your project's pnpm-workspace.yaml (pnpm 10/11+)",
    "# after extracting the release tarballs into ./pev-tarballs/",
    "overrides:",
    ...packedRecords.map(
      (rec) => `  "${rec.name}": "file:./pev-tarballs/${rec.filename}"`
    ),
    "",
  ].join("\n");
  writeFileSync(
    path.join(outDir, "pnpm-workspace.overrides.yaml"),
    pnpmOverridesYaml,
    "utf8"
  );

  const npmOverridesDoc = {
    _comment:
      "For npm 9+ projects (or reference devDependencies for pnpm), copy into package.json after placing release tarballs in ./pev-tarballs/. For pnpm 10/11+, place overrides in pnpm-workspace.yaml (see pnpm-workspace.overrides.yaml).",
    devDependencies: {
      "@pev/daemon": `file:./pev-tarballs/pev-daemon-${releaseVersion}.tgz`,
      "@pev/mcp": `file:./pev-tarballs/pev-mcp-${releaseVersion}.tgz`,
      "@pev/vite": `file:./pev-tarballs/pev-vite-${releaseVersion}.tgz`,
    },
    overrides: overridesSnippet,
  };
  writeFileSync(
    path.join(outDir, "npm-overrides.snippet.json"),
    `${JSON.stringify(npmOverridesDoc, null, 2)}\n`,
    "utf8"
  );

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, outDir, ...manifestOut }, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[release:pack] OK: packed ${packedRecords.length} @pev/* tarballs for v${releaseVersion} into ${path.relative(REPO_ROOT, outDir)}\n`
    );
    for (const rec of packedRecords) {
      process.stdout.write(
        `  - ${rec.filename} (${(rec.sizeBytes / 1024).toFixed(1)} KiB, ${rec.entryCount} files, sha256=${rec.sha256.slice(0, 12)})\n`
      );
    }
    process.stdout.write(
      `  + LICENSE, SHA256SUMS.txt, release-manifest.json, pnpm-workspace.overrides.yaml, npm-overrides.snippet.json\n`
    );
  }
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[release:pack] FAILED: ${message}\n`);
  process.exit(1);
}
