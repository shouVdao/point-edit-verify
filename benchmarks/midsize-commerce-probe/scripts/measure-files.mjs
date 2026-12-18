#!/usr/bin/env node
/**
 * Real filesystem measurement for the S0 baseline. Writes `filecount.json`
 * and exits non-zero when any scale gate fails.
 *
 * F-count = every regular file in the project except runtime artifacts,
 * dependencies/build output, and `.agent/**` (reported separately). Because
 * this script writes its own measurement file, `filecount.json` is counted
 * even on the very first run.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(root, "..", "..");
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "coverage",
  "test-results",
  ".pev",
  "artifacts",
  ".vite",
  ".agent",
]);
const RUNTIME_FILES = new Set(["bench-report.json"]);

function walk(dir, rel, out, { includeAgent = false } = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === ".agent") {
        if (includeAgent) {
          walk(path.join(dir, entry.name), relPath, out, { includeAgent: true });
        }
        continue;
      }
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }
      walk(path.join(dir, entry.name), relPath, out, { includeAgent: false });
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (RUNTIME_FILES.has(entry.name) || entry.name.endsWith(".tsbuildinfo")) {
      continue;
    }
    const absolute = path.join(dir, entry.name);
    const content = readFileSync(absolute, "utf8");
    const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    out.push({ path: relPath, lines, bytes: statSync(absolute).size });
  }
}

const files = [];
walk(root, "", files);
files.sort((left, right) => left.path.localeCompare(right.path));

// Count the measurement file even before it exists on disk.
if (!files.some((file) => file.path === "filecount.json")) {
  files.push({ path: "filecount.json", lines: 0, bytes: 0 });
  files.sort((left, right) => left.path.localeCompare(right.path));
}

const agentFiles = [];
walk(path.join(root, ".agent"), ".agent", agentFiles);
agentFiles.sort((left, right) => left.path.localeCompare(right.path));

const isBusinessSource = (rel) =>
  /^(src|server|shared)\//.test(rel) && /\.(ts|tsx|css)$/.test(rel);
const isTest = (rel) => /^test\/.*\.test\.tsx?$/.test(rel);
const isOpenApi = (rel) => /^contracts\/.*\.openapi\.json$/.test(rel);
const isScript = (rel) => /^scripts\/.*\.mjs$/.test(rel);
const isDoc = (rel) => rel === "README.md" || /^docs\/.*\.md$/.test(rel);

const businessSourceFiles = files.filter((file) => isBusinessSource(file.path));
const testFiles = files.filter((file) => isTest(file.path));
const openapiFiles = files.filter((file) => isOpenApi(file.path));
const scriptFiles = files.filter((file) => isScript(file.path));
const docFiles = files.filter((file) => isDoc(file.path));

const byBasename = new Map();
for (const file of files) {
  const base = path.posix.basename(file.path);
  const dir = path.posix.dirname(file.path);
  const entry = byBasename.get(base) ?? { dirs: new Set(), count: 0 };
  entry.dirs.add(dir);
  entry.count += 1;
  byBasename.set(base, entry);
}
const sameName = {};
for (const [base, entry] of [...byBasename.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  if (entry.dirs.size >= 2) {
    sameName[base] = { count: entry.count, directories: [...entry.dirs].sort() };
  }
}
const sameNameGroups = Object.keys(sameName).length;

const count = (list) => list.length;
const sumLines = (list) => list.reduce((total, file) => total + file.lines, 0);
const fCount = count(files);
const metrics = {
  fCount,
  businessSource: count(businessSourceFiles),
  tests: count(testFiles),
  openapi: count(openapiFiles),
  sameNameGroups,
};
const gates = {
  fCount: fCount >= 60 && fCount <= 120,
  businessSource: metrics.businessSource >= 45,
  tests: metrics.tests >= 16 && metrics.tests <= 24,
  openapi: metrics.openapi === 5,
  sameName: sameNameGroups >= 5,
  "service.ts×5": (sameName["service.ts"]?.directories.length ?? 0) >= 5,
  "OrderSummary.tsx×2": (sameName["OrderSummary.tsx"]?.directories.length ?? 0) >= 2,
};
const passed = Object.values(gates).every(Boolean);

const relativeRoot = path.relative(repoRoot, root).replaceAll("\\", "/");
const report = {
  generatedBy: "scripts/measure-files.mjs",
  root: relativeRoot,
  fCount,
  businessSource: metrics.businessSource,
  tests: metrics.tests,
  openapi: metrics.openapi,
  sameNameGroups,
  sameName,
  gates,
  passed,
  lineCounts: {
    all: sumLines(files),
    businessSource: sumLines(businessSourceFiles),
    tests: sumLines(testFiles),
    openapi: sumLines(openapiFiles),
    scripts: sumLines(scriptFiles),
    docs: sumLines(docFiles),
  },
  agentSkill: {
    files: count(agentFiles),
    lines: sumLines(agentFiles),
    excludedFromFCount: true,
    paths: agentFiles.map((file) => file.path),
  },
  exclusions: [
    "node_modules/**",
    "dist/**",
    "coverage/**",
    "test-results/**",
    ".pev/**",
    "artifacts/**",
    "bench-report.json",
    "*.tsbuildinfo",
    ".agent/** (reported separately under agentSkill)",
  ],
  businessSourceFiles: businessSourceFiles.map((file) => file.path),
  testFiles: testFiles.map((file) => file.path),
  openapiFiles: openapiFiles.map((file) => file.path),
  scriptFiles: scriptFiles.map((file) => file.path),
  files: files.map((file) => file.path),
};

writeFileSync(path.join(root, "filecount.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");

console.log(
  `[measure-files] F-count=${fCount} (60-120) businessSource=${metrics.businessSource} (>=45) tests=${metrics.tests} (16-24) openapi=${metrics.openapi} (=5) sameNameGroups=${sameNameGroups} (>=5)`
);
console.log(`[measure-files] same-name: ${Object.entries(sameName).map(([name, entry]) => `${name}×${entry.directories.length}`).join(", ")}`);
console.log(`[measure-files] lines: all=${report.lineCounts.all}, businessSource=${report.lineCounts.businessSource}, tests=${report.lineCounts.tests}`);
if (!passed) {
  console.error(`[measure-files] GATE FAILED: ${Object.entries(gates).filter(([, ok]) => !ok).map(([name]) => name).join(", ")}`);
  process.exitCode = 1;
} else {
  console.log(`[measure-files] gates OK -> filecount.json written (${existsSync(path.join(root, "filecount.json")) ? "present" : "missing"})`);
}
