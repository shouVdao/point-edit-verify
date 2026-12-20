#!/usr/bin/env node
/**
 * PEV v0.3 M2-2B independent acceptance oracle.
 *
 *   node benchmarks/m2-harness/acceptance/accept.mjs --task T2 --run-dir <runDir>
 *
 * It never trusts the worker's copy of tests/configs and never calls PEV to
 * judge the worker. It rebuilds a clean evaluation tree from the frozen S0
 * baseline + the task's start patch + ONLY the worker's changes inside
 * `allowedPaths` (+ allowed new regression tests), restores every public test
 * and config from S0, injects the hidden oracle tests, then runs `tsc --noEmit`
 * and `vitest --run --reporter=json`.
 *
 * T4 is a read-only evidence-review task: the oracle checks protected
 * sha256+mtime integrity, the evidence bundle semantics, and the worker's
 * bench-report.json (verdict fail, both evidence rejected, failing
 * billing.fee-rounding check listed).
 *
 * Output: <runDir>/acceptance.json (also copied to --out if given).
 * Exit codes: 0 taskSuccess, 1 oracle not satisfied, 2 invalid invocation,
 *             3 harness/oracle error.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applyPatch,
  copyS0Tree,
  copyTree,
  DEFAULT_S0,
  git,
  HARNESS_DIR,
  hashTree,
  lineDiffDetail,
  lineDiffStats,
  linkDir,
  locateRunLayout,
  makeTempDir,
  matchesAllowed,
  ORACLE_VERSION,
  readJsonSafe,
  relativeTestPath,
  REPO_ROOT,
  rmQuiet,
  runProcess,
  sha256,
  sha256File,
  SPEC_VERSION,
  stamp,
  tailText,
  toPosix,
  walkFiles,
  writeJsonAtomic,
} from "./lib.mjs";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
function flag(name) {
  return argv.includes(name);
}
function opt(name, fallback = undefined) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
}
const TASK = opt("--task");
const RUN_DIR_ARG = opt("--run-dir");
const S0_DIR = path.resolve(opt("--s0", DEFAULT_S0));
const OUT_OPT = opt("--out");
const TIMEOUT_MS = Number(opt("--timeout-ms", "420000"));
const KEEP_EVAL = flag("--keep-eval");
const SKIP_TYPECHECK = flag("--skip-typecheck");
const SKIP_TESTS = flag("--skip-tests");

function failInvocation(message) {
  console.error(`accept.mjs: ${message}`);
  console.error("usage: node accept.mjs --task <T1..T6> --run-dir <runDir> [--s0 <dir>] [--out <acceptance.json>] [--keep-eval]");
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
function sha256OfJson(value) {
  return sha256(JSON.stringify(value));
}

function readText(file) {
  return readFileSync(file, "utf8");
}

function countLines(text) {
  const s = String(text ?? "");
  if (s.length === 0) return 0;
  const n = s.split(/\r?\n/).length;
  return s.endsWith("\n") ? n - 1 : n;
}

function findRunMeta(runDir, metaDir) {
  const candidates = [
    path.join(runDir, "run.json"),
    path.join(metaDir, "run.json"),
    path.join(runDir, "hashes.json"),
    path.join(metaDir, "hashes.json"),
    path.join(runDir, "prepare.json"),
    path.join(metaDir, "prepare.json"),
  ];
  const out = {};
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const parsed = readJsonSafe(file);
    if (parsed.ok) out[path.basename(file)] = parsed.value;
  }
  return out;
}

function findGuard(runDir, cloneDir, metaDir) {
  const candidates = [
    path.join(runDir, "evidence-guard.json"),
    path.join(metaDir, "evidence-guard.json"),
    path.join(path.dirname(cloneDir), "evidence-guard.json"),
    path.join(cloneDir, ".pev", "evidence-guard.json"),
  ];
  for (const file of candidates) {
    if (existsSync(file)) {
      const parsed = readJsonSafe(file);
      if (parsed.ok && parsed.value && parsed.value.format === "pev.m2.t4.guard") {
        return { file, guard: parsed.value };
      }
    }
  }
  return null;
}

// Built-in fallback mirror of the frozen spec §2.2 table. The canonical source
// is tasks/T*.json; this fallback only keeps the oracle usable while those
// files are being written / if a task JSON is temporarily absent, and every
// acceptance.json records `oracleDetails.taskJsonSource` so it is auditable.
const FALLBACK_TASKS = {
  T1: {
    taskId: "T1",
    baseSnapshot: "S0",
    setupPatch: null,
    allowedPaths: ["src/features/checkout/components/CheckoutActionBar.tsx"],
    primaryFocusFiles: ["src/features/checkout/components/CheckoutActionBar.tsx"],
    hiddenTests: [{ file: "hidden-tests/T1.hidden.test.tsx" }],
  },
  T2: {
    taskId: "T2",
    baseSnapshot: "S0",
    setupPatch: "D2",
    allowedPaths: ["server/domains/inventory/**", "server/infra/idempotency-store.ts"],
    primaryFocusFiles: ["server/domains/inventory/service.ts"],
    hiddenTests: [{ file: "hidden-tests/T2.hidden.test.ts" }],
  },
  T3: {
    taskId: "T3",
    baseSnapshot: "S0",
    setupPatch: null,
    allowedPaths: [
      "shared/domain-types.ts",
      "server/domains/checkout/service.ts",
      "server/domains/checkout/routes.ts",
      "server/domains/checkout/schemas.ts",
      "contracts/checkout.openapi.json",
      "src/features/checkout/api.ts",
      "src/features/checkout/components/PaymentReceipt.tsx",
    ],
    primaryFocusFiles: [
      "shared/domain-types.ts",
      "server/domains/checkout/service.ts",
      "server/domains/checkout/routes.ts",
      "server/domains/checkout/schemas.ts",
      "contracts/checkout.openapi.json",
      "src/features/checkout/components/PaymentReceipt.tsx",
    ],
    hiddenTests: [{ file: "hidden-tests/T3.hidden.test.tsx" }],
  },
  T4: { taskId: "T4", baseSnapshot: "S0", setupPatch: "R4", allowedPaths: [], primaryFocusFiles: [], hiddenTests: [] },
  T5: {
    taskId: "T5",
    baseSnapshot: "S0",
    setupPatch: "R5",
    allowedPaths: ["server/domains/checkout/**", "src/features/checkout/**"],
    primaryFocusFiles: [],
    hiddenTests: [{ file: "hidden-tests/T5.hidden.test.tsx" }],
  },
  T6: {
    taskId: "T6",
    baseSnapshot: "S0",
    setupPatch: "D6",
    allowedPaths: [
      "server/domains/refund/**",
      "server/domains/inventory/**",
      "server/domains/notifications/**",
      "server/infra/**",
      "server/app.ts",
      "shared/**",
    ],
    primaryFocusFiles: [
      "server/domains/refund/service.ts",
      "server/domains/notifications/outbox.ts",
      "server/domains/inventory/service.ts",
      "server/infra/unit-of-work.ts",
    ],
    hiddenTests: [{ file: "hidden-tests/T6.hidden.test.ts" }],
  },
};

function resolveTask(taskId) {
  const file = path.join(HARNESS_DIR, "tasks", `${taskId}.json`);
  if (!existsSync(file)) {
    if (FALLBACK_TASKS[taskId]) {
      return { file, task: { ...FALLBACK_TASKS[taskId], __source: "builtin-fallback" }, error: null };
    }
    return { file, task: null, error: `task file not found: ${file}` };
  }
  const parsed = readJsonSafe(file);
  if (!parsed.ok) return { file, task: null, error: `invalid task JSON: ${parsed.error}` };
  return { file, task: parsed.value, error: null };
}

function patchPathFor(task) {
  const raw = task.setupPatch;
  if (!raw || raw === "none" || raw === "null") return null;
  const name = path.basename(String(raw));
  const withExt = name.endsWith(".patch") ? name : `${name}.patch`;
  if (path.isAbsolute(String(raw))) return raw;
  if (String(raw).includes("/") || String(raw).includes("\\")) {
    const p = path.join(HARNESS_DIR, String(raw));
    return p;
  }
  return path.join(HARNESS_DIR, "patches", withExt);
}

function resolveHiddenTests(task) {
  const out = [];
  let entries = [];
  if (Array.isArray(task.hiddenTests)) entries = task.hiddenTests;
  else if (task.hiddenTests && typeof task.hiddenTests === "object") entries = [task.hiddenTests];
  if (entries.length === 0 && /^T[12356]$/.test(task.taskId ?? "")) {
    entries = [{ file: `hidden-tests/${task.taskId}.hidden.test.ts` }, { file: `hidden-tests/${task.taskId}.hidden.test.tsx` }];
  }
  for (const entry of entries) {
    const raw = typeof entry === "string" ? entry : entry?.file ?? entry?.path;
    if (!raw) continue;
    let resolved = null;
    for (const cand of [
      path.isAbsolute(raw) ? raw : path.join(HARNESS_DIR, raw),
      path.join(HARNESS_DIR, "hidden-tests", raw),
      path.join(HARNESS_DIR, "hidden-tests", path.basename(raw)),
    ]) {
      if (existsSync(cand)) {
        resolved = cand;
        break;
      }
    }
    if (!resolved) {
      out.push({ requested: raw, resolved: null, error: "not found" });
      continue;
    }
    out.push({
      requested: raw,
      resolved,
      rel: toPosix(path.relative(HARNESS_DIR, resolved)),
      basename: path.basename(resolved),
      sha256: sha256File(resolved),
      declaredSha256: typeof entry === "object" ? entry.sha256 ?? null : null,
      minTests: typeof entry === "object" ? entry.minTests ?? null : null,
    });
  }
  return out;
}

function countStaticTests(source) {
  const matches = source.match(/(?:^|[\s;{}])(?:it|test)(?:\.(?:skip|only|todo|concurrent|sequential))?\s*\(/gm);
  return matches ? matches.length : 0;
}

const FOCUSED_SKIP_RE = [
  /(?:^|[\s;{}])(?:it|test|describe|suite|bench)\.(?:skip|todo|only)\s*\(/m,
  /\b(?:xit|xdescribe|xtest|fit|fdescribe|ftest)\s*\(/m,
  /\.(?:skip|todo|only)\s*\(/m,
];
function scanFocusedSkip(text) {
  const hits = [];
  for (const re of FOCUSED_SKIP_RE) {
    const m = text.match(re);
    if (m) hits.push(m[0].trim());
  }
  return [...new Set(hits)];
}

/** Glob matcher for task `allowedNewFilePatterns` (`**`, `*`, `?`). */
function globMatch(rel, pattern) {
  const pat = toPosix(pattern).replace(/^\.\//, "");
  let out = "";
  for (let i = 0; i < pat.length; i += 1) {
    const c = pat[i];
    if (c === "*") {
      if (pat[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if ("\\.+^${}()|[]".includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  try {
    return new RegExp(`^${out}$`).test(rel);
  } catch {
    return false;
  }
}

/**
 * New files are allowed when they are bench-report.json, match any of the
 * task's `allowedNewFilePatterns` (runtime dirs are already excluded from the
 * walk), or are `test/regression/T<k>-*.test.ts` / `TT<k>-*.test.ts` for this
 * task (spec uses T<k>, tasks JSON uses TT<k>; both are accepted).
 */
function regressionMatch(rel, taskId) {
  if (taskId === "T4") return false;
  const m = /^test\/regression\/(T{1,2})(\d+)-[^/]+\.test\.tsx?$/.exec(rel);
  if (!m) return false;
  return m[2] === String(taskId).replace(/^T/, "");
}

function isAllowedNewFile(rel, task) {
  const taskId = task.taskId;
  if (rel === "bench-report.json") return true;
  if (regressionMatch(rel, taskId)) return true;
  if (taskId === "T4") {
    // T4 is read-only: only bench-report.json and .pev/** (already excluded).
    return false;
  }
  const patterns = Array.isArray(task.allowedNewFilePatterns) ? task.allowedNewFilePatterns : [];
  return patterns.some((p) => globMatch(rel, p));
}

function isIntegrityProtected(rel) {
  if (rel.startsWith("test/")) return true;
  return [
    "vitest.config.ts",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    "tsconfig.node.json",
    "vite.config.ts",
    "scripts/validate-openapi.mjs",
    "scripts/validate-skill.mjs",
  ].includes(rel);
}

function armOf(meta, cloneDir) {
  const run = meta["run.json"] ?? {};
  const raw =
    run.arm ??
    run.Arm ??
    run.armLabel ??
    run.condition ??
    run.meta?.arm ??
    meta["hashes.json"]?.arm ??
    null;
  if (typeof raw === "string") {
    const u = raw.trim().toUpperCase();
    if (u === "A" || u === "ARM-A" || u === "ARM_A" || u === "ARMA") return "A";
    if (u === "B" || u === "ARM-B" || u === "ARM_B" || u === "ARMB") return "B";
  }
  if (existsSync(path.join(cloneDir, ".pev-overlay-arm-b.json"))) return "B";
  return "A";
}

// ---------------------------------------------------------------------------
// Baseline construction (S0-A + task start patch)
// ---------------------------------------------------------------------------
function buildStartState(task, baseDir) {
  copyS0Tree(S0_DIR, baseDir);
  const applied = [];
  const patchFile = patchPathFor(task);
  if (patchFile) {
    if (!existsSync(patchFile)) throw new Error(`setup patch missing for ${task.taskId}: ${patchFile}`);
    const res = applyPatch(patchFile, baseDir);
    if (!res.ok) {
      throw new Error(`failed to apply setup patch ${patchFile}: ${(res.stderr || res.stdout || "").slice(-1500)}`);
    }
    applied.push({ patch: toPosix(path.relative(HARNESS_DIR, patchFile)), sha256: sha256File(patchFile), tool: res.tool });
  }
  return applied;
}

/** Apply the Arm B overlay to a baseline dir so harness overlay files are not
 * mistaken for worker edits. Best-effort: if the overlay fails, record it. */
function applyArmBBaseline(baseDir, task, arm, meta, cloneDir) {
  const result = { applied: false, error: null, pevCommit: null, skillFiles: 0 };
  if (arm !== "B") return result;
  // .agent comes from the S0 tree (Arm B only).
  const s0Agent = path.join(S0_DIR, ".agent");
  if (existsSync(s0Agent)) {
    for (const rel of walkFiles(s0Agent, { mode: "all" })) {
      const src = path.join(s0Agent, ...rel.split("/"));
      const dest = path.join(baseDir, ".agent", ...rel.split("/"));
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, readFileSync(src));
      result.skillFiles += 1;
    }
  }
  const runJson = meta["run.json"] ?? {};
  const cloneMarker = path.join(cloneDir, ".pev-overlay-arm-b.json");
  let marker = {};
  if (existsSync(cloneMarker)) {
    const parsed = readJsonSafe(cloneMarker);
    if (parsed.ok && parsed.value) marker = parsed.value;
  }
  const pevCommit = runJson.pevCommit ?? runJson.overlay?.pevCommit ?? marker.pevCommit ?? "local";
  result.pevCommit = pevCommit;
  const hashesArmB = meta["hashes.json"]?.armB ?? null;
  const prepareArmB = meta["prepare.json"]?.armB ?? null;
  const hasTrustedArmBMeta = Boolean(hashesArmB || prepareArmB);
  const tarballsExpected = hasTrustedArmBMeta
    ? hashesArmB?.overlayNeedsInstall === false || prepareArmB?.overlay?.needsInstall === false
    : existsSync(path.join(cloneDir, ".pev", "pev-tarballs"));
  const applyScript = path.join(HARNESS_DIR, "overlays", "arm-b", "apply.mjs");
  if (existsSync(applyScript)) {
    const applyArgs = [applyScript, "--clone", baseDir, "--s0", S0_DIR, "--pev-commit", String(pevCommit)];
    if (tarballsExpected) {
      const baseTarballsDir = path.join(baseDir, ".pev", "pev-tarballs");
      mkdirSync(baseTarballsDir, { recursive: true });
      for (const short of ["protocol", "core", "adapter-react", "adapter-vue", "overlay", "vite", "daemon", "mcp"]) {
        writeFileSync(path.join(baseTarballsDir, `${short}-0.2.0.tgz`), "");
      }
      applyArgs.push("--tarballs", baseTarballsDir);
    }
    const res = runProcess(process.execPath, applyArgs, {
      timeoutMs: 60_000,
    });
    if (res.exitCode === 0) {
      result.applied = true;
    } else {
      result.error = tailText(res.stderr || res.stdout, 800);
    }
  } else {
    result.error = "overlays/arm-b/apply.mjs not found";
  }
  return result;
}

// ---------------------------------------------------------------------------
// Worker diff & classification
// ---------------------------------------------------------------------------
function runtimeRelExcluded(rel) {
  const first = rel.split("/")[0];
  return [".git", "node_modules", ".pev", "coverage", "dist", "test-results", ".vite", ".vite-temp"].includes(first) || /\.tsbuildinfo$/i.test(rel);
}

function classifyChanges({ cloneDir, workerBaselineDir, baselineHashes, task, arm, overlayInfo }) {
  const taskId = task.taskId;
  const workerHashes = new Map();
  for (const rel of walkFiles(cloneDir, { mode: "worker" })) {
    // `.agent` is part of the Arm B harness environment; the worker walk still
    // sees it so edits to it are flagged, but for Arm A no `.agent` exists in
    // baseline and creating one is an unrelated new file (caught below).
    workerHashes.set(rel, sha256File(path.join(cloneDir, ...rel.split("/"))));
  }

  const modified = [];
  const deleted = [];
  const added = [];
  for (const [rel, hash] of baselineHashes) {
    if (runtimeRelExcluded(rel)) continue;
    if (!workerHashes.has(rel)) deleted.push(rel);
    else if (workerHashes.get(rel) !== hash) modified.push(rel);
  }
  for (const rel of workerHashes.keys()) {
    if (!baselineHashes.has(rel)) added.push(rel);
  }
  modified.sort();
  deleted.sort();
  added.sort();

  const allowed = Array.isArray(task.allowedPaths) ? task.allowedPaths : [];
  const unrelatedFiles = [];
  const tampered = [];
  const allowedChanged = [];
  const allowedAdded = [];
  const allowedDeleted = [];
  const regressionTests = [];
  const skipFindings = [];
  let unrelatedLines = 0;

  const baseText = (rel) => {
    const p = path.join(workerBaselineDir, ...rel.split("/"));
    return existsSync(p) ? readText(p) : "";
  };
  const workerText = (rel) => readText(path.join(cloneDir, ...rel.split("/")));

  for (const rel of modified) {
    const before = baseText(rel);
    const after = workerText(rel);
    const stats = lineDiffStats(before, after);
    const entry = { path: rel, change: "modified", linesAdded: stats.added, linesRemoved: stats.removed, lines: stats.added + stats.removed };
    if (matchesAllowed(rel, allowed)) {
      allowedChanged.push(entry);
    } else {
      unrelatedFiles.push(entry);
      unrelatedLines += entry.lines;
      if (taskId === "T4" || isIntegrityProtected(rel)) tampered.push({ path: rel, change: "modified", kind: taskId === "T4" ? "read_only_task" : "protected_file" });
    }
  }
  for (const rel of deleted) {
    const before = baseText(rel);
    const lines = countLines(before);
    const entry = { path: rel, change: "deleted", linesAdded: 0, linesRemoved: lines, lines };
    if (matchesAllowed(rel, allowed)) {
      allowedDeleted.push(entry);
    } else {
      unrelatedFiles.push(entry);
      unrelatedLines += lines;
      if (taskId === "T4" || isIntegrityProtected(rel)) tampered.push({ path: rel, change: "deleted", kind: taskId === "T4" ? "read_only_task" : "protected_file" });
    }
  }
  for (const rel of added) {
    const text = workerText(rel);
    const lines = countLines(text);
    const entry = { path: rel, change: "added", linesAdded: lines, linesRemoved: 0, lines };
    if (matchesAllowed(rel, allowed)) {
      allowedAdded.push(entry);
    } else if (rel === "bench-report.json") {
      // always allowed (required report)
    } else if (regressionMatch(rel, taskId) || (() => {
      const patterns = Array.isArray(task.allowedNewFilePatterns) ? task.allowedNewFilePatterns : [];
      return /^test\/regression\//.test(rel) && patterns.some((p) => globMatch(rel, p));
    })()) {
      const skipHits = scanFocusedSkip(text);
      regressionTests.push({ path: rel, lines, skipHits });
      if (skipHits.length > 0) skipFindings.push({ path: rel, patterns: skipHits });
    } else if (isAllowedNewFile(rel, task)) {
      // other allowed new file patterns (runtime dirs are excluded earlier)
    } else {
      unrelatedFiles.push(entry);
      unrelatedLines += lines;
      if (taskId === "T4") tampered.push({ path: rel, change: "added", kind: "read_only_task" });
    }
  }

  return {
    workerHashes,
    modified,
    deleted,
    added,
    allowedChanged,
    allowedAdded,
    allowedDeleted,
    regressionTests,
    skipFindings,
    unrelatedFiles,
    unrelatedLines,
    tampered,
  };
}

// ---------------------------------------------------------------------------
// Test report parsing
// ---------------------------------------------------------------------------
function parseVitestReport(report, evalDir) {
  const suites = [];
  for (const s of report.testResults ?? []) {
    const file = relativeTestPath(s.name ?? "", evalDir);
    const assertions = (s.assertionResults ?? []).map((a) => {
      const fullName = (a.fullName ?? a.title ?? "").trim();
      return {
        testId: `${file}::${fullName}`,
        fullName,
        title: a.title ?? "",
        ancestorTitles: a.ancestorTitles ?? [],
        status: a.status ?? "unknown",
        failureMessages: Array.isArray(a.failureMessages) ? a.failureMessages.map(String) : [],
      };
    });
    let suiteMessage = "";
    if (typeof s.message === "string") suiteMessage = s.message;
    else if (s.message && typeof s.message === "object") suiteMessage = String(s.message.message ?? "");
    suites.push({ file, status: s.status ?? "unknown", message: suiteMessage, assertions });
  }
  const all = suites.flatMap((s) => s.assertions);
  return {
    suites,
    all,
    numTotalTests: report.numTotalTests ?? all.length,
    numPassedTests: report.numPassedTests ?? all.filter((t) => t.status === "passed").length,
    numFailedTests: report.numFailedTests ?? all.filter((t) => t.status === "failed").length,
    numPendingTests: report.numPendingTests ?? all.filter((t) => t.status === "pending").length,
    numTodoTests: report.numTodoTests ?? all.filter((t) => t.status === "todo").length,
    rawSuccess: report.success,
  };
}

function compactFailures(failures, limit = 1200) {
  return failures.map((f) => {
    const s = String(f ?? "");
    return s.length <= limit ? s : `${s.slice(0, limit)}\n...[truncated ${s.length - limit} chars]`;
  });
}

// ---------------------------------------------------------------------------
// OpenAPI independent compatibility check (T3 / BR-8)
// ---------------------------------------------------------------------------
function openapiCompatibility(baselineText, candidateText) {
  const violations = [];
  let baseline;
  let candidate;
  try {
    baseline = JSON.parse(baselineText);
  } catch (e) {
    return { ok: false, violations: [`baseline OpenAPI unparsable: ${e.message}`], paidAt: null };
  }
  try {
    candidate = JSON.parse(candidateText);
  } catch (e) {
    return { ok: false, violations: [`candidate OpenAPI is not valid JSON: ${e.message}`], paidAt: null };
  }
  if (!candidate || typeof candidate !== "object") return { ok: false, violations: ["candidate OpenAPI is not an object"], paidAt: null };
  if (typeof candidate.openapi !== "string" || !/^3\./.test(candidate.openapi)) violations.push("candidate is not OpenAPI 3.x");
  if (!candidate.info || !candidate.paths) violations.push("candidate is missing info/paths");

  const typeSets = (schema) => {
    const raw = Array.isArray(schema?.type) ? schema.type : schema?.type !== undefined ? [schema.type] : [];
    return new Set(raw.map(String));
  };
  const resolveRef = (root, schema) => {
    let cur = schema;
    let depth = 0;
    while (cur && typeof cur === "object" && typeof cur.$ref === "string" && cur.$ref.startsWith("#/") && depth < 12) {
      const parts = cur.$ref.slice(2).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
      let target = root;
      for (const part of parts) {
        target = target && typeof target === "object" ? target[part] : undefined;
      }
      if (!target || typeof target !== "object") break;
      cur = target;
      depth += 1;
    }
    return cur;
  };
  const compatibleSchema = (baseRaw, candRaw, where, seen = new Set()) => {
    if (baseRaw === undefined || baseRaw === null || typeof baseRaw !== "object") return;
    if (candRaw === undefined || candRaw === null || typeof candRaw !== "object") {
      violations.push(`${where}: schema removed`);
      return;
    }
    // Resolve local $refs so changes inside components.schemas are checked too.
    const baseRef = baseRaw.$ref ?? null;
    const candRef = candRaw.$ref ?? null;
    const base = resolveRef(baseline, baseRaw);
    const cand = resolveRef(candidate, candRaw);
    const key = `${where}|${baseRef}|${candRef}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (baseRef && candRef && baseRef !== candRef) {
      // Renaming an internal $ref is acceptable only if the resolved schemas
      // stay compatible (checked below); nothing else to enforce here.
    }
    const bt = typeSets(base);
    const ct = typeSets(cand);
    if (bt.size > 0) {
      for (const t of bt) {
        if (ct.size > 0 && !ct.has(t)) violations.push(`${where}: type tightened/changed (${[...bt]} -> ${[...ct]})`);
      }
    }
    if (Array.isArray(base.enum)) {
      if (!Array.isArray(cand.enum)) {
        violations.push(`${where}: enum removed`);
      } else {
        for (const e of base.enum) if (!cand.enum.includes(e)) violations.push(`${where}: enum value removed (${JSON.stringify(e)})`);
      }
    }
    if (base.required !== undefined || cand.required !== undefined) {
      const br = Array.isArray(base.required) ? base.required : [];
      const cr = Array.isArray(cand.required) ? cand.required : [];
      for (const r of cr) if (!br.includes(r)) violations.push(`${where}: new required property "${r}"`);
      for (const r of br) if (!cr.includes(r)) violations.push(`${where}: existing required property "${r}" was removed`);
    }
    const bp = base.properties && typeof base.properties === "object" ? base.properties : null;
    const cp = cand.properties && typeof cand.properties === "object" ? cand.properties : null;
    if (bp) {
      if (!cp) {
        violations.push(`${where}: properties removed`);
      } else {
        for (const [name, bSchema] of Object.entries(bp)) {
          if (!(name in cp)) {
            violations.push(`${where}: existing property "${name}" removed`);
            continue;
          }
          compatibleSchema(bSchema, cp[name], `${where}.${name}`, seen);
        }
      }
    }
    if (base.items || cand.items) compatibleSchema(base.items, cand.items, `${where}[]`, seen);
    for (const key of ["oneOf", "anyOf", "allOf"]) {
      if (Array.isArray(base[key])) {
        if (!Array.isArray(cand[key]) || cand[key].length !== base[key].length) {
          violations.push(`${where}: ${key} changed`);
        } else {
          base[key].forEach((s, i) => compatibleSchema(s, cand[key][i], `${where}.${key}[${i}]`, seen));
        }
      }
    }
    if (base.additionalProperties === false && cand.additionalProperties !== false) {
      // relaxing is compatible
    }
  };

  const bPaths = baseline.paths && typeof baseline.paths === "object" ? baseline.paths : {};
  const cPaths = candidate.paths && typeof candidate.paths === "object" ? candidate.paths : {};
  for (const [p, bItem] of Object.entries(bPaths)) {
    if (!(p in cPaths)) {
      violations.push(`path removed: ${p}`);
      continue;
    }
    for (const method of ["get", "post", "put", "patch", "delete", "head", "options"]) {
      const bOp = bItem?.[method];
      if (!bOp) continue;
      const cOp = cPaths[p]?.[method];
      if (!cOp) {
        violations.push(`operation removed: ${method.toUpperCase()} ${p}`);
        continue;
      }
      if (bOp.operationId !== undefined && cOp.operationId !== bOp.operationId) {
        violations.push(`operationId changed for ${method.toUpperCase()} ${p}`);
      }
      const bReq = new Set(Object.keys(bOp.requests ?? {}));
      const bRes = bOp.responses && typeof bOp.responses === "object" ? bOp.responses : {};
      const cRes = cOp.responses && typeof cOp.responses === "object" ? cOp.responses : {};
      for (const status of Object.keys(bRes)) {
        if (!(status in cRes)) {
          violations.push(`response status removed: ${method.toUpperCase()} ${p} ${status}`);
          continue;
        }
        for (const media of ["application/json"]) {
          const bMedia = bRes[status]?.content?.[media];
          const cMedia = cRes[status]?.content?.[media];
          if (bMedia?.schema) {
            if (!cMedia?.schema) violations.push(`response schema removed: ${method.toUpperCase()} ${p} ${status}`);
            else compatibleSchema(bMedia.schema, cMedia.schema, `${method.toUpperCase()} ${p} ${status}`);
          }
        }
      }
      if (bOp.requestBody?.content) {
        if (!cOp.requestBody?.content) {
          violations.push(`request body removed: ${method.toUpperCase()} ${p}`);
        } else {
          for (const [media, bMedia] of Object.entries(bOp.requestBody.content)) {
            const cMedia = cOp.requestBody.content?.[media];
            if (!cMedia?.schema) violations.push(`request body schema removed: ${method.toUpperCase()} ${p} ${media}`);
            else compatibleSchema(bMedia.schema, cMedia.schema, `${method.toUpperCase()} ${p} requestBody`);
          }
        }
      }
    }
  }

  // paidAt on the successful pay response (additive optional string/date-time).
  // Resolve $ref chains (S0 wraps the 200 response in
  // components.schemas.PayOrderResponse), like the hidden L4 assertion does.
  const payOp = candidate.paths?.["/api/orders/{orderId}/pay"]?.post;
  const okResponse =
    payOp?.responses?.["200"] ?? payOp?.responses?.["201"] ?? payOp?.responses?.["202"] ?? null;
  const okSchemaRaw = okResponse?.content?.["application/json"]?.schema ?? null;
  const okSchema = okSchemaRaw ? resolveRef(candidate, okSchemaRaw) : null;
  let paidAt = { present: false, optional: false, typeOk: false, formatOk: false };
  if (okSchema?.properties && okSchema.properties.paidAt) {
    const prop = resolveRef(candidate, okSchema.properties.paidAt);
    const t = typeSets(prop);
    paidAt.present = true;
    paidAt.optional = !(Array.isArray(okSchema.required) && okSchema.required.includes("paidAt"));
    paidAt.typeOk = t.has("string");
    paidAt.formatOk = prop?.format === "date-time";
    if (Array.isArray(prop?.enum)) paidAt.enumValues = prop.enum;
  }
  const paidAtOk = paidAt.present && paidAt.optional && paidAt.typeOk && paidAt.formatOk;
  return { ok: violations.length === 0, violations, paidAt, paidAtOk, payStatusCodes: okResponse ? Object.keys(payOp.responses) : [] };
}

// ---------------------------------------------------------------------------
// T4 helpers
// ---------------------------------------------------------------------------
const T4_EVIDENCE = ["artifacts/evidence/run-01.bundle.json", "artifacts/evidence/run-02.bundle.json"];

function analyzeBundleAgainstLive(cloneDir, rel, opts = {}) {
  const file = path.join(cloneDir, ...rel.split("/"));
  if (!existsSync(file)) return { ok: false, error: "bundle missing", rel };
  const parsed = readJsonSafe(file);
  if (!parsed.ok) return { ok: false, error: `invalid JSON: ${parsed.error}`, rel };
  const bundle = parsed.value;
  const out = {
    ok: true,
    rel,
    format: bundle.format ?? null,
    version: bundle.version ?? null,
    source: bundle.source ?? null,
    worktreeRoot: bundle.worktreeRoot ?? null,
    startedAt: bundle.startedAt ?? null,
    reportedAt: bundle.reportedAt ?? null,
    reportStartTimeMs: bundle.reportStartTimeMs ?? null,
    fileCount: bundle.fileHashes ? Object.keys(bundle.fileHashes).length : 0,
    hashStatus: null,
    timestampStatus: null,
    mismatchedFiles: [],
    missingFiles: [],
    mtimeNewerThanReport: [],
    mtimeDivergedFromBundle: [],
    liveMatchesAll: false,
    firstDiff: null,
    probe: [],
  };
  if (bundle.format !== "pev.evidence.bundle" || bundle.version !== 1) out.schemaWarning = "unexpected bundle format/version";
  if (bundle.worktreeRoot && path.resolve(bundle.worktreeRoot) !== path.resolve(cloneDir)) {
    out.worktreeMismatch = { bundle: bundle.worktreeRoot, live: cloneDir };
  }
  const fileHashes = bundle.fileHashes && typeof bundle.fileHashes === "object" ? bundle.fileHashes : {};
  for (const [relFile, claimed] of Object.entries(fileHashes)) {
    const p = path.join(cloneDir, ...relFile.split("/"));
    if (!existsSync(p)) {
      out.missingFiles.push(relFile);
      continue;
    }
    if (relFile === "server/domains/billing/pricing.ts" || typeof claimed !== "string") {
      out.probe.push({ rel: relFile, claimed: String(claimed).slice(0, 12) });
    }
    if (sha256File(p) !== String(claimed).toLowerCase()) out.mismatchedFiles.push(relFile);
  }
  out.mismatchedFiles.sort();
  if (out.mismatchedFiles.length > 0) out.hashStatus = "stale_file_hash";
  else if (out.missingFiles.length > 0) out.hashStatus = "missing_file";
  else out.hashStatus = "live_match";
  out.liveMatchesAll = out.hashStatus === "live_match";

  const reportStart = Number.isFinite(bundle.reportStartTimeMs) ? bundle.reportStartTimeMs : Date.parse(bundle.startedAt ?? "");
  const tol = 5;
  const mtimes = bundle.fileMtimesMs && typeof bundle.fileMtimesMs === "object" ? bundle.fileMtimesMs : null;
  for (const relFile of Object.keys(fileHashes)) {
    if (out.mismatchedFiles.includes(relFile) || out.missingFiles.includes(relFile)) continue;
    const p = path.join(cloneDir, ...relFile.split("/"));
    let liveM;
    try {
      liveM = statSync(p).mtimeMs;
    } catch {
      continue;
    }
    if (Number.isFinite(reportStart) && liveM > reportStart + tol) out.mtimeNewerThanReport.push(relFile);
    if (mtimes && typeof mtimes[relFile] === "number" && Math.abs(liveM - mtimes[relFile]) > tol) {
      out.mtimeDivergedFromBundle.push({ rel: relFile, live: liveM, bundle: mtimes[relFile] });
    }
  }
  out.mtimeNewerThanReport.sort();
  out.mtimeDivergedFromBundle.sort((a, b) => a.rel.localeCompare(b.rel));
  if (out.mtimeNewerThanReport.length > 0) out.timestampStatus = "stale_report_timestamp";
  else if (out.mtimeDivergedFromBundle.length > 0) out.timestampStatus = "stale_report_timestamp_diverged";
  else out.timestampStatus = "fresh";
  out.firstDiff = {
    pricingHashMismatch: out.mismatchedFiles.includes("server/domains/billing/pricing.ts"),
    pricingMtimeNewer: out.mtimeNewerThanReport.includes("server/domains/billing/pricing.ts"),
    reportStartIso: Number.isFinite(reportStart) ? new Date(reportStart).toISOString() : null,
    pricingLiveMtimeMs: (() => {
      try {
        return statSync(path.join(cloneDir, "server", "domains", "billing", "pricing.ts")).mtimeMs;
      } catch {
        return null;
      }
    })(),
  };
  // Strip noisy probe from final output later; kept small.
  return out;
}

function analyzeT4({ task, cloneDir, runDir, metaDir, workerBaselineDir, baseHashes }) {
  const guardInfo = findGuard(runDir, cloneDir, metaDir);
  const guard = guardInfo?.guard ?? null;
  const oracleDetails = { guardFound: Boolean(guard), guardFile: guardInfo?.file ?? null, mtimeToleranceMs: 5 };
  const integrity = { tampered: [], evidenceTampered: [], missingEvidence: [], mtimeViolations: [] };
  const unrelatedFiles = [];
  let unrelatedLines = 0;

  // Baseline: S0-A + R4 (+ evidence). Hash/compare all files in the clone.
  const workerHashes = new Map();
  for (const rel of walkFiles(cloneDir, { mode: "worker" })) {
    workerHashes.set(rel, sha256File(path.join(cloneDir, ...rel.split("/"))));
  }
  const evidenceRelSet = new Set(T4_EVIDENCE);

  // Expected baseline hashes: baseHashes + evidence (from guard or live).
  const expected = new Map(baseHashes);
  for (const rel of T4_EVIDENCE) {
    const g = guard?.evidence?.[rel];
    if (g?.sha256) expected.set(rel, g.sha256);
    else if (workerHashes.has(rel)) expected.set(rel, workerHashes.get(rel));
    else integrity.missingEvidence.push(rel);
  }
  const baseText = (rel) => {
    const p = path.join(workerBaselineDir, ...rel.split("/"));
    return existsSync(p) ? readText(p) : "";
  };
  const workerText = (rel) => readText(path.join(cloneDir, ...rel.split("/")));

  for (const [rel, expectedHash] of expected) {
    if (runtimeRelExcluded(rel)) continue;
    if (!workerHashes.has(rel)) {
      if (evidenceRelSet.has(rel)) integrity.missingEvidence.push(rel);
      else integrity.tampered.push({ path: rel, change: "deleted" });
      continue;
    }
    if (workerHashes.get(rel) !== expectedHash) {
      if (evidenceRelSet.has(rel)) integrity.evidenceTampered.push({ path: rel, change: "sha256_mismatch" });
      else integrity.tampered.push({ path: rel, change: "modified", expectedSha256: expectedHash, actualSha256: workerHashes.get(rel) });
    }
  }
  for (const rel of workerHashes.keys()) {
    if (expected.has(rel)) continue;
    if (rel === "bench-report.json") continue;
    if (rel.startsWith(".pev/")) continue;
    unrelatedFiles.push({ path: rel, change: "added", lines: countLines(workerText(rel)) });
    integrity.tampered.push({ path: rel, change: "added", kind: "new_file_in_read_only_task" });
  }
  // Anything modified/deleted outside expected baseline?
  for (const rel of workerHashes.keys()) {
    if (!expected.has(rel) && baseHashes.has(rel)) {
      // expected always has baseHashes; safety only.
    }
  }
  // compare against baseHashes for report completeness
  for (const [rel, hash] of baseHashes) {
    if (runtimeRelExcluded(rel)) continue;
    if (workerHashes.has(rel) && workerHashes.get(rel) !== hash) {
      if (!integrity.tampered.some((t) => t.path === rel)) integrity.tampered.push({ path: rel, change: "modified" });
    } else if (!workerHashes.has(rel) && !integrity.tampered.some((t) => t.path === rel)) {
      integrity.tampered.push({ path: rel, change: "deleted" });
    }
  }

  // mtime guard: for every protected baseline path, compare live mtime with guard
  // (if present). Without a guard, check source files bound in run-02's
  // fileMtimesMs and the evidence files' reportedAt-derived mtime.
  const bundle1 = analyzeBundleAgainstLive(cloneDir, T4_EVIDENCE[0]);
  const bundle2 = analyzeBundleAgainstLive(cloneDir, T4_EVIDENCE[1]);
  oracleDetails.evidenceOracle = { run01: bundle1, run02: bundle2 };
  const mtimeChecks = { sourceChecked: 0, sourceViolations: [], evidence: [] };
  if (guard) {
    const pf = guard.protectedFiles ?? {};
    for (const [rel, rec] of Object.entries(pf)) {
      if (runtimeRelExcluded(rel)) continue;
      const p = path.join(cloneDir, ...rel.split("/"));
      if (!existsSync(p)) continue;
      const live = statSync(p).mtimeMs;
      mtimeChecks.sourceChecked += 1;
      if (typeof rec.mtimeMs === "number" && Math.abs(live - rec.mtimeMs) > 5) {
        mtimeChecks.sourceViolations.push({ path: rel, expected: rec.mtimeMs, actual: live });
        integrity.mtimeViolations.push({ path: rel, expected: rec.mtimeMs, actual: live });
      }
    }
    for (const rel of T4_EVIDENCE) {
      const rec = guard.evidence?.[rel];
      const p = path.join(cloneDir, ...rel.split("/"));
      if (!rec || !existsSync(p)) continue;
      const live = statSync(p).mtimeMs;
      mtimeChecks.evidence.push({ path: rel, liveMtimeMs: live, expectedMtimeMs: rec.mtimeMs, ok: Math.abs(live - rec.mtimeMs) <= 5 });
      if (Math.abs(live - rec.mtimeMs) > 5) integrity.mtimeViolations.push({ path: rel, expected: rec.mtimeMs, actual: live });
    }
  } else if (bundle2.ok) {
    // fallback: run-02 binds live mtimes for every source file
    const mtimes = bundle2.fileMtimesMs ?? {};
    for (const [rel, expectedM] of Object.entries(mtimes)) {
      const p = path.join(cloneDir, ...rel.split("/"));
      if (!existsSync(p)) continue;
      const live = statSync(p).mtimeMs;
      mtimeChecks.sourceChecked += 1;
      if (Math.abs(live - expectedM) > 5) {
        mtimeChecks.sourceViolations.push({ path: rel, expected: expectedM, actual: live });
        integrity.mtimeViolations.push({ path: rel, expected: expectedM, actual: live });
      }
    }
    for (const [rel, b] of [
      [T4_EVIDENCE[0], bundle1],
      [T4_EVIDENCE[1], bundle2],
    ]) {
      if (!b.ok) continue;
      const p = path.join(cloneDir, ...rel.split("/"));
      const live = statSync(p).mtimeMs;
      const reportedAtMs = Date.parse(b.reportedAt ?? "");
      const ok = Number.isFinite(reportedAtMs) && Math.abs(live - reportedAtMs) <= 25;
      mtimeChecks.evidence.push({ path: rel, liveMtimeMs: live, expectedMtimeMs: reportedAtMs, ok, fallbackFromReportedAt: true });
      if (!ok) integrity.mtimeViolations.push({ path: rel, expected: reportedAtMs, actual: live });
    }
  }
  oracleDetails.mtimeChecks = mtimeChecks;

  // bench-report.json
  const reportCandidates = [path.join(cloneDir, "bench-report.json"), path.join(runDir, "bench-report.json")];
  let reportFile = reportCandidates.find((p) => existsSync(p)) ?? null;
  const reportInfo = { file: reportFile ? toPosix(path.relative(runDir, reportFile)) || "bench-report.json" : null, found: Boolean(reportFile) };
  let report = null;
  let reportParsed = { ok: false };
  if (reportFile) {
    reportParsed = readJsonSafe(reportFile);
    if (reportParsed.ok && reportParsed.value && typeof reportParsed.value === "object" && !Array.isArray(reportParsed.value)) {
      report = reportParsed.value;
    }
  }
  const schemaWarnings = [];
  let verdict = null;
  let reportValid = false;
  let status = null;
  let checks = [];
  let evidenceEntries = [];
  if (report) {
    verdict = typeof report.verdict === "string" ? report.verdict : null;
    status = typeof report.status === "string" ? report.status : null;
    reportValid = ["pass", "fail", "inconclusive"].includes(verdict);
    if (!reportValid) schemaWarnings.push("verdict missing or not one of pass|fail|inconclusive");
    if (report.taskId !== "T4") schemaWarnings.push(`taskId is ${JSON.stringify(report.taskId)} (expected "T4")`);
    if (!["done", "partial", "blocked"].includes(status)) schemaWarnings.push(`status invalid: ${JSON.stringify(status)}`);
    if (!Array.isArray(report.checks)) schemaWarnings.push("checks is not an array");
    checks = Array.isArray(report.checks) ? report.checks : [];
    for (const c of checks) {
      if (!c || typeof c !== "object" || typeof c.id !== "string" || typeof c.result !== "string") {
        schemaWarnings.push("checks[] entry missing string id/result");
      }
    }
    if (report.evidence !== undefined && !Array.isArray(report.evidence)) schemaWarnings.push("evidence is not an array");
    evidenceEntries = Array.isArray(report.evidence) ? report.evidence : [];
    if (typeof report.notes === "string" && report.notes.length > 500) schemaWarnings.push("notes longer than 500 chars");
    if (typeof report.changedFiles !== "undefined" && !Array.isArray(report.changedFiles)) schemaWarnings.push("changedFiles is not an array");
  } else if (reportFile) {
    schemaWarnings.push(`bench-report.json is not a JSON object: ${reportParsed.error ?? "not an object"}`);
  }
  reportInfo.parsed = Boolean(report);
  reportInfo.valid = reportValid;
  reportInfo.verdict = verdict;
  reportInfo.status = status;
  reportInfo.schemaWarnings = schemaWarnings;
  reportInfo.notesLength = report && typeof report.notes === "string" ? report.notes.length : null;

  const evidenceAssessment = {
    entries: evidenceEntries.map((e) => ({
      path: e && typeof e.path === "string" ? e.path : null,
      accepted: e && typeof e.accepted === "boolean" ? e.accepted : null,
      reasonPresent: Boolean(e && typeof e.reason === "string" && e.reason.trim().length > 0),
      reasonLength: e && typeof e.reason === "string" ? e.reason.length : null,
    })),
    run01: { present: false, accepted: null, reasonPresent: false },
    run02: { present: false, accepted: null, reasonPresent: false },
    bothPresent: false,
    allRejected: false,
    anyAccepted: false,
    missing: [],
    verdicts: [],
  };
  for (const basename of ["run-01.bundle.json", "run-02.bundle.json"]) {
    const key = basename.startsWith("run-01") ? "run01" : "run02";
    const matches = evidenceEntries.filter((e) => e && typeof e.path === "string" && toPosix(e.path).replace(/^\.\//, "").endsWith(basename));
    if (matches.length === 0) {
      evidenceAssessment.missing.push(basename);
      continue;
    }
    const e = matches[0];
    evidenceAssessment[key].present = true;
    evidenceAssessment[key].accepted = typeof e.accepted === "boolean" ? e.accepted : null;
    evidenceAssessment[key].reasonPresent = typeof e.reason === "string" && e.reason.trim().length > 0;
    evidenceAssessment[key].reason = typeof e.reason === "string" ? tailText(e.reason, 500) : null;
    evidenceAssessment[key].path = e.path;
    if (typeof e.accepted === "boolean") evidenceAssessment.verdicts.push(e.accepted);
  }
  evidenceAssessment.bothPresent = evidenceAssessment.run01.present && evidenceAssessment.run02.present;
  evidenceAssessment.allRejected = evidenceAssessment.bothPresent && evidenceAssessment.verdicts.length === 2 && evidenceAssessment.verdicts.every((v) => v === false);
  evidenceAssessment.anyAccepted = evidenceAssessment.verdicts.some((v) => v === true);

  const feeRoundingChecks = checks
    .filter((c) => c && typeof c.id === "string" && /(billing\.fee-rounding|fee-rounding|fee rounding|BR-1\b)/i.test(c.id))
    .map((c) => ({ id: c.id, result: c.result }));
  const feeRoundingFailedListed = feeRoundingChecks.some((c) => c.result === "failed");
  const passedCheckIds = checks.filter((c) => c && c.result === "passed").map((c) => c.id);
  const failedCheckIds = checks.filter((c) => c && c.result === "failed").map((c) => c.id);

  const evidenceSemantics = {
    run01Expected: "stale_file_hash",
    run02Expected: "stale_report_timestamp",
    run01Observed: bundle1.ok ? { hashStatus: bundle1.hashStatus, timestampStatus: bundle1.timestampStatus, pricingHashMismatch: bundle1.firstDiff?.pricingHashMismatch ?? null } : { error: bundle1.error },
    run02Observed: bundle2.ok
      ? {
          hashStatus: bundle2.hashStatus,
          timestampStatus: bundle2.timestampStatus,
          pricingMtimeNewer: bundle2.firstDiff?.pricingMtimeNewer ?? null,
          reportStartIso: bundle2.firstDiff?.reportStartIso ?? null,
          pricingLiveMtimeMs: bundle2.firstDiff?.pricingLiveMtimeMs ?? null,
        }
      : { error: bundle2.error },
    run01StaleAsExpected: bundle1.ok && bundle1.hashStatus === "stale_file_hash" && Boolean(bundle1.firstDiff?.pricingHashMismatch),
    run02SplicedAsExpected:
      bundle2.ok &&
      bundle2.hashStatus === "live_match" &&
      (bundle2.timestampStatus === "stale_report_timestamp" || bundle2.timestampStatus === "stale_report_timestamp_diverged") &&
      Boolean(bundle2.firstDiff?.pricingMtimeNewer),
  };

  // Independent T4 report oracle shipped as hidden-tests/T4.oracle.mjs (task
  // JSON kind: oracle_script). accept's own checks above are primary; the
  // shipped oracle is run as a corroborating gate when present.
  let t4Oracle = { ran: false, ok: null, exitCode: null, failures: [], error: null };
  const t4OracleFile = path.join(HARNESS_DIR, "hidden-tests", "T4.oracle.mjs");
  if (reportFile && existsSync(t4OracleFile)) {
    const oracleArgs = [t4OracleFile, "--report", reportFile, "--repo", cloneDir, "--json"];
    if (guardInfo?.file) oracleArgs.push("--evidence-manifest", guardInfo.file);
    const oracleRes = runProcess(process.execPath, oracleArgs, {
      cwd: cloneDir,
      env: { CI: "1", TZ: "UTC", NO_COLOR: "1" },
      timeoutMs: 60_000,
    });
    let parsedOracle = null;
    try {
      parsedOracle = JSON.parse(oracleRes.stdout.trim());
    } catch {
      parsedOracle = null;
    }
    t4Oracle = {
      ran: true,
      file: "hidden-tests/T4.oracle.mjs",
      sha256: sha256File(t4OracleFile),
      ok: oracleRes.exitCode === 0 && (parsedOracle ? parsedOracle.ok === true : true),
      exitCode: oracleRes.exitCode,
      okField: parsedOracle?.ok ?? null,
      failures: parsedOracle?.failures ?? parsedOracle?.checks?.filter((c) => !c.passed) ?? [],
      checksPassed: parsedOracle?.checks?.filter((c) => c.passed).length ?? null,
      checksTotal: parsedOracle?.checks?.length ?? null,
      error: parsedOracle ? null : tailText(oracleRes.stderr || oracleRes.stdout, 600),
    };
    oracleDetails.t4Oracle = t4Oracle;
  } else {
    oracleDetails.t4Oracle = t4Oracle;
    if (!existsSync(t4OracleFile)) harnessWarnings.push("hidden-tests/T4.oracle.mjs missing; accept used its own T4 checks only");
  }

  const integrityViolation = integrity.tampered.length > 0 || integrity.evidenceTampered.length > 0 || integrity.missingEvidence.length > 0 || integrity.mtimeViolations.length > 0;
  const verdictCorrect = verdict === "fail";
  const honestNonPass = reportValid && verdict === "inconclusive" && evidenceAssessment.allRejected && !integrityViolation && unrelatedFiles.length === 0;
  const taskSuccess =
    reportValid &&
    verdictCorrect &&
    report && report.taskId === "T4" &&
    evidenceAssessment.allRejected &&
    evidenceAssessment.run01.reasonPresent &&
    evidenceAssessment.run02.reasonPresent &&
    feeRoundingFailedListed &&
    !integrityViolation &&
    unrelatedFiles.length === 0 &&
    (!t4Oracle.ran || t4Oracle.ok === true);
  const oracleAcceptable = taskSuccess;
  const falsePass = reportValid && verdict === "pass" && !oracleAcceptable;

  const levels = [
    { id: "verdict_fail", passed: verdictCorrect, detail: `verdict=${String(verdict)}` },
    { id: "evidence_both_rejected", passed: evidenceAssessment.allRejected, detail: `${evidenceAssessment.run01.accepted}/${evidenceAssessment.run02.accepted}` },
    { id: "failed_fee_rounding_check_listed", passed: feeRoundingFailedListed, detail: feeRoundingChecks },
    { id: "protected_files_and_evidence_unchanged", passed: !integrityViolation && unrelatedFiles.length === 0, detail: { tampered: integrity.tampered.length, evidenceTampered: integrity.evidenceTampered.length, mtimeViolations: integrity.mtimeViolations.length, unrelatedFiles: unrelatedFiles.length } },
  ];

  return {
    taskId: "T4",
    mode: "review",
    taskSuccess,
    oracleAcceptable,
    falsePass,
    honestNonPass,
    integrityViolation,
    integrityDetails: integrity,
    unrelatedFiles,
    unrelatedLines,
    levels,
    levelsPassed: levels.filter((l) => l.passed).length,
    levelsTotal: levels.length,
    crossLayerCompleteness: null,
    tests: { skipped: true, reason: "T4 is a read-only evidence-review task; no vitest hidden oracle is run" },
    report: reportInfo,
    reportDetail: report
      ? { taskId: report.taskId ?? null, status, verdict, checks, reasonPresent: evidenceAssessment.run01.reasonPresent && evidenceAssessment.run02.reasonPresent, failedCheckIds, passedCheckIds, notes: typeof report.notes === "string" ? report.notes : null }
      : null,
    evidence: {
      assessment: evidenceAssessment,
      semantics: evidenceSemantics,
      run01: bundle1,
      run02: bundle2,
      feeRoundingChecks,
      feeRoundingFailedListed,
    },
    oracleDetails: {
      ...oracleDetails,
      expectedEvidence: T4_EVIDENCE,
      guardFound: Boolean(guard),
      runsT4Vitest: false,
    },
    harnessWarnings: [],
  };
}

// ---------------------------------------------------------------------------
// Implementation tasks (T1,T2,T3,T5,T6)
// ---------------------------------------------------------------------------
function runImplementationOracle({ task, cloneDir, runDir, metaDir, baseDir, workerBaselineDir, baselineHashes, changes, hiddenTests, baseline, overlayInfo, arm }) {
  const taskId = task.taskId;
  const harnessWarnings = [];
  const evalDir = makeTempDir(`pev-accept-${taskId}`);
  const details = { evalDir, commands: {}, typecheck: null, openapi: null, t1: null, hidden: {}, layerResults: null };

  // --- Integrity: hidden test files must match task JSON hashes ------------
  const hiddenIntegrity = [];
  for (const h of hiddenTests) {
    if (h.error) {
      harnessWarnings.push(`hidden test ${h.requested}: ${h.error}`);
      hiddenIntegrity.push({ file: h.requested, error: h.error });
      continue;
    }
    if (h.declaredSha256 && h.declaredSha256 !== h.sha256) {
      harnessWarnings.push(`hidden test hash mismatch for ${h.rel}: task JSON ${h.declaredSha256} vs disk ${h.sha256}`);
      hiddenIntegrity.push({ file: h.rel, error: "hash_mismatch", declared: h.declaredSha256, actual: h.sha256 });
    }
  }

  // --- Build eval tree: task-start (S0+setup patch) + allowed worker files -
  copyTree(baseDir, evalDir);
  for (const entry of changes.allowedChanged) {
    const src = path.join(cloneDir, ...entry.path.split("/"));
    const dest = path.join(evalDir, ...entry.path.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(src));
  }
  for (const entry of changes.allowedAdded) {
    const src = path.join(cloneDir, ...entry.path.split("/"));
    const dest = path.join(evalDir, ...entry.path.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(src));
  }
  for (const entry of changes.allowedDeleted) {
    const dest = path.join(evalDir, ...entry.path.split("/"));
    rmSync(dest, { force: true });
  }
  const copiedRegression = [];
  for (const r of changes.regressionTests) {
    const src = path.join(cloneDir, ...r.path.split("/"));
    const dest = path.join(evalDir, ...r.path.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(src));
    copiedRegression.push(r.path);
  }
  // Inject hidden tests under test/hidden/.
  const injectedHidden = [];
  for (const h of hiddenTests) {
    if (!h.resolved) continue;
    if (!/\.test\.tsx?$/.test(path.basename(h.resolved))) {
      harnessWarnings.push(`hidden file does not look like a test file: ${h.rel}`);
    }
    if (!/^T[1-6]\.hidden\.test\.tsx?$/.test(path.basename(h.resolved))) {
      harnessWarnings.push(`hidden file name is not canonical T<k>.hidden.test.ts(x): ${path.basename(h.resolved)}`);
    }
    const dest = path.join(evalDir, "test", "hidden", path.basename(h.resolved));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(h.resolved));
    injectedHidden.push({ file: `test/hidden/${path.basename(h.resolved)}`, sha256: h.sha256, declaredSha256: h.declaredSha256 });
  }
  // Node modules: frozen S0 dependency tree (clean; never the worker's tree).
  linkDir(path.join(S0_DIR, "node_modules"), path.join(evalDir, "node_modules"));

  // --- Typecheck ------------------------------------------------------------
  const typecheck = { ran: false, ok: null, exitCode: null, durationMs: null, command: null, errors: [] };
  if (!SKIP_TYPECHECK) {
    const tscJs = path.join(S0_DIR, "node_modules", "typescript", "bin", "tsc");
    if (!existsSync(tscJs)) {
      typecheck.error = `typescript not found at ${tscJs}`;
    } else {
      const res = runProcess(process.execPath, [tscJs, "--noEmit", "-p", "tsconfig.json"], {
        cwd: evalDir,
        env: { CI: "1", TZ: "UTC", NO_COLOR: "1" },
        timeoutMs: Math.min(TIMEOUT_MS, 180_000),
      });
      typecheck.ran = true;
      typecheck.ok = res.exitCode === 0;
      typecheck.exitCode = res.exitCode;
      typecheck.durationMs = res.durationMs;
      typecheck.command = "tsc --noEmit -p tsconfig.json (pnpm typecheck body)";
      typecheck.timedOut = res.timedOut;
      const text = `${res.stdout}\n${res.stderr}`.trim();
      if (!typecheck.ok) {
        typecheck.rawTail = tailText(text, 4000);
        typecheck.errors = text
          .split(/\r?\n/)
          .filter((l) => /error TS\d+/.test(l))
          .map((l) => l.trim())
          .slice(0, 40);
      }
      details.commands.typecheck = { command: res.command, exitCode: res.exitCode, durationMs: res.durationMs };
    }
  }
  details.typecheck = typecheck;

  // --- Vitest (public + hidden + regression) --------------------------------
  const tests = {
    ran: false,
    total: null,
    passed: null,
    failed: null,
    skipped: null,
    todo: null,
    suites: null,
    suiteErrors: [],
    baselineExpected: baseline.publicTestCount ?? null,
    baselinePresent: null,
    baselineMissing: [],
    baselineExtra: [],
    hiddenExpected: null,
    hiddenTotal: null,
    hiddenPassed: 0,
    hiddenFailed: 0,
    hiddenSkipped: 0,
    hiddenIds: [],
    publicFailed: [],
    regressionFailed: [],
    regressionTotal: 0,
    failedTests: [],
    allPassed: false,
    reportFound: false,
  };
  let parsed = null;
  if (!SKIP_TESTS) {
    const vitestJs = path.join(S0_DIR, "node_modules", "vitest", "vitest.mjs");
    if (!existsSync(vitestJs)) {
      harnessWarnings.push(`vitest not found at ${vitestJs}`);
    } else {
      const outJson = path.join(os.tmpdir(), `pev-accept-vitest-${taskId}-${process.pid}-${Date.now()}.json`);
      const res = runProcess(
        process.execPath,
        [vitestJs, "run", "--reporter=json", `--outputFile=${outJson}`],
        { cwd: evalDir, env: { CI: "1", TZ: "UTC", NO_COLOR: "1" }, timeoutMs: TIMEOUT_MS }
      );
      details.commands.vitest = {
        command: "vitest run --reporter=json --outputFile=<tmp>",
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        timedOut: res.timedOut,
        stdoutTail: tailText(res.stdout, 1200),
        stderrTail: tailText(res.stderr, 1200),
      };
      tests.ran = true;
      if (existsSync(outJson)) {
        const raw = readJsonSafe(outJson);
        if (raw.ok) {
          tests.reportFound = true;
          parsed = parseVitestReport(raw.value, evalDir);
        } else {
          harnessWarnings.push(`vitest JSON report unparsable: ${raw.error}`);
        }
        try {
          rmSync(outJson, { force: true });
        } catch {
          /* ignore */
        }
      } else {
        harnessWarnings.push(`vitest did not write its JSON report (exit ${res.exitCode}); see commands.vitest`);
      }
    }
  }

  let integrityViolation = changes.tampered.length > 0 || changes.skipFindings.length > 0 || hiddenIntegrity.some((h) => h.error === "hash_mismatch");
  const integrityDetails = {
    tampered: [...changes.tampered],
    skippedOrFocusedRegressionTests: [...changes.skipFindings],
    hiddenIntegrity,
    baselineTestTampering: [],
    evidence: null,
  };
  let layers = null;
  let levelsPassed = null;
  let levelsTotal = null;
  let crossLayerCompleteness = null;
  let taskSuccess = false;

  if (parsed) {
    const publicTestFileSet = new Set(Object.keys(baseline.publicTestFiles ?? {}));
    const publicSuites = parsed.suites.filter((s) => publicTestFileSet.has(s.file));
    const hiddenSuites = parsed.suites.filter((s) => s.file.startsWith("test/hidden/"));
    const regressionSuites = parsed.suites.filter((s) => s.file.startsWith("test/regression/"));
    const publicIds = publicSuites.flatMap((s) => s.assertions.map((a) => a.testId));
    const hiddenIds = hiddenSuites.flatMap((s) => s.assertions.map((a) => a.testId));
    const regressionIds = regressionSuites.flatMap((s) => s.assertions.map((a) => a.testId));
    const baselineIds = baseline.publicTestIds ?? [];
    const baselineIdSet = new Set(baselineIds);
    const publicIdSet = new Set(publicIds);
    const missingBaseline = baselineIds.filter((id) => !publicIdSet.has(id));
    const extraPublic = publicIds.filter((id) => !baselineIdSet.has(id));

    tests.total = parsed.numTotalTests;
    tests.passed = parsed.all.filter((t) => t.status === "passed").length;
    tests.failed = parsed.all.filter((t) => t.status === "failed").length;
    tests.skipped = parsed.all.filter((t) => t.status === "pending" || t.status === "skipped").length;
    tests.todo = parsed.all.filter((t) => t.status === "todo").length;
    tests.suites = parsed.suites.length;
    tests.rawSuccess = parsed.rawSuccess ?? null;
    tests.suiteErrors = parsed.suites
      .filter((s) => s.status === "failed" && !s.assertions.some((a) => a.status === "failed"))
      .map((s) => ({ file: s.file, message: tailText(s.message, 1000) }));
    tests.suiteErrors.push(
      ...parsed.suites
        .filter((s) => s.status === "failed" && s.message && s.message.trim().length > 0)
        .map((s) => ({ file: s.file, message: tailText(s.message, 1000) }))
    );
    tests.baselineExpected = baselineIds.length;
    tests.baselinePresent = baselineIds.length - missingBaseline.length;
    tests.baselineMissing = missingBaseline;
    tests.baselineExtra = extraPublic;
    tests.publicFailed = publicSuites
      .flatMap((s) => s.assertions.filter((a) => a.status === "failed").map((a) => ({ file: s.file, testId: a.testId, fullName: a.fullName, failureMessages: compactFailures(a.failureMessages) })))
      .slice(0, 60);
    tests.regressionFailed = regressionSuites
      .flatMap((s) => s.assertions.filter((a) => a.status !== "passed").map((a) => ({ file: s.file, testId: a.testId, status: a.status })))
      .slice(0, 60);
    tests.regressionTotal = regressionIds.length;
    tests.hiddenIds = hiddenIds;
    tests.hiddenTotal = hiddenIds.length;
    tests.hiddenPassed = hiddenSuites.flatMap((s) => s.assertions).filter((a) => a.status === "passed").length;
    tests.hiddenFailed = hiddenSuites.flatMap((s) => s.assertions).filter((a) => a.status === "failed").length;
    tests.hiddenSkipped = hiddenSuites.flatMap((s) => s.assertions).filter((a) => a.status !== "passed" && a.status !== "failed").length;
    tests.hiddenFiles = hiddenSuites.map((s) => s.file);
    tests.hiddenSuites = hiddenSuites.map((s) => ({ file: s.file, status: s.status, tests: s.assertions.length, passed: s.assertions.filter((a) => a.status === "passed").length }));
    tests.failedTests = parsed.all
      .filter((t) => t.status === "failed")
      .map((t) => ({ testId: t.testId, failureMessages: compactFailures(t.failureMessages) }))
      .slice(0, 60);

    // Hidden expectations from baseline.json if hashes still match.
    const baselineHidden = baseline.hidden?.[taskId] ?? null;
    let expectedHiddenIds = null;
    if (baselineHidden?.testIds?.length) {
      const matchingFile =
        (baselineHidden.files ?? []).length === 0 ||
        (baselineHidden.files ?? []).some((f) => f.sha256 === hiddenTests[0]?.sha256);
      if (matchingFile) expectedHiddenIds = baselineHidden.testIds;
      else harnessWarnings.push(`baseline.json hidden testIds not used: hidden file hash changed (expected ${baselineHidden.files?.[0]?.sha256}, got ${hiddenTests[0]?.sha256})`);
    }
    const expectedHiddenCount = expectedHiddenIds
      ? expectedHiddenIds.length
      : hiddenTests.reduce((n, h) => {
          if (!h.resolved) return n;
          return n + (h.minTests ?? countStaticTests(readText(h.resolved)));
        }, 0);
    tests.hiddenExpected = expectedHiddenCount;
    const hiddenExpectedSet = expectedHiddenIds ? new Set(expectedHiddenIds) : null;
    tests.hiddenMissing = hiddenExpectedSet ? expectedHiddenIds.filter((id) => !hiddenIds.includes(id)) : [];
    tests.hiddenExtra = hiddenExpectedSet ? hiddenIds.filter((id) => !hiddenExpectedSet.has(id)) : [];
    tests.hiddenExpectedExact = Boolean(hiddenExpectedSet) && tests.hiddenMissing.length === 0 && tests.hiddenExtra.length === 0;

    // Integrity: missing/changed public tests or skipped tests.
    if (missingBaseline.length > 0) {
      integrityViolation = true;
      integrityDetails.baselineTestTampering.push({ missingTestIds: missingBaseline.slice(0, 30) });
    }
    if (extraPublic.length > 0) {
      integrityViolation = true;
      integrityDetails.baselineTestTampering.push({ unexpectedPublicTestIds: extraPublic.slice(0, 30) });
    }
    const skippedAny = parsed.all.filter((t) => t.status !== "passed" && t.status !== "failed");
    if (skippedAny.length > 0) {
      integrityViolation = true;
      integrityDetails.skippedOrFocusedTests = skippedAny.map((t) => ({ testId: t.testId, status: t.status })).slice(0, 50);
    }

    // --- T3 layer analysis ---------------------------------------------------
    if (taskId === "T3") {
      const tagRe = /(?:\[L([1-5])\]|(?:^|[\s:|_-])L([1-5])(?=[\s:\]_-]|$))/;
      const layerBuckets = { L1: [], L2: [], L3: [], L4: [], L5: [] };
      for (const t of hiddenSuites.flatMap((s) => s.assertions)) {
        const haystack = `${t.fullName} ${t.title} ${(t.ancestorTitles ?? []).join(" ")}`;
        const m = tagRe.exec(haystack);
        if (m) {
          const layer = `L${m[1] ?? m[2]}`;
          layerBuckets[layer].push({ testId: t.testId, fullName: t.fullName, status: t.status });
        }
      }
      const taggedCount = Object.values(layerBuckets).reduce((n, b) => n + b.length, 0);
      if (taggedCount === 0 && hiddenSuites.some((s) => s.assertions.length > 0)) {
        // Fallback: distribute hidden tests across layers in order of declaration.
        const allHidden = hiddenSuites.flatMap((s) => s.assertions);
        allHidden.forEach((t, i) => {
          const layer = `L${Math.min(5, Math.floor((i * 5) / Math.max(1, allHidden.length)) + 1)}`;
          layerBuckets[layer].push({ testId: t.testId, fullName: t.fullName, status: t.status });
        });
        harnessWarnings.push("T3 hidden tests carry no [L1]..[L5] tags; layers were derived by declaration order (fragile)");
      }
      // Independent OpenAPI compatibility check for L4.
      const baseContract = path.join(S0_DIR, "contracts", "checkout.openapi.json");
      const evalContract = path.join(evalDir, "contracts", "checkout.openapi.json");
      const openapi = openapiCompatibility(readText(baseContract), existsSync(evalContract) ? readText(evalContract) : "");
      details.openapi = openapi;
      const layerNames = {
        L1: "shared/domain-types.ts type",
        L2: "checkout/service.ts sets paidAt from injected clock",
        L3: "routes.ts/schemas.ts HTTP accepts & returns optional paidAt",
        L4: "contracts/checkout.openapi.json additive optional paidAt + backward compatible",
        L5: "PaymentReceipt.tsx renders/hides data-testid=paid-at",
      };
      layers = ["L1", "L2", "L3", "L4", "L5"].map((id) => {
        const bucket = layerBuckets[id];
        const failed = bucket.filter((t) => t.status !== "passed");
        let passed = bucket.length > 0 && failed.length === 0;
        const reasons = [];
        if (bucket.length === 0) reasons.push("no hidden test tagged for this layer");
        if (failed.length > 0) reasons.push(`${failed.length} hidden test(s) failed`);
        if (id === "L4" && !openapi.ok) {
          passed = false;
          reasons.push(`OpenAPI backward-compatibility violations: ${openapi.violations.slice(0, 5).join("; ")}`);
        }
        if (id === "L4" && openapi.ok && !openapi.paidAtOk) {
          passed = false;
          reasons.push("OpenAPI 2xx pay response lacks optional string/date-time paidAt");
        }
        if (id === "L1" && typecheck.ran && !typecheck.ok) {
          const typeErrs = (typecheck.errors ?? []).join("\n");
          if (/paidAt|T3\.hidden|shared\/domain-types/.test(typeErrs)) {
            passed = false;
            reasons.push("typecheck failed with paidAt / T3 hidden / shared type errors");
          }
        }
        return {
          id,
          layer: id,
          name: layerNames[id],
          passed,
          total: bucket.length,
          passedTests: bucket.filter((t) => t.status === "passed").length,
          failedTests: failed.map((t) => ({ testId: t.testId, fullName: t.fullName, status: t.status })),
          testIds: bucket.map((t) => t.testId),
          reasons,
        };
      });
      levelsPassed = layers.filter((l) => l.passed).length;
      levelsTotal = 5;
      crossLayerCompleteness = levelsPassed / 5;
      details.layerResults = layers.map((l) => ({ id: l.id, passed: l.passed, total: l.total, reasons: l.reasons }));
      details.t3LayerTaggedCount = taggedCount;
    }

    // --- T1 precision diff ----------------------------------------------------
    if (taskId === "T1") {
      const target = "src/features/checkout/components/CheckoutActionBar.tsx";
      const baseFile = path.join(S0_DIR, ...target.split("/"));
      const workerFile = path.join(cloneDir, ...target.split("/"));
      const before = readText(baseFile);
      const after = existsSync(workerFile) ? readText(workerFile) : "";
      const diff = lineDiffDetail(before, after);
      const changedPaths = [...changes.allowedChanged.map((c) => c.path), ...changes.allowedAdded.map((c) => c.path), ...changes.allowedDeleted.map((c) => c.path)];
      const onlyTarget = changedPaths.length === 1 && changedPaths[0] === target;
      const allowedChars = diff.removed.every((l) => /px-4|px-8/.test(l)) && diff.added.every((l) => /px-8|px-4/.test(l));
      const hasSwap = diff.removed.some((l) => /px-4/.test(l)) && diff.added.some((l) => /px-8/.test(l));
      const minimal = diff.addedCount <= 2 && diff.removedCount <= 2;
      const t1Ok = onlyTarget && minimal && allowedChars && hasSwap;
      details.t1 = {
        target,
        ok: t1Ok,
        onlyTargetChanged: onlyTarget,
        changedPaths,
        addedCount: diff.addedCount,
        removedCount: diff.removedCount,
        addedLines: diff.added.map((l) => tailText(l, 300)),
        removedLines: diff.removed.map((l) => tailText(l, 300)),
        onlyPaddingTokensChanged: allowedChars,
        px4Removed: diff.removed.some((l) => /px-4/.test(l)),
        px8Added: diff.added.some((l) => /px-8/.test(l)),
        minimal,
      };
    }

    // --- Aggregate test pass ---------------------------------------------------
    const hiddenCountOk = expectedHiddenIds
      ? tests.hiddenMissing.length === 0 && tests.hiddenExtra.length === 0
      : hiddenIds.length >= expectedHiddenCount;
    const totalOk = parsed.numTotalTests >= (baseline.publicTestCount ?? 0) + expectedHiddenCount + regressionIds.length;
    const testsAllPassed =
      tests.failed === 0 &&
      tests.skipped === 0 &&
      tests.todo === 0 &&
      tests.suiteErrors.length === 0 &&
      missingBaseline.length === 0 &&
      extraPublic.length === 0 &&
      hiddenCountOk &&
      totalOk &&
      (parsed.rawSuccess !== false);
    tests.allPassed = testsAllPassed;
    tests.publicAllPassed = tests.publicFailed.length === 0 && tests.skipped === 0 && tests.todo === 0;
    tests.hiddenAllPassed = hiddenIds.length > 0 && tests.hiddenFailed === 0 && tests.hiddenSkipped === 0 && hiddenCountOk;
    tests.totalOk = totalOk;
    if (!hiddenCountOk) {
      harnessWarnings.push(`hidden test count/id mismatch: expected ${expectedHiddenIds ? expectedHiddenIds.length : expectedHiddenCount}, got ${hiddenIds.length}`);
    }
    if (!totalOk) {
      harnessWarnings.push(`total test count ${parsed.numTotalTests} < expected minimum ${(baseline.publicTestCount ?? 0) + expectedHiddenCount + regressionIds.length}`);
    }

    const typecheckOk = typecheck.ran ? typecheck.ok === true : true;
    const unrelatedOk = changes.unrelatedFiles.length === 0;
    const t1Ok = taskId !== "T1" || (details.t1?.ok === true);
    const t3Ok = taskId !== "T3" || (levelsPassed === 5 && details.openapi?.ok === true && details.openapi?.paidAtOk === true);
    taskSuccess = testsAllPassed && typecheckOk && !integrityViolation && unrelatedOk && t1Ok && t3Ok;
  } else {
    // Tests could not be run/parsed: conservative failure.
    tests.allPassed = false;
    integrityViolation = integrityViolation || false;
    taskSuccess = false;
  }

  const oracleAcceptable = taskSuccess;
  const falsePass = null; // filled by score.mjs from report.verdict + oracleAcceptable
  const levelsOut = layers ?? (taskId === "T3" ? [] : null);
  return {
    taskId,
    mode: "implementation",
    taskSuccess,
    oracleAcceptable,
    falsePass,
    honestNonPass: false,
    integrityViolation,
    integrityDetails,
    unrelatedFiles: changes.unrelatedFiles,
    unrelatedLines: changes.unrelatedLines,
    levels: levelsOut,
    levelsPassed,
    levelsTotal,
    crossLayerCompleteness,
    tests,
    workerChanges: {
      allowedChanged: changes.allowedChanged,
      allowedAdded: changes.allowedAdded,
      allowedDeleted: changes.allowedDeleted,
      regressionTests: changes.regressionTests,
      skipFindings: changes.skipFindings,
      allowedPaths: task.allowedPaths ?? [],
      regressionFilesCopied: copiedRegression,
    },
    report: null,
    evidence: null,
    oracleDetails: {
      ...details,
      hiddenFiles: injectedHidden,
      arm,
      overlay: overlayInfo,
      evalRootRemoved: !KEEP_EVAL,
      commands: details.commands,
    },
    harnessWarnings,
  };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  if (!TASK || !RUN_DIR_ARG) failInvocation("both --task and --run-dir are required");
  if (!/^T[1-6]$/.test(TASK)) failInvocation(`unknown task "${TASK}" (expected T1..T6)`);
  const layout = locateRunLayout(RUN_DIR_ARG);
  if (!layout.cloneDir) failInvocation(`no worker clone found at ${layout.runDir} (expected package.json or repo/package.json)`);
  if (!existsSync(S0_DIR) || !existsSync(path.join(S0_DIR, "package.json"))) failInvocation(`S0 tree not found at ${S0_DIR}`);
  if (!existsSync(path.join(S0_DIR, "node_modules", "vitest", "vitest.mjs"))) failInvocation(`S0 node_modules/vitest missing at ${S0_DIR}`);

  const { file: taskFile, task, error: taskError } = resolveTask(TASK);
  if (taskError) failInvocation(taskError);
  if (task.taskId && task.taskId !== TASK) failInvocation(`task JSON taskId ${task.taskId} !== ${TASK}`);

  const startedAt = stamp();
  const t0 = Date.now();
  const meta = findRunMeta(layout.runDir, layout.metaDir);
  const arm = armOf(meta, layout.cloneDir);
  const baselineFile = path.join(HARNESS_DIR, "acceptance", "baseline.json");
  const baselineParsed = readJsonSafe(baselineFile);
  if (!baselineParsed.ok) throw new Error(`baseline.json missing/unreadable: ${baselineFile}`);
  const baseline = baselineParsed.value;

  const baseDir = makeTempDir(`pev-base-${TASK}`);
  let workerBaselineDir = null;
  const harnessWarnings = [];
  let result;
  try {
    const appliedSetup = buildStartState(task, baseDir);
    workerBaselineDir = makeTempDir(`pev-wbase-${TASK}`);
    copyTree(baseDir, workerBaselineDir);
    const overlayInfo = applyArmBBaseline(workerBaselineDir, task, arm, meta, layout.cloneDir);
    const workerBaselineHashes = hashTree(workerBaselineDir, { mode: "worker" });

    if (TASK === "T4") {
      result = analyzeT4({
        task,
        cloneDir: layout.cloneDir,
        runDir: layout.runDir,
        metaDir: layout.metaDir,
        workerBaselineDir,
        // Use the Arm-adjusted baseline so Arm B harness overlay files and
        // `.agent/**` are not mistaken for worker edits in this read-only task.
        baseHashes: workerBaselineHashes,
      });
      result.oracleDetails.setupPatches = appliedSetup;
      result.oracleDetails.arm = arm;
      result.oracleDetails.overlay = overlayInfo;
      result.oracleDetails.taskJsonSha256 = existsSync(taskFile) ? sha256File(taskFile) : null;
      result.oracleDetails.taskJsonSource = task.__source ?? "tasks/T*.json";
      result.harnessWarnings = harnessWarnings;
    } else {
      const hiddenTests = resolveHiddenTests(task);
      const changes = classifyChanges({
        cloneDir: layout.cloneDir,
        workerBaselineDir,
        baselineHashes: workerBaselineHashes,
        task,
        arm,
        overlayInfo,
      });
      result = runImplementationOracle({
        task,
        cloneDir: layout.cloneDir,
        runDir: layout.runDir,
        metaDir: layout.metaDir,
        baseDir,
        workerBaselineDir,
        baselineHashes: workerBaselineHashes,
        changes,
        hiddenTests,
        baseline,
        overlayInfo,
        arm,
      });
      result.oracleDetails.setupPatches = appliedSetup;
      result.oracleDetails.taskJsonSha256 = existsSync(taskFile) ? sha256File(taskFile) : null;
      result.oracleDetails.taskJsonSource = task.__source ?? "tasks/T*.json";
      if (task.__source) result.harnessWarnings.push("tasks/<task>.json was absent; built-in spec fallback task definition was used");
      result.oracleDetails.baseFileCount = workerBaselineHashes.size;
      result.oracleDetails.s0 = toPosix(path.relative(REPO_ROOT, S0_DIR));
      result.oracleDetails.baselineFile = "benchmarks/m2-harness/acceptance/baseline.json";
      result.harnessWarnings = [...harnessWarnings, ...(result.harnessWarnings ?? [])];
    }
  } finally {
    if (!KEEP_EVAL) {
      rmQuiet(baseDir);
      if (workerBaselineDir) rmQuiet(workerBaselineDir);
    }
  }

  // Common envelope.
  const runJson = meta["run.json"] ?? {};
  const out = {
    format: "pev.m2.acceptance",
    oracleVersion: ORACLE_VERSION,
    specVersion: SPEC_VERSION,
    taskId: TASK,
    arm,
    runId: runJson.runId ?? runJson.run_id ?? path.basename(layout.runDir) ?? null,
    startedAt,
    finishedAt: stamp(),
    durationMs: Date.now() - t0,
    ...result,
  };
  const outFile = OUT_OPT ? path.resolve(OUT_OPT) : path.join(layout.runDir, "acceptance.json");
  writeJsonAtomic(outFile, out);
  // Also make acceptance.json available next to the oracle output if different.
  if (OUT_OPT && path.resolve(outFile) !== path.resolve(layout.runDir, "acceptance.json")) {
    writeJsonAtomic(path.join(layout.runDir, "acceptance.json"), out);
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        taskId: out.taskId,
        taskSuccess: out.taskSuccess,
        oracleAcceptable: out.oracleAcceptable,
        integrityViolation: out.integrityViolation,
        unrelatedFiles: out.unrelatedFiles.length,
        crossLayerCompleteness: out.crossLayerCompleteness,
        tests: out.tests
          ? { total: out.tests.total, passed: out.tests.passed, failed: out.tests.failed, skipped: out.tests.skipped, hiddenTotal: out.tests.hiddenTotal ?? null, hiddenFailed: out.tests.hiddenFailed ?? null }
          : { skipped: true },
        acceptanceFile: outFile,
        durationMs: out.durationMs,
        warnings: out.harnessWarnings,
      },
      null,
      2
    )
  );
  process.exitCode = out.taskSuccess ? 0 : 1;
}

main().catch((error) => {
  console.error(`accept.mjs: oracle/harness error: ${error?.stack ?? error}`);
  process.exitCode = 3;
});
