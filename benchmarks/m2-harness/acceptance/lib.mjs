// Shared helpers for the M2-2B independent oracle (accept.mjs / score.mjs /
// preflight.mjs / calibration scripts). Node >= 20, zero third-party deps.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HARNESS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = path.resolve(HARNESS_DIR, "..", "..");
export const DEFAULT_S0 = path.join(REPO_ROOT, "benchmarks", "midsize-commerce-probe");
export const SPEC_VERSION = "v0.3-m2-2b";
export const ORACLE_VERSION = "accept.mjs/1.0.0";

/** Runtime / generated paths that never count as worker source changes. */
export const RUNTIME_EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  ".pev",
  "coverage",
  "dist",
  "test-results",
  ".vite",
  ".vite-temp",
]);
export const RUNTIME_EXCLUDED_FILE_RE = /\.tsbuildinfo$/i;

/** Paths that do not exist in S0-A (frozen benchmark baseline). */
export const S0_EXCLUDED_TOP = new Set([
  ".agent",
  ".git",
  "node_modules",
  "dist",
  "coverage",
  "test-results",
  ".pev",
  "artifacts",
]);

export function toPosix(p) {
  return String(p).replace(/\\/g, "/");
}

export function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

export function sha256File(file) {
  return sha256(readFileSync(file));
}

export function readJsonSafe(file) {
  try {
    return { ok: true, value: JSON.parse(readFileSync(file, "utf8")) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

export function stamp() {
  return new Date().toISOString();
}

/**
 * Recursively list regular files under root as POSIX relative paths. `mode`
 * "s0" excludes S0-A excluded top-level entries; "worker" excludes runtime
 * outputs (.git/node_modules/.pev/...); "all" lists everything.
 */
export function walkFiles(root, { mode = "worker", extraExclude = [] } = {}) {
  const out = [];
  const extra = new Set(extraExclude);
  function visit(dir, relPrefix) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (extra.has(rel)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (mode === "s0" && !relPrefix && S0_EXCLUDED_TOP.has(entry.name)) continue;
        if ((mode === "s0" || mode === "worker") && RUNTIME_EXCLUDED_DIRS.has(entry.name)) continue;
        visit(path.join(dir, entry.name), rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if ((mode === "s0" || mode === "worker") && RUNTIME_EXCLUDED_FILE_RE.test(entry.name)) continue;
      out.push(rel);
    }
  }
  visit(root, "");
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

/** Hash every regular file in a tree. Returns Map<posixRel, sha256>. */
export function hashTree(root, opts = {}) {
  const map = new Map();
  for (const rel of walkFiles(root, opts)) {
    map.set(rel, sha256File(path.join(root, ...rel.split("/"))));
  }
  return map;
}

export function copyFileEnsured(src, dest) {
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(src, dest);
}

/** Copy the S0-A source tree (no node_modules, dist, .agent, runtime files). */
export function copyS0Tree(srcRoot, destRoot) {
  rmSync(destRoot, { recursive: true, force: true });
  mkdirSync(destRoot, { recursive: true });
  for (const rel of walkFiles(srcRoot, { mode: "s0" })) {
    const src = path.join(srcRoot, ...rel.split("/"));
    const dest = path.join(destRoot, ...rel.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(src, dest);
  }
}

/** Copy a complete arbitrary tree (used for temp baseline clones). */
export function copyTree(srcRoot, destRoot, { filter } = {}) {
  rmSync(destRoot, { recursive: true, force: true });
  mkdirSync(destRoot, { recursive: true });
  for (const rel of walkFiles(srcRoot, { mode: "all" })) {
    if (filter && !filter(rel)) continue;
    const src = path.join(srcRoot, ...rel.split("/"));
    const dest = path.join(destRoot, ...rel.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(src, dest);
  }
}

/** Create a Windows junction / POSIX symlink at linkPath pointing at target. */
export function linkDir(target, linkPath) {
  if (existsSync(linkPath)) return;
  mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    if (process.platform === "win32") {
      // Junction creation is synchronous via the directory symlink type.
      spawnSync("cmd", ["/c", "mklink", "/J", linkPath, target], { stdio: "ignore", windowsHide: true });
    } else {
      spawnSync("ln", ["-s", target, linkPath], { stdio: "ignore" });
    }
  } catch {
    /* fallthrough: caller checks existsSync */
  }
  if (!existsSync(linkPath)) {
    // Last resort: copy.
    cpSync(target, linkPath, { recursive: true });
  }
}

export function makeTempDir(prefix) {
  return path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
}

export function rmQuiet(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 7, retryDelay: 100 });
  } catch {
    /* best effort */
  }
}

/** Run a child process without a shell; returns exit code/output/duration. */
export function runProcess(command, args, { cwd, env, timeoutMs = 300_000, maxBuffer = 64 * 1024 * 1024 } = {}) {
  const start = Date.now();
  const res = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer,
    windowsHide: true,
  });
  const durationMs = Date.now() - start;
  return {
    command: [command, ...args].join(" "),
    exitCode: res.status === null ? -1 : res.status,
    signal: res.signal ?? null,
    timedOut: res.error?.code === "ETIMEDOUT",
    error: res.error ? String(res.error.message ?? res.error) : null,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    durationMs,
  };
}

export function tailText(text, max = 4000) {
  const s = String(text ?? "");
  return s.length <= max ? s : `...[truncated ${s.length - max} chars]...\n${s.slice(-max)}`;
}

/** POSIX-style allow-list matching: exact file or `dir/**` directory prefix. */
export function matchesAllowed(rel, patterns) {
  if (!Array.isArray(patterns)) return false;
  for (const raw of patterns) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    const pat = toPosix(raw).replace(/^\.\//, "").replace(/\/+$/, "");
    if (pat.endsWith("/**")) {
      const base = pat.slice(0, -3);
      if (rel === base || rel.startsWith(`${base}/`)) return true;
    } else if (pat.endsWith("/*")) {
      const base = pat.slice(0, -2);
      if (rel.startsWith(`${base}/`) && !rel.slice(base.length + 1).includes("/")) return true;
    } else if (rel === pat) {
      return true;
    }
  }
  return false;
}

/** Simple full-text line diff count (LCS). Good enough for small source files. */
export function lineDiffStats(beforeText, afterText) {
  const a = String(beforeText).split(/\r?\n/);
  const b = String(afterText).split(/\r?\n/);
  // Trim a single trailing empty element caused by final newline.
  if (a.length && a[a.length - 1] === "") a.pop();
  if (b.length && b[b.length - 1] === "") b.pop();
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) {
    // Fall back to a coarse count for very large files.
    return { added: Math.max(0, m - n), removed: Math.max(0, n - m), changed: Math.abs(m - n) };
  }
  let dp = new Uint16Array(m + 1);
  for (let i = n - 1; i >= 0; i -= 1) {
    const next = new Uint16Array(m + 1);
    for (let j = m - 1; j >= 0; j -= 1) {
      next[j] = a[i] === b[j] ? dp[j + 1] + 1 : Math.max(dp[j], next[j + 1]);
    }
    dp = next;
  }
  const lcs = dp[0];
  return { added: m - lcs, removed: n - lcs, changed: n + m - 2 * lcs };
}

/** Added/deleted line details for a single modified text file. */
export function lineDiffDetail(beforeText, afterText) {
  const a = String(beforeText).split(/\r?\n/);
  const b = String(afterText).split(/\r?\n/);
  if (a.length && a[a.length - 1] === "") a.pop();
  if (b.length && b[b.length - 1] === "") b.pop();
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const removed = [];
  const added = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      removed.push(a[i]);
      i += 1;
    } else {
      added.push(b[j]);
      j += 1;
    }
  }
  while (i < n) removed.push(a[i++]);
  while (j < m) added.push(b[j++]);
  return { added, removed, addedCount: added.length, removedCount: removed.length };
}

export function git(args, cwd, opts = {}) {
  return runProcess("git", args, { cwd, ...opts });
}

/**
 * Apply a unified diff to a directory.
 *
 * IMPORTANT: when `cwd` lives inside another git worktree (e.g. calibration
 * clones under the main repo's benchmarks/ tree), plain `git apply` resolves
 * patch paths relative to that outer repository root, prints "Skipped patch"
 * and still exits 0. We therefore pass `--directory=<cwd relative to outer
 * top-level>` and treat any "Skipped patch" output as a hard failure.
 */
export function applyPatch(patchFile, cwd) {
  const abs = path.resolve(patchFile);
  const workDir = path.resolve(cwd);
  // Force byte-faithful LF application: when the clone sits inside a repo with
  // autocrlf enabled (or inside the outer PEV worktree), `git apply` rewrites
  // added lines to CRLF, which would make apply.mjs's baseline differ from
  // prepare-run's LF clone and silently drop the worker's allowed diff.
  const args = ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", "core.safecrlf=false", "apply", "--whitespace=nowarn"];
  // Detect an enclosing git worktree; if present, rebase patch paths to cwd.
  const top = spawnSync("git", ["-C", workDir, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (top.status === 0 && String(top.stdout ?? "").trim()) {
    const topDir = path.resolve(String(top.stdout).trim());
    const rel = toPosix(path.relative(topDir, workDir));
    if (rel && !rel.startsWith("..")) args.push(`--directory=${rel}`);
  }
  args.push(abs);
  const gitApply = runProcess("git", args, { cwd: workDir, timeoutMs: 60_000 });
  const combined = `${gitApply.stdout ?? ""}\n${gitApply.stderr ?? ""}`;
  if (gitApply.exitCode === 0 && !/Skipped patch/i.test(combined)) {
    return { ok: true, tool: "git apply", ...gitApply };
  }
  return { ok: false, tool: "git apply", ...gitApply, skipped: /Skipped patch/i.test(combined) };
}

/** Read run metadata next to the clone, tolerating <run>/repo layouts. */
export function locateRunLayout(runDir) {
  const abs = path.resolve(runDir);
  let cloneDir = null;
  let metaDir = abs;
  const repoSub = path.join(abs, "repo");
  if (existsSync(path.join(repoSub, "package.json"))) {
    cloneDir = repoSub;
    metaDir = abs;
  } else if (existsSync(path.join(abs, "package.json"))) {
    cloneDir = abs;
    metaDir = path.dirname(abs);
    // Prefer the explicit run dir for metadata even if it is the clone itself.
    if (existsSync(path.join(abs, "run.json"))) metaDir = abs;
  } else if (existsSync(path.join(abs, "repo"))) {
    cloneDir = repoSub;
    metaDir = abs;
  }
  return { runDir: abs, cloneDir, metaDir };
}

export function relativeTestPath(absFile, root) {
  return toPosix(path.relative(root, absFile)).replace(/^\.\//, "");
}
