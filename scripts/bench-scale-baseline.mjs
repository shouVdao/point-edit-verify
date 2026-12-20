#!/usr/bin/env node
/**
 * PEV v0.3 M1.2-7 — 100 / 1000 / 10000-file scale micro-benchmark.
 *
 * Measures the REAL built `@pev/daemon` public API path:
 *   new PevDaemon(options) -> daemon.beginExternalVerification({ watchedFiles })
 *     -> WorkspaceBaselineStore.captureSnapshot() -> VerificationSessionStore.create()
 *     -> daemon.stop()
 * No HTTP server is started and no MCP/Vite/browser layer is involved. Every timed
 * sample uses a fresh PevDaemon (fresh WorkspaceBaselineStore) against a synthetic
 * temp workspace; one extra "warmup" capture per file-count warms the OS file cache
 * and V8 JIT and is NOT included in any statistic.
 *
 * Zero npm dependencies: only Node built-ins and the built daemon entry in
 * `packages/daemon/dist/index.js` (run `pnpm build` first if dist is missing/stale).
 * `pnpm bench:scale` runs it with `--expose-gc` so GC-retained heap deltas are real.
 *
 * Outputs (default: <os.tmpdir()>/pev-scale-bench-out/):
 *   - scale-baseline.json : complete machine-readable raw data (incl. per-tick series)
 *   - scale-baseline.md   : compact Markdown summary (also printed to stdout)
 * The temporary workspace (pev-scale-bench-* under os.tmpdir()) is ALWAYS removed on
 * success, on error and on SIGINT/SIGTERM (see --keep-temp to opt out for debugging).
 *
 * Usage:
 *   pnpm bench:scale
 *   pnpm bench:scale -- --smoke
 *   node --expose-gc scripts/bench-scale-baseline.mjs --sizes=100,1000 --sessions=1,10 --repeats=3
 *   node --expose-gc scripts/bench-scale-baseline.mjs --help
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import v8 from "node:v8";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");
const DAEMON_DIST_ENTRY = path.join(REPO_ROOT, "packages", "daemon", "dist", "index.js");
const MEASURED_DIST_FILES = [
  "index.js",
  "daemon.js",
  "daemon-options.js",
  "daemon-runtime.js",
  "external-verification-coordinator.js",
  "workspace-baseline-store.js",
  "verification-session-store.js",
  "audit-coordinator.js",
];
const TMP_PREFIX = "pev-scale-bench-";
const DEFAULT_FILE_BYTES = 8192;
const DEFAULT_SIZES = [100, 1000, 10000];
const DEFAULT_SESSIONS = [1, 10, 64];
const DEFAULT_REPEATS = 5;
const DEFAULT_HEAVY_REPEATS = 3;
const DEFAULT_HEAVY_THRESHOLD = 64000; // size * sessions >= threshold -> heavy repeats
const LAG_INTERVAL_MS = 10;
const BUDGET_SKIP_BYTES = 128 * 1024; // 128 KiB small global budget
const BUDGET_SKIP_NORMAL_FILES = 50;
const BUDGET_SKIP_NORMAL_FILE_BYTES = 4096;
const DEDUP_FILE_COUNT = 500;
const MAX_REPORTED_UNCOVERED = 200; // packages/daemon/src/workspace-baseline-store.ts
const TWO_MIB = 2 * 1024 * 1024;
// Mirror of the accounted-metadata constants in packages/daemon/src/workspace-baseline-store.ts (F6/F5).
const TRACKED_PATH_ESTIMATE_BYTES = 56;
const PATH_INDEX_ESTIMATE_BYTES = 160;
const UNCACHED_META_ESTIMATE_BYTES = 160;
const BLOB_OVERHEAD_ESTIMATE_BYTES = 128;
const DEFAULT_BASELINE_METADATA_BUDGET_BYTES = 64 * 1024 * 1024;

/** Set in main() after importing the built @pev/daemon entry (used by sample runners). */
let PevDaemonCtor = null;

const HELP = `PEV v0.3 M1.2-7 scale micro-benchmark

Usage: node --expose-gc scripts/bench-scale-baseline.mjs [options]
       pnpm bench:scale [-- options]

Options:
  --smoke                  Quick run: sizes=[100], sessions=[1,10,64], repeats=2,
                           heavy-repeats=2, watch-set-change probe skipped.
  --sizes=<csv>            File counts (default 100,1000,10000).
  --sessions=<csv>         Session counts per sample (default 1,10,64).
  --repeats=<n>            Samples per cell (default 5; smoke 2).
  --heavy-repeats=<n>      Samples for cells with size*sessions >= 64000 (default 3).
  --file-bytes=<n>         Bytes per unique fixture file (default 8192).
  --out-dir=<dir>          Output directory (default <os.tmpdir()>/pev-scale-bench-out).
  --name=<base>            Output basename (default scale-baseline, smoke: scale-baseline-smoke).
  --json-out=<file>        Exact JSON output path (overrides --out-dir/--name).
  --md-out=<file>          Exact Markdown output path (overrides --out-dir/--name).
  --no-warmup              Skip the discarded warmup capture per file count.
  --skip-budget            Skip the small-budget / uncovered-reason scenario.
  --skip-dedup             Skip the identical-content dedup probe.
  --skip-watch-probe       Skip the cross-session watch-set-change probe (needs 10000).
  --stage-breakdown        Enable per-stage timing breakdown inside WorkspaceBaselineStore.
  --simulate-failure=<s>   Test hook: "after-fixtures" | "after-first-sample".
  --keep-temp              Keep the generated temp workspace (debugging only).
  --help                   Show this help.

Exit code: 0 if the benchmark completed and all HARD checks passed (budget never
exceeded, session counts, post-stop store cleared, lag monitor self-test, temp
cleanup); 1 if a hard check failed or the run threw; 2 on bad CLI usage.`;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseList(raw, name) {
  const parts = String(raw).split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error(`--${name} expects a non-empty comma list`);
  return parts.map((part) => {
    const n = Number(part);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name}: "${part}" is not a positive integer`);
    return n;
  });
}

function parseArgs(argv) {
  const opts = {
    smoke: false,
    sizes: null,
    sessions: null,
    repeats: null,
    heavyRepeats: null,
    fileBytes: null,
    outDir: null,
    name: null,
    jsonOut: null,
    mdOut: null,
    warmup: true,
    skipBudget: false,
    skipDedup: false,
    skipWatchProbe: false,
    stageBreakdown: false,
    simulateFailure: null,
    keepTemp: false,
    help: false,
  };
  const valueFlags = new Set([
    "sizes", "sessions", "repeats", "heavy-repeats", "file-bytes", "out-dir", "name",
    "json-out", "md-out", "simulate-failure",
  ]);
  const boolFlags = new Map([
    ["--smoke", ["smoke", true]],
    ["--no-warmup", ["warmup", false]],
    ["--skip-budget", ["skipBudget", true]],
    ["--skip-dedup", ["skipDedup", true]],
    ["--skip-watch-probe", ["skipWatchProbe", true]],
    ["--stage-breakdown", ["stageBreakdown", true]],
    ["--keep-temp", ["keepTemp", true]],
    ["--help", ["help", true]],
    ["-h", ["help", true]],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (boolFlags.has(raw)) {
      const [key, value] = boolFlags.get(raw);
      opts[key] = value;
      continue;
    }
    if (!raw.startsWith("--")) throw new Error(`Unexpected argument: ${raw}`);
    const eq = raw.indexOf("=");
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const key = flag.replace(/^--/, "");
    if (!valueFlags.has(key)) throw new Error(`Unknown option: ${flag}`);
    let value;
    if (eq >= 0) {
      value = raw.slice(eq + 1);
    } else {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${flag}`);
      value = argv[i];
    }
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (key === "sizes" || key === "sessions") {
      opts[camel] = parseList(value, key);
    } else if (key === "repeats" || key === "heavy-repeats" || key === "file-bytes") {
      const n = Number(value);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`--${key} expects a positive integer`);
      opts[camel] = n;
    } else if (key === "simulate-failure") {
      if (!["after-fixtures", "after-first-sample"].includes(value)) {
        throw new Error(`--simulate-failure expects "after-fixtures" or "after-first-sample"`);
      }
      opts[camel] = value;
    } else {
      opts[camel] = value;
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value, digits = 3) => {
  if (value === null || value === undefined || Number.isNaN(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
const mib = (bytes) => (bytes === null || bytes === undefined ? "n/a" : (bytes / 1048576).toFixed(2));

function quantile(sortedAsc, q) {
  if (sortedAsc.length === 0) return null;
  const pos = (sortedAsc.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sortedAsc[lo] : sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (pos - lo);
}

/** Descriptive stats; quantiles use linear interpolation (R type 7 / Hyndman-Fan 8). */
function summarize(values, digits = 3) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    n: sorted.length,
    min: round(sorted[0], digits),
    p50: round(quantile(sorted, 0.5), digits),
    p95: round(quantile(sorted, 0.95), digits),
    p99: round(quantile(sorted, 0.99), digits),
    max: round(sorted[sorted.length - 1], digits),
    mean: round(sum / sorted.length, digits),
  };
}

function summarizeLag(lagValues, intervalMs) {
  const base = summarize(lagValues, 3) ?? { n: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  return {
    intervalMs,
    sampleCount: base.n,
    p50Ms: base.p50,
    p95Ms: base.p95,
    p99Ms: base.p99,
    maxMs: base.max,
    meanMs: base.mean,
    over10Ms: lagValues.filter((v) => v > 10).length,
    over25Ms: lagValues.filter((v) => v > 25).length,
    over50Ms: lagValues.filter((v) => v > 50).length,
    over100Ms: lagValues.filter((v) => v > 100).length,
  };
}

function summarizeCoverage(cov, { sampleSize = 12, fullUncovered = false } = {}) {
  if (!cov) return null;
  const reasonCountsListed = {};
  for (const entry of cov.uncoveredFiles) {
    reasonCountsListed[entry.reason] = (reasonCountsListed[entry.reason] ?? 0) + 1;
  }
  return {
    capturedFileCount: cov.capturedFileCount,
    capturedBytes: cov.capturedBytes,
    reusedFromCacheCount: cov.reusedFromCacheCount,
    readFromDiskCount: cov.readFromDiskCount,
    diskReadAttempts: cov.diskReadAttempts ?? null,
    globalMemoryBudgetBytes: cov.globalMemoryBudgetBytes,
    globalMetadataBudgetBytes: cov.globalMetadataBudgetBytes ?? null,
    globalRetainedBytes: cov.globalRetainedBytes,
    metadataEstimatedBytes: cov.metadataEstimatedBytes ?? null,
    accountedMemoryBytes: cov.accountedMemoryBytes ?? null,
    complete: cov.complete,
    totalUncoveredCount: cov.totalUncoveredCount,
    listedUncoveredCount: cov.uncoveredFiles.length,
    uncoveredReasonCountsListed: reasonCountsListed,
    uncoveredFilesSample: cov.uncoveredFiles.slice(0, sampleSize),
    ...(fullUncovered ? { uncoveredFiles: cov.uncoveredFiles } : {}),
    ignoredDirectories: cov.ignoredDirectories,
  };
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function checkAbort(state) {
  if (state.abortSignal) {
    const error = new Error(`Benchmark aborted by ${state.abortSignal}`);
    error.code = "ABORTED";
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Environment / provenance
// ---------------------------------------------------------------------------
function readGitInfo() {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
    return { head, dirty: status.length > 0, statusLineCount: status ? status.split(/\r?\n/).length : 0 };
  } catch (error) {
    return { head: null, dirty: null, statusLineCount: null, error: String(error?.message ?? error) };
  }
}

function hashMeasuredArtifacts() {
  const out = {};
  for (const name of MEASURED_DIST_FILES) {
    const file = path.join(REPO_ROOT, "packages", "daemon", "dist", name);
    try {
      out[name] = sha256Hex(readFileSync(file));
    } catch (error) {
      out[name] = `MISSING:${error?.code ?? "error"}`;
    }
  }
  return out;
}

function gatherEnvironment(resolvedOpts, daemonModule) {
  const cpus = os.cpus();
  const gcAvailable = typeof globalThis.gc === "function";
  const pkgJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "packages", "daemon", "package.json"), "utf8"));
  return {
    dateLocal: new Date().toLocaleDateString("sv-SE"),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    platform: process.platform,
    arch: process.arch,
    osType: os.type(),
    osRelease: os.release(),
    osVersion: os.version(),
    nodeVersion: process.version,
    v8Version: process.versions.v8,
    cpuModel: (cpus[0]?.model ?? "unknown").replace(/\s+/g, " ").trim(),
    logicalCpuCount: cpus.length,
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytes: os.freemem(),
    gcAvailable,
    heapSizeLimitBytes: v8.getHeapStatistics().heap_size_limit,
    execArgv: [...process.execArgv],
    nodeOptions: process.env.NODE_OPTIONS ?? null,
    uvThreadpoolSize: process.env.UV_THREADPOOL_SIZE ?? null,
    daemonPackageVersion: pkgJson.version,
    daemonModulePath: DAEMON_DIST_ENTRY,
    defaultBaselineMemoryBudgetBytes: daemonModule.DEFAULT_BASELINE_MEMORY_BUDGET_BYTES,
    defaultBaselineMetadataBudgetBytes: daemonModule.DEFAULT_BASELINE_METADATA_BUDGET_BYTES,
    defaultMaxExternalVerifySessions: daemonModule.DEFAULT_MAX_EXTERNAL_VERIFY_SESSIONS,
    measuredDistSha256: hashMeasuredArtifacts(),
    git: readGitInfo(),
    config: resolvedOpts,
  };
}

// ---------------------------------------------------------------------------
// Fixture generation (deterministic synthetic workspaces)
// ---------------------------------------------------------------------------
function matrixRelPath(index) {
  const dir = Math.floor(index / 100);
  return `src/mod-${String(dir).padStart(3, "0")}/file-${String(index).padStart(5, "0")}.ts`;
}

/** Unique ASCII content of exactly `byteLength` bytes (header embeds path + index). */
function makeUniqueContent(relPath, index, byteLength) {
  let content = [
    "// PEV v0.3 M1.2-7 synthetic scale fixture (NOT application code)",
    `// path: ${relPath}`,
    `// index: ${index}`,
    `// byteLength: ${byteLength} ASCII bytes`,
    "",
  ].join("\n");
  let k = 0;
  while (content.length + 80 <= byteLength) {
    content += `export const v${index}_${String(k).padStart(4, "0")} = ${(index * 31 + k * 17) % 9973};\n`;
    k += 1;
  }
  content += " ".repeat(byteLength - content.length);
  if (content.length !== byteLength || Buffer.byteLength(content, "utf8") !== byteLength) {
    throw new Error(`fixture content size invariant broken for ${relPath}`);
  }
  return content;
}

/** Identical ASCII content of exactly `byteLength` bytes, shared by every dedup file. */
function makeIdenticalContent(byteLength) {
  let content = "// PEV v0.3 M1.2-7 identical-content dedup fixture (NOT application code)\n";
  let k = 0;
  while (content.length + 80 <= byteLength) {
    content += `export const shared_${String(k).padStart(4, "0")} = ${(k * 17) % 9973};\n`;
    k += 1;
  }
  content += " ".repeat(byteLength - content.length);
  return content;
}

async function runPool(items, concurrency, worker) {
  let cursor = 0;
  const count = Math.max(1, Math.min(concurrency, items.length));
  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) break;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

function spreadWatch(size) {
  return [matrixRelPath(0), matrixRelPath(Math.floor(size / 2)), matrixRelPath(size - 1)];
}

async function buildMatrixFixture(root, { size, fileBytes }) {
  const started = performance.now();
  const directoryCount = Math.ceil(size / 100);
  await runPool(Array.from({ length: directoryCount }, (_, d) => d), 32, async (d) => {
    await mkdir(path.join(root, "src", `mod-${String(d).padStart(3, "0")}`), { recursive: true });
  });
  const fileDigests = new Array(size);
  await runPool(Array.from({ length: size }, (_, k) => k), 32, async (index) => {
    const relPath = matrixRelPath(index);
    const content = makeUniqueContent(relPath, index, fileBytes);
    fileDigests[index] = sha256Hex(`${relPath}\0${content}`);
    await writeFile(path.join(root, relPath), content, "utf8");
  });
  return {
    kind: "matrix",
    size,
    fileBytes,
    uniqueContent: true,
    totalLogicalBytes: size * fileBytes,
    directoryCount,
    contentDescription:
      "Synthetic ASCII TypeScript-like files of exactly fileBytes each; every file has a unique header (path/index) " +
      "and a deterministic filler body, so every file has a distinct SHA-256 and no content dedup occurs in the matrix.",
    digestMethod: "sha256 over newline-joined per-file sha256(relPath + NUL + content), in ascending numeric file order",
    fixtureDigestSha256: sha256Hex(fileDigests.join("\n")),
    generationMs: round(performance.now() - started, 1),
    root,
    watchedFiles: spreadWatch(size),
  };
}

async function buildBudgetSkipFixture(root) {
  const started = performance.now();
  await mkdir(path.join(root, "assets"), { recursive: true });
  await mkdir(path.join(root, "node_modules", "ignored-pkg"), { recursive: true });
  await mkdir(path.join(root, "src", "mod-000"), { recursive: true });
  const recorded = new Map();
  const normalTasks = Array.from({ length: BUDGET_SKIP_NORMAL_FILES }, (_, k) => k);
  await runPool(normalTasks, 16, async (index) => {
    const relPath = matrixRelPath(index);
    const content = makeUniqueContent(relPath, index, BUDGET_SKIP_NORMAL_FILE_BYTES);
    recorded.set(relPath, sha256Hex(`${relPath}\0${content}`));
    await writeFile(path.join(root, relPath), content, "utf8");
  });
  const oversizedA = Buffer.alloc(TWO_MIB + 1, 0x41); // 2 MiB + 1 byte -> file_too_large
  const oversizedB = Buffer.alloc(3 * 1024 * 1024, 0x42); // 3 MiB -> file_too_large
  const binary = Buffer.alloc(1024, 0x43);
  binary[10] = 0; // embedded NUL -> binary_file
  await writeFile(path.join(root, "assets", "oversized-2mib-plus1.txt"), oversizedA);
  await writeFile(path.join(root, "assets", "oversized-3mib.txt"), oversizedB);
  await writeFile(path.join(root, "assets", "binary-blob.bin"), binary);
  const ignoredContent = "export const ignoredFixture = true;\n";
  await writeFile(path.join(root, "node_modules", "ignored-pkg", "index.js"), ignoredContent, "utf8");
  for (const [rel, buf] of [
    ["assets/oversized-2mib-plus1.txt", oversizedA],
    ["assets/oversized-3mib.txt", oversizedB],
    ["assets/binary-blob.bin", binary],
    ["node_modules/ignored-pkg/index.js", Buffer.from(ignoredContent, "utf8")],
  ]) {
    recorded.set(rel, sha256Hex(`${rel}\0${buf.toString("base64")}`));
  }
  let symlinkProbe = { created: false, error: null };
  const symlinkRel = "assets/symlink-probe.txt";
  try {
    await symlink("../src/mod-000/file-00000.ts", path.join(root, symlinkRel), "file");
    symlinkProbe = { created: true, error: null };
    recorded.set(symlinkRel, "SYMLINK");
  } catch (error) {
    symlinkProbe = { created: false, error: String(error?.code ?? error?.message ?? error) };
  }
  const sortedRels = [...recorded.keys()].sort();
  return {
    kind: "budgetSkip",
    root,
    normalFileCount: BUDGET_SKIP_NORMAL_FILES,
    normalFileBytes: BUDGET_SKIP_NORMAL_FILE_BYTES,
    normalTotalBytes: BUDGET_SKIP_NORMAL_FILES * BUDGET_SKIP_NORMAL_FILE_BYTES,
    budgetBytes: BUDGET_SKIP_BYTES,
    maxFileBytes: TWO_MIB,
    oversizedFiles: [
      { path: "assets/oversized-2mib-plus1.txt", sizeBytes: TWO_MIB + 1 },
      { path: "assets/oversized-3mib.txt", sizeBytes: 3 * 1024 * 1024 },
    ],
    binaryFile: { path: "assets/binary-blob.bin", sizeBytes: 1024 },
    ignoredDirectory: { path: "node_modules/ignored-pkg/index.js", directoryName: "node_modules" },
    symlinkProbe: { ...symlinkProbe, path: symlinkRel },
    fixtureDigestSha256: sha256Hex(sortedRels.map((rel) => `${rel}:${recorded.get(rel)}`).join("\n")),
    generationMs: round(performance.now() - started, 1),
    watchedFiles: [matrixRelPath(0), matrixRelPath(BUDGET_SKIP_NORMAL_FILES - 1)],
    contentDescription:
      "50 unique 4 KiB normal files + two oversized text files (>2 MiB per-file limit) + one 1 KiB binary file " +
      "(NUL byte) + optional file symlink + one node_modules file. Global budget deliberately set to 128 KiB.",
  };
}

async function buildDedupFixture(root) {
  const started = performance.now();
  const directoryCount = Math.ceil(DEDUP_FILE_COUNT / 100);
  await runPool(Array.from({ length: directoryCount }, (_, d) => d), 16, async (d) => {
    await mkdir(path.join(root, "src", `mod-${String(d).padStart(3, "0")}`), { recursive: true });
  });
  const shared = makeIdenticalContent(DEFAULT_FILE_BYTES);
  const fileDigests = new Array(DEDUP_FILE_COUNT);
  await runPool(Array.from({ length: DEDUP_FILE_COUNT }, (_, k) => k), 16, async (index) => {
    const relPath = matrixRelPath(index);
    fileDigests[index] = sha256Hex(`${relPath}\0${shared}`);
    await writeFile(path.join(root, relPath), shared, "utf8");
  });
  return {
    kind: "dedup",
    root,
    fileCount: DEDUP_FILE_COUNT,
    fileBytes: DEFAULT_FILE_BYTES,
    uniqueContent: false,
    totalLogicalBytes: DEDUP_FILE_COUNT * DEFAULT_FILE_BYTES,
    uniqueContentBytes: DEFAULT_FILE_BYTES,
    contentDescription:
      "500 files of exactly 8 KiB whose bytes are IDENTICAL across every file; exercises content-addressed blob sharing " +
      "(logical capturedBytes vs physically retained bytes).",
    fixtureDigestSha256: sha256Hex(fileDigests.join("\n")),
    generationMs: round(performance.now() - started, 1),
    watchedFiles: [matrixRelPath(0), matrixRelPath(1)],
  };
}

// ---------------------------------------------------------------------------
// Sampling primitives
// ---------------------------------------------------------------------------
async function collectGarbage(rounds = 2) {
  if (typeof globalThis.gc !== "function") return false;
  for (let i = 0; i < rounds; i += 1) {
    globalThis.gc();
    await new Promise((resolve) => setImmediate(resolve));
    await sleep(12);
  }
  return true;
}

/**
 * Event-loop lag monitor: a 10 ms setInterval whose lateness relative to the previous
 * tick is recorded as lagMs = max(0, actualTick - previousTick - intervalMs).
 * The same tick also samples process.memoryUsage() for sampled heap/RSS peaks.
 */
function createLagMonitor(intervalMs) {
  const lagValues = [];
  const heapUsedValues = [];
  let heapPeak = 0;
  let rssPeak = 0;
  let externalPeak = 0;
  let lastTick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lastTick - intervalMs);
    lastTick = now;
    lagValues.push(round(lag, 3));
    const mem = process.memoryUsage();
    heapUsedValues.push(mem.heapUsed);
    if (mem.heapUsed > heapPeak) heapPeak = mem.heapUsed;
    if (mem.rss > rssPeak) rssPeak = mem.rss;
    if (mem.external > externalPeak) externalPeak = mem.external;
  }, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      return { lagValues, heapUsedValues, heapPeak, rssPeak, externalPeak };
    },
  };
}

/**
 * Lag-monitor self-test: an idle window documents the host timer-resolution floor,
 * then a deliberate 60 ms busy-wait MUST be detected as a large lag value.
 */
async function runLagMonitorSelfTest(state) {
  checkAbort(state);
  await sleep(150);
  const idleMonitor = createLagMonitor(LAG_INTERVAL_MS);
  await sleep(400);
  const idle = idleMonitor.stop();
  checkAbort(state);
  const busyMonitor = createLagMonitor(LAG_INTERVAL_MS);
  await sleep(20);
  const busyStart = performance.now();
  while (performance.now() - busyStart < 60) {
    // deliberate synchronous CPU block
  }
  await sleep(50);
  const busy = busyMonitor.stop();
  const busyLag = summarizeLag(busy.lagValues, LAG_INTERVAL_MS);
  const idleLag = summarizeLag(idle.lagValues, LAG_INTERVAL_MS);
  return {
    description:
      "Idle 10 ms setInterval lateness documents the OS timer-resolution floor; a deliberate 60 ms synchronous busy-wait " +
      "must show a large max lag for the monitor to be considered sensitive.",
    intervalMs: LAG_INTERVAL_MS,
    idle: idleLag,
    busyWaitMs: 60,
    busy: busyLag,
    detected: busyLag.maxMs >= 40,
  };
}

/**
 * Runs one timed sample: fresh PevDaemon, `sessions` sequential real external-session
 * creations, heap/lag monitoring, post-GC measurement, daemon.stop(), cleanup measurement.
 */
async function runSessionSample({ state, fixture, sessions, watchLists, daemonOptions = {}, repeat, gcAvailable, fullUncovered = false, stageBreakdown = false }) {
  checkAbort(state);
  if (gcAvailable) await collectGarbage();
  const before = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  const initStart = performance.now();
  const daemon = new PevDaemonCtor({ projectRoot: fixture.root, ...daemonOptions });
  const daemonInitMs = performance.now() - initStart;
  if (stageBreakdown && typeof daemon.baselineStore?.setCollectStageTiming === "function") {
    daemon.baselineStore.setCollectStageTiming(true);
  }
  const monitor = createLagMonitor(LAG_INTERVAL_MS);
  let boundaryHeapPeak = before.heapUsed;
  let boundaryRssPeak = before.rss;
  let externalPeak = before.external;
  let maxRetainedObserved = 0;
  const budgetViolations = [];
  const sessionRecords = [];
  let firstCoverage = null;
  let lastCoverage = null;
  let batchMs = 0;
  let monitorResult = null;
  let cpuDelta = { user: 0, system: 0 };
  let storeStats = null;
  let sessionStats = null;
  let after = null;
  let afterStop = null;
  let postStopStoreStats = null;
  try {
    const tStart = performance.now();
    for (let i = 0; i < sessions; i += 1) {
      checkAbort(state);
      const watch = watchLists[Math.min(i, watchLists.length - 1)];
      const t0 = performance.now();
      const session = await daemon.beginExternalVerification({ watchedFiles: watch });
      const ms = performance.now() - t0;
      const mem = process.memoryUsage();
      boundaryHeapPeak = Math.max(boundaryHeapPeak, mem.heapUsed);
      boundaryRssPeak = Math.max(boundaryRssPeak, mem.rss);
      externalPeak = Math.max(externalPeak, mem.external);
      const st = daemon.getBaselineStoreStats();
      const stageTiming =
        stageBreakdown && typeof daemon.baselineStore?.getLastCaptureTiming === "function"
          ? structuredClone(daemon.baselineStore.getLastCaptureTiming())
          : null;
      maxRetainedObserved = Math.max(maxRetainedObserved, st.retainedBytes);
      if (st.retainedBytes > st.maxTotalBytes) {
        budgetViolations.push({ at: `after-session-${i + 1}`, retainedBytes: st.retainedBytes, maxTotalBytes: st.maxTotalBytes });
      }
      const cov = session.baselineCoverage;
      if (cov.globalRetainedBytes > cov.globalMemoryBudgetBytes) {
        budgetViolations.push({
          at: `coverage-session-${i + 1}`,
          globalRetainedBytes: cov.globalRetainedBytes,
          globalMemoryBudgetBytes: cov.globalMemoryBudgetBytes,
        });
      }
      if (i === 0) firstCoverage = cov;
      lastCoverage = cov;
      sessionRecords.push({
        index: i + 1,
        ms: round(ms, 3),
        capturedFileCount: cov.capturedFileCount,
        capturedBytes: cov.capturedBytes,
        totalUncoveredCount: cov.totalUncoveredCount,
        listedUncoveredCount: cov.uncoveredFiles.length,
        complete: cov.complete,
        reusedFromCacheCount: cov.reusedFromCacheCount,
        readFromDiskCount: cov.readFromDiskCount,
        diskReadAttempts: cov.diskReadAttempts ?? null,
        metadataEstimatedBytes: cov.metadataEstimatedBytes ?? null,
        accountedMemoryBytes: cov.accountedMemoryBytes ?? null,
        sessionBaselineFileCount: session.sessionBaselineFileCount ?? null,
        globalRetainedBytes: cov.globalRetainedBytes,
        globalMemoryBudgetBytes: cov.globalMemoryBudgetBytes,
        globalMetadataBudgetBytes: cov.globalMetadataBudgetBytes ?? null,
        storeRetainedBytesAfter: st.retainedBytes,
        storeMetadataEstimatedBytesAfter: st.metadataEstimatedBytes,
        storeAccountedBytesAfter: st.accountedBytes,
        storeTotalDiskReadAttemptsAfter: st.totalDiskReadAttempts,
        storeBlobCountAfter: st.blobCount,
        storeActiveSnapshotCountAfter: st.activeSnapshotCount,
        storeEvictedSnapshotCountAfter: st.evictedSnapshotCount,
        ...(stageTiming ? { stageTiming } : {}),
      });
    }
    batchMs = performance.now() - tStart;
    monitorResult = monitor.stop();
    cpuDelta = process.cpuUsage(cpuBefore);
    storeStats = daemon.getBaselineStoreStats();
    sessionStats = daemon.getSessionStoreStats();
    if (storeStats.retainedBytes > storeStats.maxTotalBytes) {
      budgetViolations.push({
        at: "after-all-sessions",
        retainedBytes: storeStats.retainedBytes,
        maxTotalBytes: storeStats.maxTotalBytes,
      });
    }
    if (gcAvailable) await collectGarbage();
    after = process.memoryUsage();
    await daemon.stop();
    if (gcAvailable) await collectGarbage();
    afterStop = process.memoryUsage();
    postStopStoreStats = daemon.getBaselineStoreStats();
  } catch (error) {
    try {
      monitor.stop();
    } catch {
      /* already stopped */
    }
    try {
      await daemon.stop();
    } catch {
      /* best-effort cleanup of the in-memory daemon */
    }
    throw error;
  }

  const heapPeakSampledBytes = Math.max(monitorResult.heapPeak, boundaryHeapPeak);
  const rssPeakSampledBytes = Math.max(monitorResult.rssPeak, boundaryRssPeak, before.rss, after.rss);
  const externalPeakSampledBytes = Math.max(monitorResult.externalPeak, externalPeak);
  const heapRetainedDeltaBytes = gcAvailable ? after.heapUsed - before.heapUsed : null;
  const allCapturedCountsEqual = sessionRecords.every((r) => r.capturedFileCount === sessionRecords[0].capturedFileCount && r.capturedBytes === sessionRecords[0].capturedBytes);
  const allCompleteEqual = sessionRecords.every((r) => r.complete === sessionRecords[0].complete);
  const allUncoveredCountsEqual = sessionRecords.every((r) => r.totalUncoveredCount === sessionRecords[0].totalUncoveredCount);

  return {
    repeat,
    setup: { gcAvailable, measuredAfterGc: gcAvailable, lagIntervalMs: LAG_INTERVAL_MS },
    daemonInitMs: round(daemonInitMs, 3),
    batchMs: round(batchMs, 3),
    sessionMs: sessionRecords.map((r) => r.ms),
    cpu: { userMs: round(cpuDelta.user / 1000, 3), systemMs: round(cpuDelta.system / 1000, 3) },
    lag: summarizeLag(monitorResult.lagValues, LAG_INTERVAL_MS),
    memory: {
      gcAvailable,
      heapBeforeBytes: before.heapUsed,
      heapAfterSessionsBytes: after.heapUsed,
      heapRetainedDeltaBytes,
      heapPeakSampledBytes,
      heapTickPeakBytes: monitorResult.heapPeak,
      heapBoundaryPeakBytes: boundaryHeapPeak,
      rssBeforeBytes: before.rss,
      rssPeakSampledBytes,
      rssAfterSessionsBytes: after.rss,
      rssRetainedDeltaBytes: gcAvailable ? after.rss - before.rss : null,
      externalPeakSampledBytes,
      heapAfterStopBytes: afterStop.heapUsed,
      heapAfterStopDeltaBytes: gcAvailable ? afterStop.heapUsed - before.heapUsed : null,
      rssAfterStopBytes: afterStop.rss,
    },
    storeStats,
    sessionStats,
    postStop: {
      storeRetainedBytes: postStopStoreStats.retainedBytes,
      storeBlobCount: postStopStoreStats.blobCount,
      storeActiveSnapshotCount: postStopStoreStats.activeSnapshotCount,
      heapUsedBytes: afterStop.heapUsed,
      rssBytes: afterStop.rss,
    },
    budget: {
      maxTotalBytes: storeStats.maxTotalBytes,
      maxRetainedBytesObserved: maxRetainedObserved,
      checkedAfterEachSession: sessions,
      violated: budgetViolations,
    },
    coverage: {
      first: summarizeCoverage(firstCoverage, { fullUncovered }),
      last: summarizeCoverage(lastCoverage, { fullUncovered }),
      allCapturedCountsEqual,
      allUncoveredCountsEqual,
      allCompleteEqual,
    },
    sessions: sessionRecords,
    rawSeries: { lagMs: monitorResult.lagValues, heapUsedBytes: monitorResult.heapUsedValues },
  };
}

/**
 * Supplementary probe: same 10000-file repo, default 64 MiB budget, but the watch list
 * changes between sessions (first 3 files -> first 3 + a tail file that did not fit in
 * the previous snapshot -> same list again). Shows how watch-set changes interact with
 * the shared cache and LRU eviction.
 */
async function runWatchSetProbeReplica({ state, fixture, repeat, gcAvailable }) {
  checkAbort(state);
  if (gcAvailable) await collectGarbage();
  const before = process.memoryUsage();
  const daemon = new PevDaemonCtor({ projectRoot: fixture.root });
  const first3 = [matrixRelPath(0), matrixRelPath(1), matrixRelPath(2)];
  const withTail = [...first3, matrixRelPath(fixture.size - 1)];
  const watchLists = [first3, withTail, withTail];
  const labels = ["first3", "first3+tail", "first3+tail"];
  const steps = [];
  const budgetViolations = [];
  try {
    for (let i = 0; i < watchLists.length; i += 1) {
      checkAbort(state);
      const t0 = performance.now();
      const session = await daemon.beginExternalVerification({ watchedFiles: watchLists[i] });
      const ms = performance.now() - t0;
      const st = daemon.getBaselineStoreStats();
      if (st.retainedBytes > st.maxTotalBytes) {
        budgetViolations.push({ at: `step-${i + 1}`, retainedBytes: st.retainedBytes, maxTotalBytes: st.maxTotalBytes });
      }
      const cov = session.baselineCoverage;
      if (cov.globalRetainedBytes > cov.globalMemoryBudgetBytes) {
        budgetViolations.push({ at: `coverage-step-${i + 1}`, globalRetainedBytes: cov.globalRetainedBytes, globalMemoryBudgetBytes: cov.globalMemoryBudgetBytes });
      }
      steps.push({
        step: i + 1,
        watchLabel: labels[i],
        watchedFiles: watchLists[i],
        ms: round(ms, 3),
        coverage: summarizeCoverage(cov, { sampleSize: 6 }),
        store: {
          retainedBytes: st.retainedBytes,
          metadataEstimatedBytes: st.metadataEstimatedBytes,
          accountedBytes: st.accountedBytes,
          blobCount: st.blobCount,
          totalCacheHits: st.totalCacheHits,
          totalDiskReads: st.totalDiskReads,
          totalDiskReadAttempts: st.totalDiskReadAttempts,
          activeSnapshotCount: st.activeSnapshotCount,
          evictedSnapshotCount: st.evictedSnapshotCount,
          totalEvictedSnapshots: st.totalEvictedSnapshots,
          totalEvictedBlobs: st.totalEvictedBlobs,
        },
      });
    }
  } catch (error) {
    try {
      await daemon.stop();
    } catch {
      /* best-effort */
    }
    throw error;
  }
  const storeStats = daemon.getBaselineStoreStats();
  const sessionStats = daemon.getSessionStoreStats();
  await daemon.stop();
  if (gcAvailable) await collectGarbage();
  const afterStop = process.memoryUsage();
  return {
    repeat,
    description:
      "10000-file fixture at the default 64 MiB budget. Step 1 watches the first 3 files; step 2 adds the last file " +
      "(which was budget_exceeded in step 1); step 3 repeats step 2's watch list.",
    steps,
    storeStats,
    sessionStats,
    budget: { maxTotalBytes: storeStats.maxTotalBytes, violated: budgetViolations },
    memory: {
      gcAvailable,
      heapBeforeBytes: before.heapUsed,
      heapAfterStopBytes: afterStop.heapUsed,
      heapAfterStopDeltaBytes: gcAvailable ? afterStop.heapUsed - before.heapUsed : null,
      rssAfterStopBytes: afterStop.rss,
    },
  };
}

// ---------------------------------------------------------------------------
// Result analysis / expectation checks
// ---------------------------------------------------------------------------
function analyzeMatrixCell(cell, { budgetBytes, fileBytes, defaultBudgetBytes }) {
  const coveredExpected = Math.min(cell.size, Math.floor(budgetBytes / fileBytes));
  const uncoveredExpected = cell.size - coveredExpected;
  // Active external verification snapshots are pinned (F3/F4): later sessions never evict
  // them, even when content/metadata budget is saturated. They share content-addressed blobs.
  const evictedExpected = 0;
  // Uncovered budget_exceeded files are cached in `uncachedMeta` (shared across sessions,
  // 160 B/path, bounded by maxMetadataBytes) so warm sessions skip redundant disk reads
  // while still running live per-file lstat + realpath containment checks (F5).
  const uncachedMetaBytes = uncoveredExpected * UNCACHED_META_ESTIMATE_BYTES;
  const metadataExpected =
    cell.sessions * cell.size * TRACKED_PATH_ESTIMATE_BYTES +
    coveredExpected * (PATH_INDEX_ESTIMATE_BYTES + BLOB_OVERHEAD_ESTIMATE_BYTES) +
    uncachedMetaBytes;
  const expected = {
    capturedFileCountPerSession: coveredExpected,
    capturedBytesPerSession: coveredExpected * fileBytes,
    totalUncoveredCountPerSession: uncoveredExpected,
    listedUncoveredCountPerSession: Math.min(uncoveredExpected, MAX_REPORTED_UNCOVERED),
    completePerSession: uncoveredExpected === 0,
    storeRetainedBytes: coveredExpected * fileBytes,
    blobCount: coveredExpected,
    activeSnapshotCount: cell.sessions - evictedExpected,
    evictedSnapshotCount: evictedExpected,
    totalEvictedSnapshots: evictedExpected,
    totalCacheHits: (cell.sessions - 1) * coveredExpected,
    totalDiskReads: coveredExpected,
    totalDiskReadAttempts: cell.size,
    totalEvictedBlobs: 0,
    metadataEstimatedBytes: metadataExpected,
    accountedBytes: coveredExpected * fileBytes + metadataExpected,
    firstSession: { reusedFromCacheCount: 0, readFromDiskCount: coveredExpected },
    laterSessions: { reusedFromCacheCount: coveredExpected, readFromDiskCount: 0 },
  };
  const mismatches = [];
  const note = (repeat, field, expectedValue, observedValue) => {
    mismatches.push({ repeat, field, expected: expectedValue, observed: observedValue });
  };
  for (const sample of cell.raw) {
    const first = sample.coverage.first;
    const last = sample.coverage.last;
    const st = sample.storeStats;
    const checkCov = (label, cov) => {
      if (cov.capturedFileCount !== expected.capturedFileCountPerSession) note(sample.repeat, `${label}.capturedFileCountPerSession`, expected.capturedFileCountPerSession, cov.capturedFileCount);
      if (cov.capturedBytes !== expected.capturedBytesPerSession) note(sample.repeat, `${label}.capturedBytesPerSession`, expected.capturedBytesPerSession, cov.capturedBytes);
      if (cov.totalUncoveredCount !== expected.totalUncoveredCountPerSession) note(sample.repeat, `${label}.totalUncoveredCountPerSession`, expected.totalUncoveredCountPerSession, cov.totalUncoveredCount);
      if (cov.listedUncoveredCount !== expected.listedUncoveredCountPerSession) note(sample.repeat, `${label}.listedUncoveredCountPerSession`, expected.listedUncoveredCountPerSession, cov.listedUncoveredCount);
      if (cov.complete !== expected.completePerSession) note(sample.repeat, `${label}.completePerSession`, expected.completePerSession, cov.complete);
      if (cov.totalUncoveredCount > 0) {
        const reasons = Object.keys(cov.uncoveredReasonCountsListed);
        if (reasons.length !== 1 || reasons[0] !== "budget_exceeded") note(sample.repeat, `${label}.listedUncoveredReasons`, ["budget_exceeded"], reasons);
        if (cov.uncoveredReasonCountsListed.budget_exceeded !== cov.listedUncoveredCount) note(sample.repeat, `${label}.listedBudgetExceededCount`, cov.listedUncoveredCount, cov.uncoveredReasonCountsListed.budget_exceeded);
        for (const entry of cov.uncoveredFilesSample) {
          if (entry.reason !== "budget_exceeded" || entry.sizeBytes !== fileBytes) {
            note(sample.repeat, `${label}.uncoveredEntryShape`, { reason: "budget_exceeded", sizeBytes: fileBytes }, entry);
            break;
          }
        }
      }
    };
    checkCov("first", first);
    checkCov("last", last);
    for (const session of sample.sessions) {
      if (session.capturedFileCount + session.totalUncoveredCount !== cell.size) {
        note(sample.repeat, `session[${session.index}].captured+uncovered==size`, cell.size, session.capturedFileCount + session.totalUncoveredCount);
      }
      if (session.sessionBaselineFileCount !== session.capturedFileCount) {
        note(sample.repeat, `session[${session.index}].sessionBaselineFileCount`, session.capturedFileCount, session.sessionBaselineFileCount);
      }
      const isFirst = session.index === 1;
      const exp = isFirst ? expected.firstSession : expected.laterSessions;
      if (session.reusedFromCacheCount !== exp.reusedFromCacheCount) note(sample.repeat, `session[${session.index}].reusedFromCacheCount`, exp.reusedFromCacheCount, session.reusedFromCacheCount);
      if (session.readFromDiskCount !== exp.readFromDiskCount) note(sample.repeat, `session[${session.index}].readFromDiskCount`, exp.readFromDiskCount, session.readFromDiskCount);
      const expectedAttempts = isFirst ? cell.size : 0;
      if (session.diskReadAttempts !== expectedAttempts) note(sample.repeat, `session[${session.index}].diskReadAttempts`, expectedAttempts, session.diskReadAttempts);
      if (session.storeRetainedBytesAfter !== expected.storeRetainedBytes) note(sample.repeat, `session[${session.index}].storeRetainedBytesAfter`, expected.storeRetainedBytes, session.storeRetainedBytesAfter);
      const expectedMetaAfter = session.index * cell.size * TRACKED_PATH_ESTIMATE_BYTES + coveredExpected * (PATH_INDEX_ESTIMATE_BYTES + BLOB_OVERHEAD_ESTIMATE_BYTES) + uncachedMetaBytes;
      if (session.storeMetadataEstimatedBytesAfter !== expectedMetaAfter) note(sample.repeat, `session[${session.index}].storeMetadataEstimatedBytesAfter`, expectedMetaAfter, session.storeMetadataEstimatedBytesAfter);
      if (session.storeAccountedBytesAfter !== expected.storeRetainedBytes + expectedMetaAfter) note(sample.repeat, `session[${session.index}].storeAccountedBytesAfter`, expected.storeRetainedBytes + expectedMetaAfter, session.storeAccountedBytesAfter);
      const expectedAttemptsAfter = cell.size;
      if (session.storeTotalDiskReadAttemptsAfter !== expectedAttemptsAfter) note(sample.repeat, `session[${session.index}].storeTotalDiskReadAttemptsAfter`, expectedAttemptsAfter, session.storeTotalDiskReadAttemptsAfter);
    }
    const compareStore = [
      ["storeRetainedBytes", expected.storeRetainedBytes, st.retainedBytes],
      ["blobCount", expected.blobCount, st.blobCount],
      ["activeSnapshotCount", expected.activeSnapshotCount, st.activeSnapshotCount],
      ["evictedSnapshotCount", expected.evictedSnapshotCount, st.evictedSnapshotCount],
      ["totalEvictedSnapshots", expected.totalEvictedSnapshots, st.totalEvictedSnapshots],
      ["totalCacheHits", expected.totalCacheHits, st.totalCacheHits],
      ["totalDiskReads", expected.totalDiskReads, st.totalDiskReads],
      ["totalDiskReadAttempts", expected.totalDiskReadAttempts, st.totalDiskReadAttempts],
      ["totalEvictedBlobs", expected.totalEvictedBlobs, st.totalEvictedBlobs],
      ["metadataEstimatedBytes", expected.metadataEstimatedBytes, st.metadataEstimatedBytes],
      ["accountedBytes", expected.accountedBytes, st.accountedBytes],
    ];
    for (const [field, expectedValue, observedValue] of compareStore) {
      if (expectedValue !== observedValue) note(sample.repeat, `storeStats.${field}`, expectedValue, observedValue);
    }
    if (sample.sessionStats.externalSessionCount !== cell.sessions) note(sample.repeat, "sessionStats.externalSessionCount", cell.sessions, sample.sessionStats.externalSessionCount);
    if (sample.sessionStats.totalActiveSessions !== cell.sessions) note(sample.repeat, "sessionStats.totalActiveSessions", cell.sessions, sample.sessionStats.totalActiveSessions);
    if (sample.budget.maxTotalBytes !== defaultBudgetBytes) note(sample.repeat, "budget.maxTotalBytes", defaultBudgetBytes, sample.budget.maxTotalBytes);
    if (st.maxMetadataBytes !== DEFAULT_BASELINE_METADATA_BUDGET_BYTES) note(sample.repeat, "storeStats.maxMetadataBytes", DEFAULT_BASELINE_METADATA_BUDGET_BYTES, st.maxMetadataBytes);
    if (st.metadataEstimatedBytes > st.maxMetadataBytes) note(sample.repeat, "storeStats.metadataWithinBudget", `<=${st.maxMetadataBytes}`, st.metadataEstimatedBytes);
    if (sample.coverage.last.metadataEstimatedBytes !== st.metadataEstimatedBytes) note(sample.repeat, "coverage.last.metadataEstimatedBytes", st.metadataEstimatedBytes, sample.coverage.last.metadataEstimatedBytes);
    if (sample.coverage.last.accountedMemoryBytes !== st.accountedBytes) note(sample.repeat, "coverage.last.accountedMemoryBytes", st.accountedBytes, sample.coverage.last.accountedMemoryBytes);
  }
  const lastSample = cell.raw[cell.raw.length - 1];
  return {
    id: `matrix:${cell.size}x${cell.sessions}:coverage-eviction-model`,
    ok: mismatches.length === 0,
    expected,
    observed: {
      sampleCount: cell.raw.length,
      coverageFirstOfLastSample: lastSample.coverage.first,
      coverageLastOfLastSample: lastSample.coverage.last,
      storeStatsOfLastSample: lastSample.storeStats,
      sessionCountOfLastSample: lastSample.sessionStats,
    },
    mismatchCount: mismatches.length,
    mismatches: mismatches.slice(0, 30),
  };
}

function analyzeBudgetSkip(samples, fixture, defaultMaxFileBytes) {
  const first = samples[0];
  const firstCov = first.coverage.first;
  const expectedReasonCounts = { budget_exceeded: 18, file_too_large: 2, binary_file: 1 };
  if (fixture.symlinkProbe.created) expectedReasonCounts.symlink_skipped = 1;
  const expectedUncovered = Object.values(expectedReasonCounts).reduce((a, b) => a + b, 0);
  // Priority files (first + last normal file) claim budget first; 30 more normal files fit
  // and the 18 files index 31..48 are budget_exceeded. Since F7 the commit order is
  // deterministic (priority order, then sorted discovered paths) regardless of I/O timing or
  // ioConcurrency, so the EXACT exceeded set is asserted (no safety window any more).
  const expectedCapturedNormal = Math.floor(fixture.budgetBytes / fixture.normalFileBytes);
  const expectedUncachedMetaEntries = (BUDGET_SKIP_NORMAL_FILES - expectedCapturedNormal) + 1; // 18 budget_exceeded + 1 binary_file
  const expectedTrackedPaths =
    BUDGET_SKIP_NORMAL_FILES + 2 + 1 + (fixture.symlinkProbe.created ? 1 : 0);
  const expectedMetadata =
    expectedTrackedPaths * TRACKED_PATH_ESTIMATE_BYTES +
    expectedCapturedNormal * (PATH_INDEX_ESTIMATE_BYTES + BLOB_OVERHEAD_ESTIMATE_BYTES) +
    expectedUncachedMetaEntries * UNCACHED_META_ESTIMATE_BYTES;
  const boundaryWindow = {
    minNormalIndex: expectedCapturedNormal - 1,
    maxNormalIndex: BUDGET_SKIP_NORMAL_FILES - 2,
  };
  const sameCounts = (a, b) => {
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();
    return keysA.length === keysB.length && keysA.every((key, i) => key === keysB[i] && a[key] === b[key]);
  };
  const expected = {
    capturedFileCount: Math.floor(fixture.budgetBytes / fixture.normalFileBytes),
    capturedBytes: fixture.budgetBytes,
    totalUncoveredCount: expectedUncovered,
    listedUncoveredCount: expectedUncovered, // < 200 -> must be complete, not truncated
    complete: false,
    uncoveredReasonCounts: expectedReasonCounts,
    budgetExceededCount: 18,
    budgetExceededNormalIndexWindow: boundaryWindow,
    budgetBoundaryNote:
      "deterministic commit order: exact budget_exceeded set is normal file indices 31..48 (priority files 0 and 49 are captured first)",
    watchedFilesCovered: fixture.watchedFiles,
    storeRetainedBytes: fixture.budgetBytes,
    blobCount: Math.floor(fixture.budgetBytes / fixture.normalFileBytes),
    activeSnapshotCount: 1,
    evictedSnapshotCount: 0,
    totalCacheHits: 0,
    totalDiskReads: Math.floor(fixture.budgetBytes / fixture.normalFileBytes),
    diskReadAttempts: BUDGET_SKIP_NORMAL_FILES + 1, // all normal files + the binary; oversized rejected by lstat, symlink never read
    totalDiskReadAttempts: BUDGET_SKIP_NORMAL_FILES + 1,
    totalEvictedBlobs: 0,
    metadataEstimatedBytes: expectedMetadata,
    ignoredDirectories: ["node_modules"],
    maxFileBytesDefault: defaultMaxFileBytes,
  };
  const mismatches = [];
  const note = (repeat, field, expectedValue, observedValue) => mismatches.push({ repeat, field, expected: expectedValue, observed: observedValue });
  for (const sample of samples) {
    const cov = sample.coverage.first;
    const st = sample.storeStats;
    if (cov.capturedFileCount !== expected.capturedFileCount) note(sample.repeat, "capturedFileCount", expected.capturedFileCount, cov.capturedFileCount);
    if (cov.capturedBytes !== expected.capturedBytes) note(sample.repeat, "capturedBytes", expected.capturedBytes, cov.capturedBytes);
    if (cov.totalUncoveredCount !== expected.totalUncoveredCount) note(sample.repeat, "totalUncoveredCount", expected.totalUncoveredCount, cov.totalUncoveredCount);
    if (cov.listedUncoveredCount !== expected.listedUncoveredCount) note(sample.repeat, "listedUncoveredCount", expected.listedUncoveredCount, cov.listedUncoveredCount);
    if (cov.complete !== expected.complete) note(sample.repeat, "complete", expected.complete, cov.complete);
    if (!sameCounts(cov.uncoveredReasonCountsListed, expectedReasonCounts)) note(sample.repeat, "uncoveredReasonCountsListed", expectedReasonCounts, cov.uncoveredReasonCountsListed);
    if (JSON.stringify(cov.ignoredDirectories) !== JSON.stringify(expected.ignoredDirectories)) note(sample.repeat, "ignoredDirectories", expected.ignoredDirectories, cov.ignoredDirectories);
    const uncoveredAll = cov.uncoveredFiles ?? [];
    const uncoveredByPath = new Map(uncoveredAll.map((entry) => [entry.path, entry]));
    const budgetExceeded = uncoveredAll.filter((entry) => entry.reason === "budget_exceeded");
    if (budgetExceeded.length !== expected.budgetExceededCount) {
      note(sample.repeat, "budgetExceededCount", expected.budgetExceededCount, budgetExceeded.length);
    }
    for (const entry of budgetExceeded) {
      const match = /^src\/mod-000\/file-(\d{5})\.ts$/.exec(entry.path);
      const index = match ? Number(match[1]) : Number.NaN;
      if (!match || !(index >= boundaryWindow.minNormalIndex && index <= boundaryWindow.maxNormalIndex) || entry.sizeBytes !== fixture.normalFileBytes) {
        note(sample.repeat, `budgetExceededEntryOutOfWindow[${entry.path}]`, { reason: "budget_exceeded", sizeBytes: fixture.normalFileBytes, indexWindow: boundaryWindow }, entry);
        break;
      }
    }
    if (cov.diskReadAttempts !== expected.diskReadAttempts) note(sample.repeat, "coverage.diskReadAttempts", expected.diskReadAttempts, cov.diskReadAttempts);
    for (const watched of fixture.watchedFiles) {
      if (uncoveredByPath.has(watched)) note(sample.repeat, `watchedFileShouldBeCovered[${watched}]`, "not listed as uncovered", uncoveredByPath.get(watched));
    }
    if (cov.globalMemoryBudgetBytes !== fixture.budgetBytes) note(sample.repeat, "globalMemoryBudgetBytes", fixture.budgetBytes, cov.globalMemoryBudgetBytes);
    for (const [field, expectedValue, observedValue] of [
      ["retainedBytes", expected.storeRetainedBytes, st.retainedBytes],
      ["maxTotalBytes", fixture.budgetBytes, st.maxTotalBytes],
      ["blobCount", expected.blobCount, st.blobCount],
      ["activeSnapshotCount", expected.activeSnapshotCount, st.activeSnapshotCount],
      ["evictedSnapshotCount", expected.evictedSnapshotCount, st.evictedSnapshotCount],
      ["totalCacheHits", expected.totalCacheHits, st.totalCacheHits],
      ["totalDiskReads", expected.totalDiskReads, st.totalDiskReads],
      ["totalDiskReadAttempts", expected.totalDiskReadAttempts, st.totalDiskReadAttempts],
      ["totalEvictedBlobs", expected.totalEvictedBlobs, st.totalEvictedBlobs],
      ["metadataEstimatedBytes", expected.metadataEstimatedBytes, st.metadataEstimatedBytes],
    ]) {
      if (expectedValue !== observedValue) note(sample.repeat, `storeStats.${field}`, expectedValue, observedValue);
    }
  }
  return {
    id: "budgetSkip:small-budget-uncovered-reasons",
    ok: mismatches.length === 0,
    expected,
    observed: {
      firstCoverage: firstCov,
      storeStats: first.storeStats,
      sampleCount: samples.length,
    },
    mismatchCount: mismatches.length,
    mismatches: mismatches.slice(0, 30),
  };
}

function analyzeDedup(samples, fixture) {
  const first = samples[0];
  const cov = first.coverage.first;
  const st = first.storeStats;
  const expected = {
    capturedFileCount: fixture.fileCount,
    capturedBytes: fixture.fileCount * fixture.fileBytes, // logical references, NOT physical bytes
    totalUncoveredCount: 0,
    complete: true,
    retainedBytes: fixture.uniqueContentBytes, // one shared blob only
    blobCount: 1,
    referencedBlobCount: 1,
    warmUnreferencedBlobCount: 0,
    totalCacheHits: 0, // duplicate content within one capture still reads each path from disk
    totalDiskReads: fixture.fileCount,
    totalDiskReadAttempts: fixture.fileCount,
    activeSnapshotCount: 1,
    evictedSnapshotCount: 0,
    metadataEstimatedBytes:
      fixture.fileCount * TRACKED_PATH_ESTIMATE_BYTES +
      fixture.fileCount * PATH_INDEX_ESTIMATE_BYTES +
      BLOB_OVERHEAD_ESTIMATE_BYTES,
    accountedBytes: fixture.uniqueContentBytes + fixture.fileCount * TRACKED_PATH_ESTIMATE_BYTES + fixture.fileCount * PATH_INDEX_ESTIMATE_BYTES + BLOB_OVERHEAD_ESTIMATE_BYTES,
  };
  const mismatches = [];
  const note = (repeat, field, expectedValue, observedValue) => mismatches.push({ repeat, field, expected: expectedValue, observed: observedValue });
  for (const sample of samples) {
    const c = sample.coverage.first;
    const s = sample.storeStats;
    if (c.capturedFileCount !== expected.capturedFileCount) note(sample.repeat, "capturedFileCount", expected.capturedFileCount, c.capturedFileCount);
    if (c.capturedBytes !== expected.capturedBytes) note(sample.repeat, "capturedBytes", expected.capturedBytes, c.capturedBytes);
    if (c.totalUncoveredCount !== expected.totalUncoveredCount) note(sample.repeat, "totalUncoveredCount", expected.totalUncoveredCount, c.totalUncoveredCount);
    if (c.complete !== expected.complete) note(sample.repeat, "complete", expected.complete, c.complete);
    if (c.reusedFromCacheCount !== 0) note(sample.repeat, "reusedFromCacheCount", 0, c.reusedFromCacheCount);
    if (c.readFromDiskCount !== expected.totalDiskReads) note(sample.repeat, "readFromDiskCount", expected.totalDiskReads, c.readFromDiskCount);
    if (c.diskReadAttempts !== expected.totalDiskReadAttempts) note(sample.repeat, "coverage.diskReadAttempts", expected.totalDiskReadAttempts, c.diskReadAttempts);
    for (const [field, expectedValue, observedValue] of [
      ["retainedBytes", expected.retainedBytes, s.retainedBytes],
      ["blobCount", expected.blobCount, s.blobCount],
      ["referencedBlobCount", expected.referencedBlobCount, s.referencedBlobCount],
      ["warmUnreferencedBlobCount", expected.warmUnreferencedBlobCount, s.warmUnreferencedBlobCount],
      ["totalCacheHits", expected.totalCacheHits, s.totalCacheHits],
      ["totalDiskReads", expected.totalDiskReads, s.totalDiskReads],
      ["totalDiskReadAttempts", expected.totalDiskReadAttempts, s.totalDiskReadAttempts],
      ["activeSnapshotCount", expected.activeSnapshotCount, s.activeSnapshotCount],
      ["evictedSnapshotCount", expected.evictedSnapshotCount, s.evictedSnapshotCount],
      ["metadataEstimatedBytes", expected.metadataEstimatedBytes, s.metadataEstimatedBytes],
      ["accountedBytes", expected.accountedBytes, s.accountedBytes],
    ]) {
      if (expectedValue !== observedValue) note(sample.repeat, `storeStats.${field}`, expectedValue, observedValue);
    }
  }
  return {
    id: "dedup:identical-content-shares-one-blob",
    ok: mismatches.length === 0,
    expected,
    observed: { firstCoverage: cov, storeStats: st, sampleCount: samples.length },
    mismatchCount: mismatches.length,
    mismatches: mismatches.slice(0, 30),
  };
}

function analyzeWatchSetProbe(replicas) {
  const uncachedMetaBytes = 1808 * UNCACHED_META_ESTIMATE_BYTES;
  const stepsExpected = [
    {
      step: 1,
      watchLabel: "first3",
      coverage: { capturedFileCount: 8192, capturedBytes: 67108864, totalUncoveredCount: 1808, complete: false, reusedFromCacheCount: 0, readFromDiskCount: 8192, diskReadAttempts: 10000, metadataEstimatedBytes: 2919296 + uncachedMetaBytes, accountedMemoryBytes: 70028160 + uncachedMetaBytes },
      store: { retainedBytes: 67108864, metadataEstimatedBytes: 2919296 + uncachedMetaBytes, accountedBytes: 70028160 + uncachedMetaBytes, totalCacheHits: 0, totalDiskReads: 8192, totalDiskReadAttempts: 10000, activeSnapshotCount: 1, evictedSnapshotCount: 0, totalEvictedSnapshots: 0, totalEvictedBlobs: 0 },
    },
    {
      step: 2,
      watchLabel: "first3+tail",
      coverage: { capturedFileCount: 8192, capturedBytes: 67108864, totalUncoveredCount: 1808, complete: false, reusedFromCacheCount: 8192, readFromDiskCount: 0, diskReadAttempts: 0, metadataEstimatedBytes: 3479296 + uncachedMetaBytes, accountedMemoryBytes: 70588160 + uncachedMetaBytes },
      store: { retainedBytes: 67108864, metadataEstimatedBytes: 3479296 + uncachedMetaBytes, accountedBytes: 70588160 + uncachedMetaBytes, totalCacheHits: 8192, totalDiskReads: 8192, totalDiskReadAttempts: 10000, activeSnapshotCount: 2, evictedSnapshotCount: 0, totalEvictedSnapshots: 0, totalEvictedBlobs: 0 },
    },
    {
      step: 3,
      watchLabel: "first3+tail",
      coverage: { capturedFileCount: 8192, capturedBytes: 67108864, totalUncoveredCount: 1808, complete: false, reusedFromCacheCount: 8192, readFromDiskCount: 0, diskReadAttempts: 0, metadataEstimatedBytes: 4039296 + uncachedMetaBytes, accountedMemoryBytes: 71148160 + uncachedMetaBytes },
      store: { retainedBytes: 67108864, metadataEstimatedBytes: 4039296 + uncachedMetaBytes, accountedBytes: 71148160 + uncachedMetaBytes, totalCacheHits: 16384, totalDiskReads: 8192, totalDiskReadAttempts: 10000, activeSnapshotCount: 3, evictedSnapshotCount: 0, totalEvictedSnapshots: 0, totalEvictedBlobs: 0 },
    },
  ];
  const mismatches = [];
  const note = (repeat, field, expectedValue, observedValue) => mismatches.push({ repeat, field, expected: expectedValue, observed: observedValue });
  for (const replica of replicas) {
    for (let i = 0; i < stepsExpected.length; i += 1) {
      const exp = stepsExpected[i];
      const step = replica.steps[i];
      if (!step) {
        note(replica.repeat, `step[${i + 1}]`, "present", "missing");
        continue;
      }
      for (const [field, value] of Object.entries(exp.coverage)) {
        if (step.coverage[field] !== value) note(replica.repeat, `step${i + 1}.coverage.${field}`, value, step.coverage[field]);
      }
      for (const [field, value] of Object.entries(exp.store)) {
        if (step.store[field] !== value) note(replica.repeat, `step${i + 1}.store.${field}`, value, step.store[field]);
      }
    }
  }
  return {
    id: "watchSetChange:pinned-snapshots-no-cache-thrash",
    ok: mismatches.length === 0,
    expected: { description: "Steps share the same 10000-file fixture at the default 64 MiB content budget. All three active external session snapshots are pinned, so the changed watch list neither evicts a baseline nor drops/re-reads the 8,189 shared blobs: every later step reuses all 8,192 covered files and short-circuits all 1,808 pinned-budget-exceeded files via uncachedMeta after live lstat+realpath containment verification (0 warm disk reads).", steps: stepsExpected },
    observed: replicas.map((r) => ({ repeat: r.repeat, steps: r.steps.map((s) => ({ step: s.step, watchLabel: s.watchLabel, ms: s.ms, coverage: s.coverage, store: s.store })) })),
    mismatchCount: mismatches.length,
    mismatches: mismatches.slice(0, 30),
  };
}

function summarizeStageTimings(list) {
  if (!list || list.length === 0) return null;
  const pick = (fn) => summarize(list.map(fn), 2);
  return {
    count: list.length,
    totalMs: pick((t) => t.totalMs),
    projectRealpathMs: pick((t) => t.projectRealpathMs),
    walkMs: pick((t) => t.walkMs),
    metadataReserveMs: pick((t) => t.metadataReserveMs),
    priorityFilesMs: pick((t) => t.priorityFilesMs),
    prepareTotalMs: pick((t) => t.prepareTotalMs),
    workerLstatCumMs: pick((t) => t.workerCumulative.lstatMs),
    workerRealpathCumMs: pick((t) => t.workerCumulative.realpathMs),
    workerReadAndHashCumMs: pick((t) => t.workerCumulative.readAndHashMs),
    workerCommittedReadCumMs: pick((t) => t.workerCumulative.committedOrCacheMissReadMs),
    workerBudgetExceededReadCumMs: pick((t) => t.workerCumulative.budgetExceededOrSkipReadMs),
    workerCommitCumMs: pick((t) => t.workerCumulative.commitMs),
    coverageMs: pick((t) => t.coverageMs),
    sampleCounters: list[list.length - 1].counters,
  };
}

function computeCellSummary(cell) {
  const batch = cell.raw.map((s) => s.batchMs);
  const perSession = cell.raw.flatMap((s) => s.sessionMs);
  const coldFirst = cell.raw.map((s) => s.sessionMs[0]);
  const warm = cell.raw.flatMap((s) => s.sessionMs.slice(1));
  const coldTimings = cell.raw.map((s) => s.sessions[0]?.stageTiming).filter(Boolean);
  const warmTimings = cell.raw.flatMap((s) => s.sessions.slice(1).map((r) => r.stageTiming).filter(Boolean));
  const heapPeaks = cell.raw.map((s) => s.memory.heapPeakSampledBytes);
  const rssPeaks = cell.raw.map((s) => s.memory.rssPeakSampledBytes);
  const retainedHeapValues = cell.raw.map((s) => s.memory.heapRetainedDeltaBytes).filter((v) => v !== null);
  const storeRetained = cell.raw.map((s) => s.storeStats.retainedBytes);
  const storeMetadata = cell.raw.map((s) => s.storeStats.metadataEstimatedBytes);
  const storeAccounted = cell.raw.map((s) => s.storeStats.accountedBytes);
  const diskReadAttempts = cell.raw.map((s) => s.storeStats.totalDiskReadAttempts);
  const evicted = cell.raw.map((s) => s.storeStats.evictedSnapshotCount);
  const uncovered = cell.raw.map((s) => s.coverage.first.totalUncoveredCount);
  const pooledLag = cell.raw.flatMap((s) => s.rawSeries.lagMs);
  const pooledLagStats = summarize(pooledLag, 3);
  const sampleLag = cell.raw.map((s) => s.lag);
  return {
    batchMs: summarize(batch, 3),
    perSessionMs: summarize(perSession, 3),
    coldFirstSessionMs: summarize(coldFirst, 3),
    warmSessionsMs: warm.length > 0 ? summarize(warm, 3) : null,
    heapPeakSampledBytes: summarize(heapPeaks, 0),
    heapRetainedGcDeltaBytes: retainedHeapValues.length > 0 ? summarize(retainedHeapValues, 0) : null,
    rssPeakSampledBytes: summarize(rssPeaks, 0),
    storeRetainedBytes: { min: Math.min(...storeRetained), max: Math.max(...storeRetained) },
    storeMetadataEstimatedBytes: { min: Math.min(...storeMetadata), max: Math.max(...storeMetadata) },
    storeAccountedBytes: { min: Math.min(...storeAccounted), max: Math.max(...storeAccounted) },
    totalDiskReadAttempts: { min: Math.min(...diskReadAttempts), max: Math.max(...diskReadAttempts) },
    evictedSnapshotCount: { min: Math.min(...evicted), max: Math.max(...evicted) },
    totalUncoveredCount: { min: Math.min(...uncovered), max: Math.max(...uncovered) },
    lag: {
      pooledTicks: pooledLagStats,
      worstSampleMaxMs: Math.max(...sampleLag.map((l) => l.maxMs)),
      worstSampleP99Ms: Math.max(...sampleLag.map((l) => l.p99Ms)),
      perSampleMaxMs: sampleLag.map((l) => l.maxMs),
      totalOver50MsTicks: sampleLag.reduce((acc, l) => acc + l.over50Ms, 0),
      totalOver100MsTicks: sampleLag.reduce((acc, l) => acc + l.over100Ms, 0),
    },
    ...(coldTimings.length > 0 || warmTimings.length > 0
      ? {
          stageTiming: {
            cold: summarizeStageTimings(coldTimings),
            warm: summarizeStageTimings(warmTimings),
          },
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`bench-scale-baseline: ${error.message}\n`);
    console.error(HELP);
    return 2;
  }
  if (opts.help) {
    console.log(HELP);
    return 0;
  }

  const smoke = opts.smoke;
  const sizes = opts.sizes ?? (smoke ? [100] : DEFAULT_SIZES);
  const sessionsList = opts.sessions ?? (smoke ? [1, 10, 64] : DEFAULT_SESSIONS);
  const repeats = opts.repeats ?? (smoke ? 2 : DEFAULT_REPEATS);
  const heavyRepeats = opts.heavyRepeats ?? (smoke ? 2 : DEFAULT_HEAVY_REPEATS);
  const fileBytes = opts.fileBytes ?? DEFAULT_FILE_BYTES;
  if (sizes.includes(10000) === false && !smoke && !opts.skipWatchProbe) {
    console.error("note: watch-set-change probe needs the 10000-file fixture; it will be skipped for this custom --sizes run.");
  }
  const heavyThreshold = DEFAULT_HEAVY_THRESHOLD;
  const effectiveRepeats = (size, sessions) => (size * sessions >= heavyThreshold ? heavyRepeats : repeats);
  const runWatchSetProbe = !opts.skipWatchProbe && !smoke && sizes.includes(10000);
  const outDir = opts.outDir ?? path.join(os.tmpdir(), "pev-scale-bench-out");
  const name = opts.name ?? (smoke ? "scale-baseline-smoke" : "scale-baseline");
  const jsonOut = opts.jsonOut ?? path.join(outDir, `${name}.json`);
  const mdOut = opts.mdOut ?? path.join(outDir, `${name}.md`);

  if (!existsSync(DAEMON_DIST_ENTRY)) {
    console.error(`Built @pev/daemon entry not found: ${DAEMON_DIST_ENTRY}\nRun "pnpm build" (or "pnpm --filter @pev/daemon build") first.`);
    return 1;
  }
  let daemonModule;
  try {
    daemonModule = await import(pathToFileURL(DAEMON_DIST_ENTRY).href);
  } catch (error) {
    console.error(`Failed to import built @pev/daemon from ${DAEMON_DIST_ENTRY}: ${error?.stack ?? error}`);
    return 1;
  }
  const { PevDaemon, DEFAULT_BASELINE_MEMORY_BUDGET_BYTES, DEFAULT_BASELINE_METADATA_BUDGET_BYTES, DEFAULT_MAX_EXTERNAL_VERIFY_SESSIONS } = daemonModule;
  if (typeof PevDaemon !== "function") {
    console.error("Built @pev/daemon does not export PevDaemon; rebuild the workspace.");
    return 1;
  }
  PevDaemonCtor = PevDaemon;
  const gcAvailable = typeof globalThis.gc === "function";
  const state = { abortSignal: null };
  const onSignal = (signal) => {
    state.abortSignal = signal;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const startedAt = new Date();
  const runId = startedAt.toISOString().replace(/[:.]/g, "-");
  const runStartedPerf = performance.now();
  const progress = (msg) => process.stderr.write(`[bench ${new Date().toISOString().slice(11, 19)}] ${msg}\n`);
  let tmpRoot = null;
  let results = null;
  let fatalError = null;
  let tempCleanup = null;

  const resolvedConfig = {
    task: "M1.2-7",
    mode: smoke ? "smoke" : "full",
    sizes,
    sessions: sessionsList,
    repeats,
    heavyRepeats,
    heavyThreshold,
    effectiveRepeatsByCell: sizes.flatMap((size) => sessionsList.map((sessions) => ({ size, sessions, repeats: effectiveRepeats(size, sessions) }))),
    matrixFileBytes: fileBytes,
    defaultBudgetBytesFromModule: DEFAULT_BASELINE_MEMORY_BUDGET_BYTES,
    defaultMetadataBudgetBytesFromModule: DEFAULT_BASELINE_METADATA_BUDGET_BYTES,
    defaultMaxExternalVerifySessionsFromModule: DEFAULT_MAX_EXTERNAL_VERIFY_SESSIONS,
    lagIntervalMs: LAG_INTERVAL_MS,
    warmup: opts.warmup,
    stageBreakdown: opts.stageBreakdown,
    watchSetChangeProbe: runWatchSetProbe,
    budgetSkipScenario: opts.skipBudget
      ? null
      : { budgetBytes: BUDGET_SKIP_BYTES, normalFileCount: BUDGET_SKIP_NORMAL_FILES, normalFileBytes: BUDGET_SKIP_NORMAL_FILE_BYTES, repeats: Math.min(3, Math.max(2, repeats)), sessionsPerSample: 1 },
    dedupProbe: opts.skipDedup ? null : { fileCount: DEDUP_FILE_COUNT, fileBytes: DEFAULT_FILE_BYTES, repeats: Math.min(2, repeats), sessionsPerSample: 1 },
    watchSetChangeProbeConfig: runWatchSetProbe ? { repeats: Math.min(2, repeats === 1 ? 1 : 2), steps: 3 } : null,
    matrixWatchFilesStrategy: "spread-fixed: [file-00000, file-<floor(size/2)>, file-<size-1>], identical for every session in a cell",
    quantileMethod: "linear interpolation (R type 7); with n=3, p95 is between the 2nd and 3rd sorted sample and may be below max",
    warmupNote: "one discarded 1-session capture per matrix file count warms OS file cache and JIT; all timed samples use a fresh PevDaemon",
    fixtureNote: "temp workspaces are synthetic ASCII fixtures; no feature-map/import-graph/HTTP/Vite/browser work is exercised",
  };

  try {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), TMP_PREFIX));
    const baseEnv = gatherEnvironment(resolvedConfig, daemonModule);
    results = {
      schema: "pev-scale-benchmark/v1",
      run: {
        id: runId,
        task: "M1.2-7",
        mode: smoke ? "smoke" : "full",
        command: process.argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" "),
        argv: process.argv.slice(2),
        cwd: process.cwd(),
        scriptPath: SCRIPT_PATH,
        startedAtIso: startedAt.toISOString(),
        startedAtLocal: startedAt.toLocaleString("sv-SE"),
        nodeExecArgv: [...process.execArgv],
      },
      environment: baseEnv,
      config: resolvedConfig,
      fixtures: { matrix: [], budgetSkip: null, dedup: null, watchSetChange: null },
      lagMonitorSelfTest: null,
      results: { matrix: [], budgetSkip: [], dedup: [], watchSetChange: [] },
      checks: [],
      expectations: [],
      tempCleanup: null,
    };
    progress(`smoke=${smoke} sizes=[${sizes}] sessions=[${sessionsList}] repeats=${repeats}/${heavyRepeats} gc=${gcAvailable} tmp=${tmpRoot}`);
    if (!gcAvailable) progress("WARNING: --expose-gc not active; GC-retained heap deltas will be null (run via `pnpm bench:scale` or `node --expose-gc`).");

    // Lag-monitor sanity check (sensitivity proof) before any measurement.
    results.lagMonitorSelfTest = await runLagMonitorSelfTest(state);
    progress(`lag monitor self-test: idleP50=${results.lagMonitorSelfTest.idle.p50Ms}ms busyMax=${results.lagMonitorSelfTest.busy.maxMs}ms detected=${results.lagMonitorSelfTest.detected}`);

    // ---- Matrix: sizes x sessions ----
    for (const size of sizes) {
      checkAbort(state);
      const fixtureRoot = path.join(tmpRoot, `matrix-${size}`);
      await mkdir(fixtureRoot, { recursive: true });
      const fixture = await buildMatrixFixture(fixtureRoot, { size, fileBytes });
      results.fixtures.matrix.push(fixture);
      progress(`fixture matrix-${size}: ${size} files x ${fileBytes}B (${mib(fixture.totalLogicalBytes)} MiB logical), digest=${fixture.fixtureDigestSha256.slice(0, 16)}…, gen=${fixture.generationMs}ms`);

      if (opts.warmup) {
        checkAbort(state);
        const t0 = performance.now();
        const warmDaemon = new PevDaemonCtor({ projectRoot: fixture.root });
        try {
          await warmDaemon.beginExternalVerification({ watchedFiles: spreadWatch(size) });
        } finally {
          await warmDaemon.stop();
        }
        if (gcAvailable) await collectGarbage();
        progress(`warmup matrix-${size}: ${round(performance.now() - t0, 1)}ms (discarded, not in statistics)`);
      }
      if (opts.simulateFailure === "after-fixtures") throw new Error("simulated failure after fixtures (test hook)");

      for (const sessions of sessionsList) {
        checkAbort(state);
        const cellRepeats = effectiveRepeats(size, sessions);
        const cell = { size, sessions, repeats: cellRepeats, fileBytes, watchFiles: spreadWatch(size), watchStrategy: "spread-fixed", raw: [] };
        results.results.matrix.push(cell);
        for (let r = 0; r < cellRepeats; r += 1) {
          const sample = await runSessionSample({
            state,
            fixture,
            sessions,
            watchLists: Array.from({ length: sessions }, () => spreadWatch(size)),
            repeat: r + 1,
            gcAvailable,
            stageBreakdown: opts.stageBreakdown,
          });
          cell.raw.push(sample);
          progress(
            `matrix ${size}x${sessions} sample ${r + 1}/${cellRepeats}: batch=${sample.batchMs}ms sessionP50=${sample.sessionMs[Math.floor(sessions / 2)]}ms ` +
              `retained=${mib(sample.storeStats.retainedBytes)}MiB evicted=${sample.storeStats.evictedSnapshotCount} ` +
              `heapPeak=${mib(sample.memory.heapPeakSampledBytes)}MiB lagMax=${sample.lag.maxMs}ms`
          );
          if (opts.simulateFailure === "after-first-sample") throw new Error("simulated failure after first sample (test hook)");
          if (r < cellRepeats - 1) await sleep(40);
        }
        cell.summary = computeCellSummary(cell);
        results.expectations.push(analyzeMatrixCell(cell, { budgetBytes: DEFAULT_BASELINE_MEMORY_BUDGET_BYTES, fileBytes, defaultBudgetBytes: DEFAULT_BASELINE_MEMORY_BUDGET_BYTES }));
      }
    }

    // ---- Supplementary: watch-set-change probe reuses the 10000-file fixture ----
    const fixture10000 = results.fixtures.matrix.find((f) => f.size === 10000);
    if (runWatchSetProbe && fixture10000) {
      checkAbort(state);
      const probeRepeats = Math.min(2, repeats === 1 ? 1 : 2);
      for (let r = 0; r < probeRepeats; r += 1) {
        const replica = await runWatchSetProbeReplica({ state, fixture: fixture10000, repeat: r + 1, gcAvailable });
        results.results.watchSetChange.push(replica);
        progress(
          `watch-set-change sample ${r + 1}/${probeRepeats}: ` +
            replica.steps.map((s) => `step${s.step} ${s.ms}ms reused=${s.coverage.reusedFromCacheCount} read=${s.coverage.readFromDiskCount} evictedBlobs=${s.store.totalEvictedBlobs}`).join(" | ")
        );
        if (r < probeRepeats - 1) await sleep(40);
      }
      results.results.watchSetChangeSummary = {
        stepMs: [1, 2, 3].map((step) => summarize(results.results.watchSetChange.map((rep) => rep.steps[step - 1].ms), 3)),
      };
      results.expectations.push(analyzeWatchSetProbe(results.results.watchSetChange));
      results.fixtures.watchSetChange = { reusesMatrixFixtureSize: 10000, repeats: probeRepeats, fixtureDigestSha256: fixture10000.fixtureDigestSha256 };
    }

    // ---- Supplementary: small-budget / uncovered-reason scenario ----
    if (!opts.skipBudget) {
      checkAbort(state);
      const budgetRoot = path.join(tmpRoot, "budget-skip");
      await mkdir(budgetRoot, { recursive: true });
      const fixture = await buildBudgetSkipFixture(budgetRoot);
      results.fixtures.budgetSkip = fixture;
      const budgetRepeats = Math.min(3, Math.max(2, repeats));
      progress(`fixture budget-skip: 50 normals(4KiB) + oversized + binary + symlink=${fixture.symlinkProbe.created} + ignored node_modules, budget=${BUDGET_SKIP_BYTES}B, gen=${fixture.generationMs}ms`);
      for (let r = 0; r < budgetRepeats; r += 1) {
        const sample = await runSessionSample({
          state,
          fixture,
          sessions: 1,
          watchLists: [fixture.watchedFiles],
          daemonOptions: { baselineMemoryBudgetBytes: BUDGET_SKIP_BYTES },
          repeat: r + 1,
          gcAvailable,
          fullUncovered: true,
        });
        results.results.budgetSkip.push(sample);
        progress(
          `budget-skip sample ${r + 1}/${budgetRepeats}: captured=${sample.coverage.first.capturedFileCount} bytes=${sample.coverage.first.capturedBytes} ` +
            `uncovered=${sample.coverage.first.totalUncoveredCount} reasons=${JSON.stringify(sample.coverage.first.uncoveredReasonCountsListed)} retained=${sample.storeStats.retainedBytes}/${sample.storeStats.maxTotalBytes}`
        );
        if (r < budgetRepeats - 1) await sleep(40);
      }
      results.expectations.push(analyzeBudgetSkip(results.results.budgetSkip, fixture, TWO_MIB));
    }

    // ---- Supplementary: identical-content dedup probe ----
    if (!opts.skipDedup) {
      checkAbort(state);
      const dedupRoot = path.join(tmpRoot, "dedup");
      await mkdir(dedupRoot, { recursive: true });
      const fixture = await buildDedupFixture(dedupRoot);
      results.fixtures.dedup = fixture;
      const dedupRepeats = Math.min(2, repeats);
      progress(`fixture dedup: ${fixture.fileCount} identical ${fixture.fileBytes}B files, gen=${fixture.generationMs}ms`);
      for (let r = 0; r < dedupRepeats; r += 1) {
        const sample = await runSessionSample({
          state,
          fixture,
          sessions: 1,
          watchLists: [fixture.watchedFiles],
          repeat: r + 1,
          gcAvailable,
        });
        results.results.dedup.push(sample);
        progress(
          `dedup sample ${r + 1}/${dedupRepeats}: captured=${sample.coverage.first.capturedFileCount} logicalBytes=${sample.coverage.first.capturedBytes} ` +
            `retained=${sample.storeStats.retainedBytes}B blobs=${sample.storeStats.blobCount}`
        );
        if (r < dedupRepeats - 1) await sleep(40);
      }
      results.expectations.push(analyzeDedup(results.results.dedup, fixture));
    }

    // ---- Disk-write transparency: temp fixture roots must not gain a .pev dir ----
    const pevDirProbe = [];
    for (const fixture of results.fixtures.matrix) pevDirProbe.push({ root: path.basename(fixture.root), pevDirAbsent: !existsSync(path.join(fixture.root, ".pev")) });
    for (const key of ["budgetSkip", "dedup"]) {
      const fixture = results.fixtures[key];
      if (fixture) pevDirProbe.push({ root: path.basename(fixture.root), pevDirAbsent: !existsSync(path.join(fixture.root, ".pev")) });
    }
    results.expectations.push({
      id: "workspace:no-pev-metadata-created",
      ok: pevDirProbe.every((p) => p.pevDirAbsent),
      expected: "no .pev directory created inside any fixture workspace (beginExternalVerification performs zero disk writes)",
      observed: pevDirProbe,
      mismatchCount: pevDirProbe.filter((p) => !p.pevDirAbsent).length,
      mismatches: pevDirProbe.filter((p) => !p.pevDirAbsent),
    });
    results.run.measurementMs = round(performance.now() - runStartedPerf, 0);
  } catch (error) {
    fatalError = error;
  } finally {
    if (tmpRoot) {
      if (opts.keepTemp) {
        tempCleanup = { removed: false, verified: false, keptByRequest: true, path: tmpRoot };
      } else {
        const resolvedTmp = path.resolve(os.tmpdir());
        const resolvedRoot = path.resolve(tmpRoot);
        const safe = path.dirname(resolvedRoot) === resolvedTmp && path.basename(resolvedRoot).startsWith(TMP_PREFIX);
        if (!safe) {
          tempCleanup = { removed: false, verified: false, path: tmpRoot, error: "refused to remove a path outside the expected os.tmpdir() prefix" };
        } else {
          try {
            await rm(resolvedRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
            tempCleanup = { removed: !existsSync(resolvedRoot), verified: !existsSync(resolvedRoot), path: tmpRoot };
          } catch (error) {
            tempCleanup = { removed: false, verified: false, path: tmpRoot, error: String(error?.message ?? error) };
          }
        }
      }
    }
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }

  if (fatalError) {
    console.error(`bench-scale-baseline: FAILED: ${fatalError?.stack ?? fatalError}`);
    console.error(`temp cleanup: ${JSON.stringify(tempCleanup)}`);
    return fatalError?.code === "ABORTED" ? 130 : 1;
  }

  // ---- Finalize checks, write JSON + Markdown, print summary ----
  try {
    const finishedAt = new Date();
    results.run.finishedAtIso = finishedAt.toISOString();
    results.run.finishedAtLocal = finishedAt.toLocaleString("sv-SE");
    results.tempCleanup = tempCleanup;
    // Measurement wall-clock is sum of sample batches + setup; use run start->now minus cleanup as informational.
    const wall = finishedAt.getTime() - startedAt.getTime();
    results.run.durationMsIncludingCleanup = wall;

    const checks = results.checks;
    const hardCheck = (id, ok, detail) => checks.push({ id, hard: true, ok: Boolean(ok), detail });

    hardCheck(
      "default-budget-constant-is-64MiB",
      DEFAULT_BASELINE_MEMORY_BUDGET_BYTES === 64 * 1024 * 1024,
      { DEFAULT_BASELINE_MEMORY_BUDGET_BYTES, expected: 64 * 1024 * 1024 }
    );
    hardCheck(
      "default-metadata-budget-constant-is-64MiB",
      DEFAULT_BASELINE_METADATA_BUDGET_BYTES === 64 * 1024 * 1024,
      { DEFAULT_BASELINE_METADATA_BUDGET_BYTES, expected: 64 * 1024 * 1024 }
    );
    hardCheck("lag-monitor-self-test-detected-60ms-block", results.lagMonitorSelfTest?.detected === true, results.lagMonitorSelfTest);

    const matrixSamples = results.results.matrix.flatMap((cell) => cell.raw.map((s) => ({ label: `matrix:${cell.size}x${cell.sessions}:r${s.repeat}`, sample: s })));
    const budgetSamples = results.results.budgetSkip.map((s) => ({ label: `budgetSkip:r${s.repeat}`, sample: s }));
    const dedupSamples = results.results.dedup.map((s) => ({ label: `dedup:r${s.repeat}`, sample: s }));
    const watchViolations = results.results.watchSetChange.flatMap((rep) => rep.budget.violated.map((v) => ({ label: `watchSetChange:r${rep.repeat}`, ...v })));
    const budgetViolations = [
      ...matrixSamples.flatMap(({ label, sample }) => sample.budget.violated.map((v) => ({ label, ...v }))),
      ...budgetSamples.flatMap(({ label, sample }) => sample.budget.violated.map((v) => ({ label, ...v }))),
      ...dedupSamples.flatMap(({ label, sample }) => sample.budget.violated.map((v) => ({ label, ...v }))),
      ...watchViolations,
    ];
    const sessionBoundaryChecks = matrixSamples.reduce((acc, { sample }) => acc + sample.budget.checkedAfterEachSession, 0) + budgetSamples.length + dedupSamples.length + results.results.watchSetChange.length * 3;
    hardCheck("global-budget-never-exceeded", budgetViolations.length === 0, { sessionBoundaryChecks, violations: budgetViolations });
    results.budgetViolations = budgetViolations;
    const metadataViolations = [...matrixSamples, ...budgetSamples, ...dedupSamples]
      .filter(({ sample }) => {
        const st = sample.storeStats;
        return (
          st.metadataEstimatedBytes > st.maxMetadataBytes ||
          sample.coverage.last.metadataEstimatedBytes > sample.coverage.last.globalMetadataBudgetBytes
        );
      })
      .map(({ label, sample }) => ({
        label,
        metadataEstimatedBytes: sample.storeStats.metadataEstimatedBytes,
        maxMetadataBytes: sample.storeStats.maxMetadataBytes,
        coverageMetadata: sample.coverage.last.metadataEstimatedBytes,
        coverageMaxMetadata: sample.coverage.last.globalMetadataBudgetBytes,
      }));
    hardCheck("metadata-budget-never-exceeded", metadataViolations.length === 0, {
      samplesChecked: matrixSamples.length + budgetSamples.length + dedupSamples.length,
      violations: metadataViolations,
    });

    const wrongSessionCounts = [
      ...matrixSamples.filter(({ sample, label }) => {
        const cell = results.results.matrix.find((c) => label.startsWith(`matrix:${c.size}x${c.sessions}:`));
        return sample.sessionStats.externalSessionCount !== cell.sessions || sample.sessionStats.totalActiveSessions !== cell.sessions;
      }).map(({ label }) => label),
      ...budgetSamples.filter(({ sample }) => sample.sessionStats.externalSessionCount !== 1).map(({ label }) => label),
      ...dedupSamples.filter(({ sample }) => sample.sessionStats.externalSessionCount !== 1).map(({ label }) => label),
    ];
    hardCheck("session-counts-as-requested", wrongSessionCounts.length === 0, { wrongSessionCounts });

    const notCleared = [...matrixSamples, ...budgetSamples, ...dedupSamples]
      .filter(({ sample }) => sample.postStop.storeRetainedBytes !== 0 || sample.postStop.storeBlobCount !== 0)
      .map(({ label, sample }) => ({ label, postStop: sample.postStop }));
    hardCheck("baseline-store-cleared-after-stop", notCleared.length === 0, { samplesChecked: matrixSamples.length + budgetSamples.length + dedupSamples.length, notCleared });

    hardCheck("temp-workspace-cleaned", tempCleanup.verified === true || tempCleanup.keptByRequest === true, tempCleanup);

    const hardFailures = checks.filter((c) => c.hard && !c.ok);
    const expectationFailures = results.expectations.filter((e) => !e.ok);
    results.checks = checks;
    results.summary = {
      hardChecksPassed: hardFailures.length === 0,
      hardFailures: hardFailures.map((c) => c.id),
      expectationChecks: results.expectations.length,
      expectationFailures: expectationFailures.map((e) => e.id),
      matrixCells: results.results.matrix.length,
      matrixSamples: matrixSamples.length,
      budgetNeverExceeded: budgetViolations.length === 0,
      tempCleanupVerified: tempCleanup.verified === true,
    };

    await mkdir(path.dirname(jsonOut), { recursive: true });
    await mkdir(path.dirname(mdOut), { recursive: true });
    // A file cannot contain its own SHA-256 without self-reference: the JSON records only
    // its output paths, while the digest is computed over the bytes actually written and
    // reported in the Markdown summary, stderr, the .sha256 sidecar and the human report.
    results.outputArtifacts = { jsonPath: jsonOut, mdPath: mdOut, sha256Scope: "SHA-256 over the exact JSON bytes on disk (not embedded in the JSON itself)" };
    const jsonText = JSON.stringify(results, null, 2) + "\n";
    await writeFile(jsonOut, jsonText, "utf8");
    const finalJsonSha = sha256Hex(jsonText);
    const finalJsonBytes = Buffer.byteLength(jsonText);
    results.outputArtifacts.jsonSha256 = finalJsonSha;
    results.outputArtifacts.jsonBytes = finalJsonBytes;
    await writeFile(`${jsonOut}.sha256`, `${finalJsonSha}  ${path.basename(jsonOut)}\n`, "utf8");
    const markdown = buildMarkdownSummary(results);
    await writeFile(mdOut, markdown, "utf8");
    process.stdout.write(markdown);
    process.stderr.write(`\nJSON: ${jsonOut} (${finalJsonBytes} bytes, sha256=${finalJsonSha})\nMD:   ${mdOut}\n`);
    if (hardFailures.length > 0) {
      process.stderr.write(`HARD CHECK FAILURES: ${hardFailures.map((c) => c.id).join(", ")}\n`);
      return 1;
    }
    return 0;
  } catch (error) {
    console.error(`bench-scale-baseline: FAILED while writing outputs: ${error?.stack ?? error}`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Markdown summary (script output; the human report lives in docs/)
// ---------------------------------------------------------------------------
function buildMarkdownSummary(results) {
  const lines = [];
  const env = results.environment;
  const cfg = results.config;
  const fmtNum = (v, digits = 1) => (v === null || v === undefined ? "n/a" : Number(v).toFixed(digits));
  lines.push("# PEV v0.3 M1.2-7 — scale micro-benchmark (script summary)");
  lines.push("");
  lines.push(`- Run: \`${results.run.id}\` (${results.run.mode}), completed ${results.run.finishedAtIso}, wall incl. cleanup ${results.run.durationMsIncludingCleanup} ms`);
  lines.push(`- Environment: ${env.osType} ${env.osRelease} (${env.osVersion}); Node ${env.nodeVersion} (V8 ${env.v8Version}); ${env.cpuModel} × ${env.logicalCpuCount}; RAM ${(env.totalMemoryBytes / 1073741824).toFixed(1)} GiB; UV_THREADPOOL_SIZE=${env.uvThreadpoolSize ?? "default(4)"}; gc=${env.gcAvailable}; TZ ${env.timeZone}`);
  lines.push(`- Code: HEAD ${env.git.head ?? "unknown"}${env.git.dirty ? " (worktree dirty at run time)" : ""}; measured dist entry \`${path.relative(REPO_ROOT, DAEMON_DIST_ENTRY)}\``);
  lines.push(`- Matrix: sizes [${cfg.sizes}] × sessions [${cfg.sessions}], unique ${cfg.matrixFileBytes} B files, default content budget ${cfg.defaultBudgetBytesFromModule} B (${mib(cfg.defaultBudgetBytesFromModule)} MiB), metadata budget ${cfg.defaultMetadataBudgetBytesFromModule} B (${mib(cfg.defaultMetadataBudgetBytesFromModule)} MiB), repeats ${cfg.repeats} (heavy cells size×sessions ≥ ${cfg.heavyThreshold}: ${cfg.heavyRepeats}); lag monitor ${cfg.lagIntervalMs} ms.`);
  lines.push(`- Hard checks: ${results.summary.hardChecksPassed ? "PASS" : "FAIL"} (${results.checks.length} checks); expectation checks: ${results.summary.expectationChecks - results.summary.expectationFailures.length}/${results.summary.expectationChecks} matched.`);
  lines.push("");
  lines.push("## Matrix (100 / 1000 / 10000 files × 1 / 10 / 64 sessions, default 64 MiB content + 64 MiB metadata budgets)");
  lines.push("");
  lines.push("| files | sessions | reps | batch p50 (ms) | batch p95 (ms) | per-session p50 | per-session p95 | cold first p50 | heap peak max (MiB) | heap retained GC p50 (MiB) | store retained content (MiB) | metadata estimate (MiB) | accounted (MiB) | disk read attempts | evicted | uncovered | worst lag max (ms) | pooled lag p99 (ms) |");
  lines.push("|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const cell of results.results.matrix) {
    const s = cell.summary;
    lines.push(
      `| ${cell.size} | ${cell.sessions} | ${cell.repeats} | ${fmtNum(s.batchMs.p50)} | ${fmtNum(s.batchMs.p95)} | ${fmtNum(s.perSessionMs.p50)} | ${fmtNum(s.perSessionMs.p95)} | ${fmtNum(s.coldFirstSessionMs.p50)} | ${mib(s.heapPeakSampledBytes.max)} | ${s.heapRetainedGcDeltaBytes ? mib(s.heapRetainedGcDeltaBytes.p50) : "n/a"} | ${mib(s.storeRetainedBytes.max)} | ${mib(s.storeMetadataEstimatedBytes.max)} | ${mib(s.storeAccountedBytes.max)} | ${s.totalDiskReadAttempts.max} | ${s.evictedSnapshotCount.max} | ${s.totalUncoveredCount.max} | ${fmtNum(s.lag.worstSampleMaxMs)} | ${fmtNum(s.lag.pooledTicks.p99)} |`
    );
  }
  lines.push("");
  lines.push(`Lag-monitor self-test: idle p50 ${results.lagMonitorSelfTest.idle.p50Ms} ms / max ${results.lagMonitorSelfTest.idle.maxMs} ms (OS timer-resolution floor); deliberate ${results.lagMonitorSelfTest.busyWaitMs} ms busy-wait -> max lag ${results.lagMonitorSelfTest.busy.maxMs} ms (detected=${results.lagMonitorSelfTest.detected}).`);
  lines.push("");

  const timedCells = results.results.matrix.filter((c) => c.summary?.stageTiming);
  if (timedCells.length > 0) {
    lines.push("## Stage-timing breakdown (p50 ms; worker columns are cumulative across concurrent workers)");
    lines.push("");
    lines.push("| cell | phase | total | walk | reserve | prepare | lstat(cum) | realpath(cum) | read+hash(cum) | budgetExceedRead(cum) | commit(cum) | coverage | negHits | skippedReads |");
    lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const cell of timedCells) {
      for (const [phase, st] of [
        ["cold", cell.summary.stageTiming.cold],
        ["warm", cell.summary.stageTiming.warm],
      ]) {
        if (!st) continue;
        lines.push(
          `| ${cell.size}×${cell.sessions} | ${phase} | ${fmtNum(st.totalMs.p50)} | ${fmtNum(st.walkMs.p50)} | ${fmtNum(st.metadataReserveMs.p50)} | ${fmtNum(st.prepareTotalMs.p50)} | ${fmtNum(st.workerLstatCumMs.p50)} | ${fmtNum(st.workerRealpathCumMs.p50)} | ${fmtNum(st.workerReadAndHashCumMs.p50)} | ${fmtNum(st.workerBudgetExceededReadCumMs.p50)} | ${fmtNum(st.workerCommitCumMs.p50)} | ${fmtNum(st.coverageMs.p50, 2)} | ${st.sampleCounters.negativeCacheHits} | ${st.sampleCounters.budgetExceededSkippedReads} |`
        );
      }
    }
    lines.push("");
  }

  lines.push("## Budget transparency / small-budget scenario");
  lines.push("");
  for (const sample of results.results.budgetSkip) {
    const c = sample.coverage.first;
    lines.push(
      `- sample ${sample.repeat}: captured ${c.capturedFileCount} files / ${c.capturedBytes} B; uncovered ${c.totalUncoveredCount} listed ${c.listedUncoveredCount} (${JSON.stringify(c.uncoveredReasonCountsListed)}); ignored dirs ${JSON.stringify(c.ignoredDirectories)}; retained ${sample.storeStats.retainedBytes}/${sample.storeStats.maxTotalBytes} B; complete=${c.complete}`
    );
  }
  lines.push("");
  lines.push("## Identical-content dedup probe");
  lines.push("");
  for (const sample of results.results.dedup) {
    const c = sample.coverage.first;
    lines.push(`- sample ${sample.repeat}: captured ${c.capturedFileCount} files (logical capturedBytes ${c.capturedBytes} B, readFromDisk ${c.readFromDiskCount}) → retained ${sample.storeStats.retainedBytes} B in ${sample.storeStats.blobCount} blob(s), complete=${c.complete}`);
  }
  lines.push("");
  if (results.results.watchSetChange.length > 0) {
    lines.push("## Watch-set-change probe (10000 files, default 64 MiB budget)");
    lines.push("");
    lines.push("| repeat | step | watch | ms | captured | uncovered | reused | read | totalHits | totalReads | evictedSnapshots | evictedBlobs | retained (MiB) |");
    lines.push("|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const rep of results.results.watchSetChange) {
      for (const step of rep.steps) {
        lines.push(
          `| ${rep.repeat} | ${step.step} | ${step.watchLabel} | ${fmtNum(step.ms)} | ${step.coverage.capturedFileCount} | ${step.coverage.totalUncoveredCount} | ${step.coverage.reusedFromCacheCount} | ${step.coverage.readFromDiskCount} | ${step.store.totalCacheHits} | ${step.store.totalDiskReads} | ${step.store.evictedSnapshotCount} | ${step.store.totalEvictedBlobs} | ${mib(step.store.retainedBytes)} |`
        );
      }
    }
    lines.push("");
  }
  const expFailures = results.expectations.filter((e) => !e.ok);
  lines.push("## Checks");
  lines.push("");
  for (const c of results.checks) lines.push(`- [${c.ok ? "PASS" : "FAIL"}] (hard) ${c.id}`);
  for (const e of results.expectations) lines.push(`- [${e.ok ? "PASS" : "MISMATCH"}] (expectation) ${e.id}${e.ok ? "" : ` — ${e.mismatchCount} mismatch(es)`}`);
  if (expFailures.length > 0) {
    lines.push("");
    lines.push("### Expectation mismatches (first 20)");
    for (const e of expFailures) for (const m of e.mismatches.slice(0, 20)) lines.push(`- ${e.id}: ${JSON.stringify(m)}`);
  }
  lines.push("");
  lines.push(`Full raw data (per-tick lag/heap series, per-session records, full coverage for the small-budget scenario): \`${results.outputArtifacts?.jsonPath ?? "<json>"}\` (sha256 ${results.outputArtifacts?.jsonSha256 ?? "n/a"}).`);
  lines.push("");
  return lines.join("\n");
}

const exitCode = await main();
process.exitCode = exitCode;
