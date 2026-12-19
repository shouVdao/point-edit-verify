#!/usr/bin/env node
// Arm B overlay: adds ONLY the PEV environment on top of the same task-start
// snapshot (no business source, public tests or contracts are modified).
//
//   node benchmarks/m2-harness/overlays/arm-b/apply.mjs \
//        --clone <cloneDir> --s0 <S0 dir> --pev-commit <commit|local> [--tarballs <dir>]
//
// Deterministic + idempotent (safe to run twice; its output is usable as the
// baseline for accept.mjs's Arm B worker-diff comparison):
//   1. copies `.agent/skill/**` from S0 if missing (Arm B only)
//   2. vite.config.ts: imports pevVitePlugin from "@pev/vite" and adds it to plugins
//   3. package.json: adds @pev/* devDependencies pinned to local tarballs at pevCommit
//   4. writes `.pev-overlay-arm-b.json` marker + `.pev/mcp-registration.json`
//
// GAP (honest): the full offline tarball build/install + live `pev dev` /
// Chromium warm-up wiring is NOT completed in P0. If `<tarballDir>` is absent
// the package.json entries are recorded as file: placeholders and the marker
// says `needsInstall: true`; runtime readiness is reported by preflight.mjs.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DEFAULT_S0, HARNESS_DIR, walkFiles, writeJsonAtomic } from "../../acceptance/lib.mjs";

const args = process.argv.slice(2);
function opt(name, fallback = undefined) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const clone = opt("--clone");
if (!clone) {
  console.error("overlays/arm-b/apply.mjs: --clone <dir> is required");
  process.exit(2);
}
const cloneDir = path.resolve(clone);
const s0 = path.resolve(opt("--s0", DEFAULT_S0));
const pevCommit = String(opt("--pev-commit", "local"));
const tarballDirOpt = opt("--tarballs", null);
const tarballDir = tarballDirOpt ? path.resolve(tarballDirOpt) : null;
const notes = [];
const modified = [];

if (!existsSync(path.join(cloneDir, "package.json"))) {
  console.error(`overlays/arm-b/apply.mjs: ${cloneDir} does not look like the S0 repo`);
  process.exit(2);
}

// 1. `.agent/skill/**` from S0 (Arm B only).
let skillFiles = 0;
const agentSrc = path.join(s0, ".agent");
if (existsSync(agentSrc)) {
  for (const rel of walkFiles(agentSrc, { mode: "all" })) {
    const src = path.join(agentSrc, ...rel.split("/"));
    const dest = path.join(cloneDir, ".agent", ...rel.split("/"));
    if (!existsSync(dest) || readFileSync(dest).compare(readFileSync(src)) !== 0) {
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, readFileSync(src));
      modified.push(`.agent/${rel}`);
    }
    skillFiles += 1;
  }
} else {
  notes.push(`S0 .agent directory not found at ${agentSrc}`);
}

// 2. vite.config.ts -> enable pevVitePlugin.
const viteConfigPath = path.join(cloneDir, "vite.config.ts");
if (existsSync(viteConfigPath)) {
  let text = readFileSync(viteConfigPath, "utf8");
  if (!text.includes("pevVitePlugin")) {
    if (text.includes('from "@vitejs/plugin-react";')) {
      text = text.replace(
        'import react from "@vitejs/plugin-react";',
        'import react from "@vitejs/plugin-react";\nimport { pevVitePlugin } from "@pev/vite";'
      );
    } else {
      text = `import { pevVitePlugin } from "@pev/vite";\n${text}`;
    }
    if (text.includes("plugins: [react(), tailwindcss(), commerceApiPlugin()]")) {
      text = text.replace(
        "plugins: [react(), tailwindcss(), commerceApiPlugin()]",
        "plugins: [react(), tailwindcss(), pevVitePlugin(), commerceApiPlugin()]"
      );
    } else if (/plugins:\s*\[/.test(text)) {
      text = text.replace(/plugins:\s*\[/, "plugins: [pevVitePlugin(), ");
    } else {
      notes.push("vite.config.ts had no recognizable plugins array; pevVitePlugin import added only");
    }
    writeFileSync(viteConfigPath, text);
    modified.push("vite.config.ts");
  }
} else {
  notes.push("vite.config.ts missing in clone; overlay vite wiring skipped");
}

// 3. package.json -> @pev/* devDependencies pinned to local tarballs at pevCommit.
const pkgPath = path.join(cloneDir, "package.json");
let pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
let pkgChanged = false;
pkg.devDependencies ??= {};
const pevPackages = ["@pev/protocol", "@pev/core", "@pev/adapter-react", "@pev/adapter-vue", "@pev/overlay", "@pev/vite", "@pev/daemon", "@pev/mcp"];
let tarballsAvailable = false;
const tarballRefs = {};
for (const name of pevPackages) {
  const short = name.replace("@pev/", "");
  const tgz = `${short}-0.2.0.tgz`;
  let ref;
  if (tarballDir && existsSync(path.join(tarballDir, tgz))) {
    const rel = path.relative(cloneDir, path.join(tarballDir, tgz)).replace(/\\/g, "/");
    ref = `file:${rel.startsWith(".") ? rel : `./${rel}`}`;
    tarballsAvailable = true;
  } else {
    ref = `file:.pev/pev-tarballs/${tgz}`;
  }
  tarballRefs[name] = ref;
  if (pkg.devDependencies[name] !== ref) {
    pkg.devDependencies[name] = ref;
    pkgChanged = true;
  }
}
if (!pkg.scripts) pkg.scripts = {};
if (!pkg.scripts["pev:dev"]) {
  pkg.scripts["pev:dev"] = "pev dev --enable-mode headless_context --enable-mode contract_and_test_evidence";
  // Note: the `pev` binary itself is provided by the harness PATH wrapper in a
  // fully assembled Arm B run; this script entry documents the intended mode.
  pkgChanged = true;
}
if (pkgChanged) {
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  modified.push("package.json");
}

// 4. Deterministic marker + MCP registration (never contains tokens/absolute paths).
mkdirSync(path.join(cloneDir, ".pev"), { recursive: true });
const marker = {
  format: "pev.m2.arm-b-overlay",
  version: 1,
  pevCommit,
  arm: "B",
  filesModified: modified.filter((f) => f === "vite.config.ts" || f === "package.json").sort(),
  skillDir: ".agent/skill",
  skillFiles,
  tarballRefs,
  tarballsAvailable,
  needsInstall: !tarballsAvailable,
  mcp: {
    transport: "stdio",
    bridge: "pev mcp --root <clone>",
    tools: 8,
    toolNames: [
      "pev_get_selection",
      "pev_get_impact",
      "pev_get_verification",
      "pev_get_journal",
      "pev_audit_changes",
      "pev_get_feature_context",
      "pev_begin_external_verify",
      "pev_ingest_check_report",
    ],
    tokenSource: ".pev/daemon.json (read in-process by the bridge; never logged)",
  },
  modes: ["headless_context", "contract_and_test_evidence"],
};
writeJsonAtomic(path.join(cloneDir, ".pev-overlay-arm-b.json"), marker);
const mcpRegistration = {
  format: "pev.m2.mcp-registration",
  version: 1,
  arm: "B",
  transport: "stdio",
  command: "pev",
  args: ["mcp", "--root", "."],
  tools: marker.mcp.toolNames,
  tokenIncluded: false,
};
writeJsonAtomic(path.join(cloneDir, ".pev", "mcp-registration.json"), mcpRegistration);

// Single-line JSON as the last stdout line: prepare-run.mjs parses the last
// line to populate prepare.json (overlay.needsInstall etc.).
console.log(
  JSON.stringify({
    ok: true,
    overlay: "arm-b",
    clone: cloneDir,
    pevCommit,
    modified,
    skillFiles,
    tarballsAvailable,
    needsInstall: !tarballsAvailable,
    marker: ".pev-overlay-arm-b.json",
    mcpRegistration: ".pev/mcp-registration.json",
    notes,
  })
);
