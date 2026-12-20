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
  "benchmarks", "docs", ".vite", ".vite-temp", ".cache",
]);

export function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function resolveProbeRoots({ repoArg } = {}) {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const s0Dir = repoArg ? path.resolve(process.cwd(), repoArg) : path.join(repoRoot, DEFAULT_REPO_REL);
  const rel = path.relative(repoRoot, s0Dir).replaceAll("\\", "/");
  const s0Rel = rel === "" ? "." : rel;
  return { repoRoot, s0Dir, s0Rel };
}

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), base, out);
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".tsbuildinfo")) continue;
      out.push(path.relative(base, path.join(dir, entry.name)).replaceAll("\\", "/"));
    }
  }
  return out;
}

export function scanRepo(repoDir) {
  const all = walk(repoDir).sort(byPath);
  const isMonorepo = fs.existsSync(path.join(repoDir, "packages"));
  let sourceFiles;
  let testFiles;
  let testCodeFiles;
  let contractFiles;
  if (isMonorepo) {
    sourceFiles = all.filter(
      (f) =>
        /^(packages|examples)\/.*\/src\/.*\.(ts|tsx)$/.test(f) ||
        /^(packages\/.*\/)?scripts\/.*\.mjs$/.test(f) ||
        /^(server|shared|src)\/.*\.(ts|tsx)$/.test(f)
    );
    testFiles = all.filter((f) => /^((packages|examples)\/.*\/)?test\/.*\.test\.tsx?$/.test(f));
    testCodeFiles = all.filter((f) => /^((packages|examples)\/.*\/)?test\/.*\.(ts|tsx)$/.test(f));
    contractFiles = all.filter((f) => /^((packages|examples)\/.*\/)?contracts\/.*\.openapi\.json$/.test(f));
  } else {
    sourceFiles = all.filter((f) => /^(server|shared|src)\/.*\.(ts|tsx)$/.test(f));
    testFiles = all.filter((f) => /^test\/.*\.test\.tsx?$/.test(f));
    testCodeFiles = all.filter((f) => /^test\/.*\.(ts|tsx)$/.test(f));
    contractFiles = all.filter((f) => /^contracts\/.*\.openapi\.json$/.test(f));
  }
  const skillFiles = all.filter((f) => /^\.agent\/skill\/.*\.(json|md)$/.test(f));
  return { layout: isMonorepo ? "monorepo" : "s0", all, sourceFiles, testFiles, testCodeFiles, contractFiles, skillFiles };
}

export const scanS0 = scanRepo;

function loadWorkspacePackages(repoDir, scanned) {
  const byName = new Map();
  if (scanned.layout !== "monorepo") return byName;
  for (const file of scanned.all) {
    if (!/^(packages|examples)\/.*\/package\.json$/.test(file)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, file), "utf8"));
      if (typeof pkg?.name === "string" && pkg.name.length > 0) {
        const dir = path.posix.dirname(file);
        byName.set(pkg.name, dir);
      }
    } catch {
      // ignore invalid package.json
    }
  }
  return byName;
}

/**
 * Expand FeatureMap file entries, supporting both exact file paths and
 * directory-prefix entries ending with "/".
 */
export function expandFeaturePaths(entries, scanned, { includeTests = true, indexedOnly = false } = {}) {
  const out = [];
  const seen = new Set();
  const knownAll = new Set(scanned.all);
  const indexedPool = includeTests
    ? [...scanned.sourceFiles, ...scanned.testFiles, ...scanned.contractFiles, ...scanned.skillFiles]
    : [...scanned.sourceFiles, ...scanned.contractFiles];
  const prefixPool = indexedOnly ? indexedPool : [...indexedPool];
  const push = (f) => {
    if (!seen.has(f)) {
      seen.add(f);
      out.push(f);
    }
  };
  for (const raw of entries ?? []) {
    if (typeof raw !== "string" || !raw) continue;
    const entry = raw.replaceAll("\\", "/").replace(/^\.\//, "");
    if (entry.endsWith("/")) {
      for (const f of prefixPool) {
        if (f.startsWith(entry)) push(f);
      }
    } else if (knownAll.has(entry)) {
      push(entry);
    }
  }
  return out;
}

/**
 * Resolve `verification.command` (e.g. `pnpm --filter @pev/core test -- test/verifier/`)
 * into real indexed test files without hardcoding repository paths.
 */
export function resolveTestCommandFiles(command, workspacePackages, scanned) {
  if (typeof command !== "string" || !command.trim()) return [];
  const found = [];
  const seen = new Set();
  const push = (f) => {
    if (!seen.has(f)) {
      seen.add(f);
      found.push(f);
    }
  };
  const segments = command.split(/&&|;/).map((s) => s.trim()).filter(Boolean);
  for (const seg of segments) {
    const filterMatch = /--filter\s+([^\s]+)/.exec(seg);
    const pkgName = filterMatch?.[1]?.replace(/^["']|["']$/g, "") ?? null;
    const pkgDir = pkgName ? workspacePackages.get(pkgName) ?? null : null;
    if (!/\btest\b/.test(seg)) continue;
    const dashDashIdx = seg.indexOf(" -- ");
    if (dashDashIdx >= 0) {
      const rest = seg.slice(dashDashIdx + 4).trim().split(/\s+/).filter((t) => t && !t.startsWith("-"));
      for (const relArg of rest) {
        const cleaned = relArg.replace(/^["']|["']$/g, "").replaceAll("\\", "/").replace(/^\.\//, "");
        const candidate = pkgDir ? `${pkgDir}/${cleaned}` : cleaned;
        if (candidate.endsWith("/")) {
          for (const tf of scanned.testFiles) if (tf.startsWith(candidate)) push(tf);
        } else {
          for (const tf of scanned.testFiles) {
            if (tf === candidate || tf.startsWith(`${candidate}/`)) push(tf);
          }
        }
      }
    } else if (pkgDir) {
      for (const tf of scanned.testFiles) {
        if (tf.startsWith(`${pkgDir}/test/`)) push(tf);
      }
    }
  }
  return found.sort(byPath);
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

function validateFeatureMap(s0Dir, map, extracted, contractsByFile, scanned, strictS0) {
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
  if (strictS0) {
    check("rule count is 5", rules.length === 5, `got ${rules.length}`);
  } else {
    check("rule count >= 1", rules.length >= 1, `got ${rules.length}`);
  }
  const ids = rules.map((r) => r?.id);
  check("rule ids unique and non-empty", ids.every((id) => typeof id === "string" && id.length > 0) && new Set(ids).size === ids.length, ids.join(","));
  const knownFiles = new Set(scanned.all);
  const knownTests = new Set(scanned.testFiles);
  const invariantIds = [];
  const missingFiles = [];
  const missingTests = [];
  const missingTestIds = [];
  const invalidRules = [];
  const requiredFields = strictS0
    ? ["files", "invariantFiles", "components", "routes", "invariants", "skills"]
    : ["files", "invariantFiles", "invariants", "skills"];
  const optionalArrayFields = strictS0 ? [] : ["components", "routes"];
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") {
      invalidRules.push("non-object rule");
      continue;
    }
    for (const field of requiredFields) {
      if (!Array.isArray(rule[field])) invalidRules.push(`${rule.id}.${field} is not an array`);
    }
    for (const field of optionalArrayFields) {
      if (rule[field] !== undefined && !Array.isArray(rule[field])) {
        invalidRules.push(`${rule.id}.${field} must be an array if present`);
      }
    }
    for (const file of [...(rule.files ?? []), ...(rule.invariantFiles ?? [])]) {
      if (typeof file === "string" && file.endsWith("/")) {
        if (!scanned.all.some((f) => f.startsWith(file))) missingFiles.push(`${rule.id}:${file}`);
      } else if (!knownFiles.has(file)) {
        missingFiles.push(`${rule.id}:${file}`);
      }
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
      } else if (!strictS0 && inv?.verification?.type === "test_command") {
        if (typeof inv.verification.command !== "string" || inv.verification.command.trim().length === 0) {
          invalidRules.push(`${rule.id}.${inv.id}.verification.command is empty`);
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
    const contractFiles = [...(rule.files ?? []), ...(rule.invariantFiles ?? [])].filter((f) => /(^|\/)contracts\/.*\.openapi\.json$/.test(f));
    if (strictS0) {
      check(`rule ${rule.id} declares exactly one OpenAPI contract`, contractFiles.length === 1, contractFiles.join(","));
    }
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
export async function buildIndex({ repoArg, skillSourceDir } = {}) {
  const roots = resolveProbeRoots({ repoArg });
  const { repoRoot, s0Dir, s0Rel } = roots;
  if (!fs.existsSync(s0Dir)) throw new Error(`Repository not found: ${s0Dir}`);
  const mods = await loadModules(repoRoot);
  const { parseSync, StaticImportGraph, runtime } = mods;
  const scanned = scanS0(s0Dir);
  const fallbackSkillRoot = skillSourceDir ? path.resolve(skillSourceDir) : null;
  if (fallbackSkillRoot && scanned.skillFiles.length === 0) {
    const skillDir = path.join(fallbackSkillRoot, ".agent", "skill");
    if (fs.existsSync(skillDir)) {
      const extraSkills = walk(skillDir, fallbackSkillRoot)
        .filter((f) => /^\.agent\/skill\/.*\.(json|md)$/.test(f))
        .sort(byPath);
      scanned.skillFiles = extraSkills;
      for (const f of extraSkills) {
        if (!scanned.all.includes(f)) scanned.all.push(f);
      }
      scanned.all.sort(byPath);
    }
  }
  const read = (rel) => {
    const primaryPath = path.join(s0Dir, rel);
    if (fs.existsSync(primaryPath)) return fs.readFileSync(primaryPath, "utf8");
    if (fallbackSkillRoot && /^\.agent\/skill\//.test(rel)) {
      return fs.readFileSync(path.join(fallbackSkillRoot, rel), "utf8");
    }
    return fs.readFileSync(primaryPath, "utf8");
  };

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
  const strictS0 = scanned.layout === "s0" && s0Rel === DEFAULT_REPO_REL;
  const featureMapValidation = validateFeatureMap(s0Dir, featureMap, extracted, contracts, scanned, strictS0);
  const workspacePackages = loadWorkspacePackages(s0Dir, scanned);
  const expandPaths = (entries, opts) => expandFeaturePaths(entries, scanned, opts);
  const resolveCommandTests = (cmd) => resolveTestCommandFiles(cmd, workspacePackages, scanned);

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
    const expandedRuleFiles = expandPaths(rule.files ?? []);
    for (const component of rule.components ?? []) {
      const candidates = [];
      for (const file of expandedRuleFiles) {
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
    workspacePackages,
    expandPaths,
    resolveCommandTests,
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
