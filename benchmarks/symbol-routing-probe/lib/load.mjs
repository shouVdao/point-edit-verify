/**
 * Loads the probe's real inputs:
 *   - the S0 repository file tree (deterministic, sorted),
 *   - real oxc-parser + @pev/core StaticImportGraph (from the repo's own
 *     dependency tree, NOT added to any package.json),
 *   - the S0 FeatureMap v1 and five OpenAPI contracts,
 *   - a full symbol/test/route/contract index.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { extractFile } from "./extract.mjs";
import { extractContract } from "./contracts.mjs";
import { byPath } from "./tokens.mjs";

export const PROBE_SCHEMA = "pev-symbol-routing-probe/v1";
export const DEFAULT_REPO_REL = "benchmarks/midsize-commerce-probe";

const EXCLUDED_DIRS = new Set([
  "node_modules", "dist", "coverage", "test-results", ".pev", "artifacts", ".git",
]);

export function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function resolveProbeRoots({ repoArg } = {}) {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const s0Dir = repoArg ? path.resolve(process.cwd(), repoArg) : path.join(repoRoot, DEFAULT_REPO_REL);
  const s0Rel = path.relative(repoRoot, s0Dir).replaceAll("\\", "/");
  return { repoRoot, s0Dir, s0Rel };
}

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), base, out);
    } else if (entry.isFile()) {
      out.push(path.relative(base, path.join(dir, entry.name)).replaceAll("\\", "/"));
    }
  }
  return out;
}

export function scanS0(s0Dir) {
  const all = walk(s0Dir).sort(byPath);
  const sourceFiles = all.filter((f) => /^(server|shared|src)\/.*\.(ts|tsx)$/.test(f));
  const testFiles = all.filter((f) => /^test\/.*\.test\.tsx?$/.test(f));
  const testCodeFiles = all.filter((f) => /^test\/.*\.(ts|tsx)$/.test(f));
  const contractFiles = all.filter((f) => /^contracts\/.*\.openapi\.json$/.test(f));
  const skillFiles = all.filter((f) => /^\.agent\/skill\/.*\.(json|md)$/.test(f));
  return { all, sourceFiles, testFiles, testCodeFiles, contractFiles, skillFiles };
}

export function loadRuntime(repoRoot) {
  const corePkgPath = path.join(repoRoot, "packages/core/package.json");
  const coreRequire = createRequire(corePkgPath);
  const oxcEntry = coreRequire.resolve("oxc-parser");
  let dir = path.dirname(oxcEntry);
  let oxcPkg = null;
  for (let i = 0; i < 8; i += 1) {
    const candidate = path.join(dir, "package.json");
    if (fs.existsSync(candidate)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(candidate, "utf8"));
        if (pkg.name === "oxc-parser") {
          oxcPkg = pkg;
          break;
        }
      } catch {
        // keep walking
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const distIndex = path.join(repoRoot, "packages/core/dist/index.js");
  const distGraph = path.join(repoRoot, "packages/core/dist/planner/import-graph.js");
  if (!fs.existsSync(distIndex) || !fs.existsSync(distGraph)) {
    throw new Error("packages/core/dist is missing. Build @pev/core first (pnpm --filter @pev/core build).");
  }
  return {
    oxcEntry,
    oxcVersion: oxcPkg?.version ?? "unknown",
    coreDist: {
      index: "packages/core/dist/index.js",
      indexSha256: sha256(fs.readFileSync(distIndex, "utf8")),
      importGraphSha256: sha256(fs.readFileSync(distGraph, "utf8")),
    },
  };
}

export async function loadModules(repoRoot) {
  const runtime = loadRuntime(repoRoot);
  const oxc = await import(pathToFileURL(runtime.oxcEntry).href);
  const core = await import(pathToFileURL(path.join(repoRoot, "packages/core/dist/index.js")).href);
  if (typeof oxc.parseSync !== "function") {
    throw new Error("oxc-parser did not expose parseSync");
  }
  if (typeof core.StaticImportGraph !== "function") {
    throw new Error("@pev/core dist did not export StaticImportGraph");
  }
  return { runtime, oxc, core, parseSync: oxc.parseSync, StaticImportGraph: core.StaticImportGraph };
}

function oxcOptionsFor(file) {
  if (file.endsWith(".tsx")) return { lang: "tsx", sourceType: "module" };
  if (file.endsWith(".ts")) return { lang: "ts", sourceType: "module" };
  if (file.endsWith(".jsx")) return { lang: "jsx", sourceType: "module" };
  return { lang: "js", sourceType: "module" };
}

const RESOLVABLE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".json"];
const TS_NODENEXT_REMAP = { ".js": [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".jsx"], ".jsx": [".tsx", ".ts"] };

/**
 * Local mirror of @pev/core's relative specifier resolution, needed only to
 * attach imported names to graph edges (the graph itself reports file pairs).
 */
export function resolveSpecifier(fromFile, specifier, knownFiles) {
  const cleaned = specifier.replace(/[?#].*$/, "");
  if (!(cleaned === "." || cleaned === ".." || cleaned.startsWith("./") || cleaned.startsWith("../"))) return null;
  const fromDir = path.posix.dirname(fromFile);
  let normalized = path.posix.normalize(fromDir === "." ? cleaned : path.posix.join(fromDir, cleaned));
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  if (normalized === ".." || normalized.startsWith("../")) return null;
  if (normalized !== "." && knownFiles.has(normalized)) return normalized;
  const ext = path.posix.extname(normalized).toLowerCase();
  if (TS_NODENEXT_REMAP[ext] && normalized !== ".") {
    const stem = normalized.slice(0, normalized.length - ext.length);
    for (const candidateExt of TS_NODENEXT_REMAP[ext]) {
      if (knownFiles.has(stem + candidateExt)) return stem + candidateExt;
    }
  }
  if (normalized !== ".") {
    for (const candidateExt of RESOLVABLE_EXTENSIONS) {
      if (knownFiles.has(normalized + candidateExt)) return normalized + candidateExt;
    }
  }
  const prefix = normalized === "." ? "" : `${normalized}/`;
  for (const candidateExt of RESOLVABLE_EXTENSIONS) {
    if (knownFiles.has(`${prefix}index${candidateExt}`)) return `${prefix}index${candidateExt}`;
  }
  return null;
}

function validateFeatureMap(s0Dir, map, extracted, contractsByFile, scanned) {
  const issues = [];
  const checks = [];
  const check = (name, ok, detail = "") => {
    checks.push({ name, ok: Boolean(ok), detail });
    if (!ok) issues.push(`${name}${detail ? `: ${detail}` : ""}`);
  };
  check("version is 1", map?.version === 1, String(map?.version));
  check("skillDir is .agent/skill", map?.skillDir === ".agent/skill", String(map?.skillDir));
  check("rules is an array", Array.isArray(map?.rules));
  const rules = Array.isArray(map?.rules) ? map.rules : [];
  check("rule count is 5", rules.length === 5, `got ${rules.length}`);
  const ids = rules.map((r) => r?.id);
  check("rule ids unique and non-empty", ids.every((id) => typeof id === "string" && id.length > 0) && new Set(ids).size === ids.length, ids.join(","));
  const knownFiles = new Set(scanned.all);
  const knownTests = new Set(scanned.testFiles);
  const invariantIds = [];
  const missingFiles = [];
  const missingTests = [];
  const missingTestIds = [];
  const invalidRules = [];
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") {
      invalidRules.push("non-object rule");
      continue;
    }
    for (const field of ["files", "invariantFiles", "components", "routes", "invariants", "skills"]) {
      if (!Array.isArray(rule[field])) invalidRules.push(`${rule.id}.${field} is not an array`);
    }
    for (const file of [...(rule.files ?? []), ...(rule.invariantFiles ?? [])]) {
      if (!knownFiles.has(file)) missingFiles.push(`${rule.id}:${file}`);
    }
    for (const skill of rule.skills ?? []) {
      if (!knownFiles.has(skill)) missingFiles.push(`${rule.id}:${skill}`);
    }
    for (const inv of rule.invariants ?? []) {
      if (typeof inv?.id === "string") invariantIds.push(inv.id);
      const testFile = inv?.verification?.testFile;
      if (testFile) {
        if (!knownTests.has(testFile)) missingTests.push(`${inv.id}:${testFile}`);
        const fileTests = extracted.byFile.get(testFile)?.tests ?? [];
        const testId = inv.verification.testId ?? inv.id;
        if (!fileTests.some((t) => t.testId === testId || t.name.startsWith(`${testId}:`))) {
          missingTestIds.push(`${testId} in ${testFile}`);
        }
      }
    }
  }
  check("all rule declarations structurally well-formed", invalidRules.length === 0, invalidRules.join("; "));
  check("rule ids and invariant ids unique", new Set(invariantIds).size === invariantIds.length, `${invariantIds.length} invariants`);
  check("all FeatureMap files and skills exist", missingFiles.length === 0, missingFiles.join("; "));
  check("all declared invariant test files exist", missingTests.length === 0, missingTests.join("; "));
  check("all declared testIds present in their test files", missingTestIds.length === 0, missingTestIds.join("; "));

  const contractRefs = [];
  for (const rule of rules) {
    const contractFiles = [...(rule.files ?? []), ...(rule.invariantFiles ?? [])].filter((f) => /^contracts\/.*\.openapi\.json$/.test(f));
    check(`rule ${rule.id} declares exactly one OpenAPI contract`, contractFiles.length === 1, contractFiles.join(","));
    for (const cf of contractFiles) {
      contractRefs.push(cf);
      check(`contract ${cf} parsed`, contractsByFile.has(cf) && contractsByFile.get(cf).operations.length > 0);
    }
  }
  return { checks, issues, ruleCount: rules.length, invariantCount: invariantIds.length, contractRefs: contractRefs.sort(byPath) };
}

/**
 * Build the full probe index for an S0 repository.
 */
export async function buildIndex({ repoArg } = {}) {
  const roots = resolveProbeRoots({ repoArg });
  const { repoRoot, s0Dir, s0Rel } = roots;
  if (!fs.existsSync(s0Dir)) throw new Error(`Repository not found: ${s0Dir}`);
  const mods = await loadModules(repoRoot);
  const { parseSync, StaticImportGraph, runtime } = mods;
  const scanned = scanS0(s0Dir);
  const read = (rel) => fs.readFileSync(path.join(s0Dir, rel), "utf8");

  const sourceTexts = new Map();
  for (const file of scanned.sourceFiles) sourceTexts.set(file, read(file));
  const testTexts = new Map();
  for (const file of scanned.testCodeFiles) testTexts.set(file, read(file));
  const allCodeFiles = [...scanned.sourceFiles, ...scanned.testCodeFiles];
  const knownCodeFiles = new Set(allCodeFiles);

  // Real @pev/core StaticImportGraph, indexed with the full source+test corpus.
  const graph = new StaticImportGraph();
  graph.indexFiles(Object.fromEntries([...sourceTexts, ...testTexts]));

  const extracted = {
    byFile: new Map(),
    symbols: [],
    tests: [],
    routes: [],
    imports: [],
  };
  const parseFailures = [];
  for (const file of allCodeFiles) {
    const text = sourceTexts.get(file) ?? testTexts.get(file);
    const parsed = parseSync(file, text, oxcOptionsFor(file));
    const errors = (parsed.errors ?? []).length;
    if (errors > 0) parseFailures.push({ file, errors });
    const info = extractFile(file, text, parsed);
    info.importsResolved = [];
    for (const imp of info.imports) {
      const resolved = resolveSpecifier(file, imp.source, knownCodeFiles);
      info.importsResolved.push({ ...imp, resolved });
      if (resolved) {
        for (const spec of imp.specifiers) {
          extracted.imports.push({
            from: file,
            to: resolved,
            local: spec.local,
            imported: spec.imported,
            kind: spec.kind,
          });
        }
      }
    }
    extracted.byFile.set(file, info);
    for (const sym of info.symbols) extracted.symbols.push(sym);
    for (const test of info.tests) extracted.tests.push({ ...test, file });
    for (const route of info.routes) extracted.routes.push({ ...route, file });
  }
  extracted.symbols.sort((a, b) => byPath(a.file, b.file) || a.start - b.start);
  extracted.tests.sort((a, b) => byPath(a.file, b.file) || a.start - b.start);
  extracted.routes.sort((a, b) => byPath(a.file, b.file) || a.start - b.start);

  // OpenAPI contracts.
  const contracts = new Map();
  for (const file of scanned.contractFiles) contracts.set(file, extractContract(file, read(file)));
  const contractValidation = [];
  for (const [file, contract] of contracts) {
    contractValidation.push({ file, ok: contract.operations.length > 0 && contract.schemas.length > 0, operations: contract.operations.length, schemas: contract.schemas.length });
  }

  // FeatureMap.
  const featureMapFile = ".agent/skill/feature-map.json";
  const featureMap = JSON.parse(read(featureMapFile));
  const featureMapValidation = validateFeatureMap(s0Dir, featureMap, extracted, contracts, scanned);

  // Symbol lookup helpers.
  const symbolsByFile = new Map();
  for (const sym of extracted.symbols) {
    if (!symbolsByFile.has(sym.file)) symbolsByFile.set(sym.file, []);
    symbolsByFile.get(sym.file).push(sym);
  }
  const symbolByQualified = new Map();
  for (const sym of extracted.symbols) {
    symbolByQualified.set(`${sym.file}#${sym.qualifiedName}`, sym);
  }

  // Component index from FeatureMap declared components -> real symbol/file.
  const components = new Map();
  for (const rule of featureMap.rules) {
    for (const component of rule.components ?? []) {
      const candidates = [];
      for (const file of rule.files ?? []) {
        const stem = path.posix.basename(file).replace(/\.(tsx?|jsx?)$/, "");
        if (stem === component) candidates.push(file);
      }
      for (const file of candidates) {
        if (!components.has(component)) components.set(component, []);
        components.get(component).push({ ruleId: rule.id, file });
      }
    }
  }

  // Digest over every input the probe reads (sources, tests, contracts, skills).
  const digestEntries = [];
  for (const file of [...scanned.sourceFiles, ...scanned.testCodeFiles, ...scanned.contractFiles, ...scanned.skillFiles].sort(byPath)) {
    digestEntries.push(`${file}\0${sha256(read(file))}`);
  }
  const sourceDigest = sha256(digestEntries.join("\n"));

  return {
    roots,
    runtime,
    parseSync,
    graph,
    scanned,
    read,
    sourceTexts,
    testTexts,
    featureMap,
    featureMapFile,
    featureMapValidation,
    contracts,
    contractValidation,
    extracted,
    symbolsByFile,
    symbolByQualified,
    components,
    sourceDigest,
    parseFailures,
    stats: {
      sourceFiles: scanned.sourceFiles.length,
      testFiles: scanned.testFiles.length,
      testHelperFiles: scanned.testCodeFiles.length - scanned.testFiles.length,
      contractFiles: scanned.contractFiles.length,
      parsedFiles: allCodeFiles.length,
      parseFailures: parseFailures.length,
      symbols: extracted.symbols.length,
      methods: extracted.symbols.filter((s) => s.kind === "method").length,
      tests: extracted.tests.length,
      routes: extracted.routes.length,
      operations: Array.from(contracts.values()).reduce((n, c) => n + c.operations.length, 0),
      schemas: Array.from(contracts.values()).reduce((n, c) => n + c.schemas.length, 0),
      sourceDigest,
    },
  };
}
