#!/usr/bin/env node
/**
 * prepare-run.mjs — build a clean, runnable task-start snapshot (worker clone)
 * for T1..T6 and Arm A / Arm B from the frozen S0 benchmark tree.
 *
 * Usage:
 *   node benchmarks/m2-harness/prepare-run.mjs --task T2 --arm A \
 *        --run-dir benchmarks/m2-results/.../T2-A-01
 *   node benchmarks/m2-harness/prepare-run.mjs --task T3 --arm A \
 *        --out-dir C:\temp\clone-T3
 *   node benchmarks/m2-harness/prepare-run.mjs --verify-s0
 *   node benchmarks/m2-harness/prepare-run.mjs --emit-snapshot
 *
 * What it does (per docs/v0.3-m2-benchmark-spec.md §1.3):
 *   1. copies S0-A (S0 without `.agent/**`, node_modules, dist, runtime files)
 *      from `--s0` (default benchmarks/midsize-commerce-probe) into the clone;
 *   2. initialises a fresh git repository with ONE initial commit. For T2/T5/T6
 *      the setup patch (D2/R5/D6) is applied before the commit, i.e. it is the
 *      starting state. T1/T3 start from plain S0. T4's commit is S0 and the
 *      R4 patch stays as an UNSTAGED working-tree diff, then T4 evidence is
 *      installed (`T4-evidence/install-evidence.mjs --clone <clone>`);
 *   3. (Arm B only) copies `.agent/skill/**` from the S0 benchmark tree and
 *      calls `overlays/arm-b/apply.mjs --clone <clone> --s0 <s0> --pev-commit
 *      <sha>`; `.agent/**` and overlay files stay untracked (not in the commit);
 *   4. makes the clone runnable by linking (or copying) the frozen S0
 *      node_modules (`--node-modules junction|copy|none`, default junction);
 *   5. writes machine-readable metadata OUTSIDE the clone:
 *        --run-dir <runDir>  -> clone at <runDir>/repo, meta at
 *                               <runDir>/prepare.json, hashes at
 *                               <runDir>/hashes.json (never inside repo/)
 *        --out-dir <clone>   -> meta at <clone>.prepare.json /
 *                               <clone>.hashes.json, or --meta/--hashes paths
 *   6. prints a summary (use --json for JSON only; default prints human lines
 *      and a final `RESULT <json>` line).
 *
 * This script never copies hidden tests, reference patches or harness files
 * into the clone, and never writes worker-run files (run.json, transcript,
 * prompt.json, usage.json, timing.json, bench-report.json). Those belong to the
 * experiment runner / accept.mjs.
 *
 * Exit codes: 0 ok, 1 failure, 2 usage error.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  DEFAULT_S0_DIR,
  HARNESS_DIR,
  REPO_ROOT,
  buildS0Manifest,
  copyS0,
  copyTree,
  emitS0Snapshot,
  sha256File,
  sha256Text,
  toPosix,
  verifyS0Dir,
  writeJson,
} from "./lib/s0.mjs";

const TASKS_DIR = path.join(HARNESS_DIR, "tasks");
const PATCH_DIR = path.join(HARNESS_DIR, "patches");
const EVIDENCE_DIR = path.join(HARNESS_DIR, "T4-evidence");
const OVERLAY_DIR = path.join(HARNESS_DIR, "overlays", "arm-b");

const HELP = `prepare-run.mjs — build task-start snapshots for M2-2B

Usage:
  node benchmarks/m2-harness/prepare-run.mjs --task <T1..T6> --arm A|B (--run-dir <dir> | --out-dir <cloneDir>) [options]
  node benchmarks/m2-harness/prepare-run.mjs --verify-s0 [--s0 <dir>]
  node benchmarks/m2-harness/prepare-run.mjs --emit-snapshot [--s0 <dir>] [--snapshot-dir <dir>]

Options:
  --task <T1..T6>        task whose starting snapshot to build (required)
  --arm A|B              arm (default A). B adds .agent/skill + overlays/arm-b
  --run-dir <dir>        run directory; clone is written to <dir>/repo and
                         prepare.json / hashes.json next to it
  --out-dir <cloneDir>   write the clone directly here (mutually exclusive with --run-dir)
  --s0 <dir>             S0 benchmark dir (default benchmarks/midsize-commerce-probe)
  --force                allow replacing an existing non-empty clone directory
  --node-modules <mode>  junction (default) | copy | none
  --pev-commit <sha>     forwarded to overlays/arm-b/apply.mjs when Arm B
  --arm-b-mirror <dir>   Arm B only: pre-built mirror dir from overlays/arm-b/build-runtime-mirror.mjs
  --tarballs <dir>       Arm B only: local @pev/* tarball dir copied into .pev/pev-tarballs/
  --arm-b-node-modules <dir>  Arm B only: frozen node_modules dir with @pev/* installed
  --meta <file>          override prepare.json path
  --hashes <file>        override hashes.json path
  --skip-evidence        T4 only: do not install evidence bundles
  --json                 print only the JSON summary
  --verify-s0            verify --s0 against lib/s0-manifest.json and exit
  --emit-snapshot        write snapshots/S0.tar + snapshots/S0.manifest.json and exit
  --help                 show this help
`;

function parseArgs(argv) {
  const args = { _: [] };
  const flags = new Set(["force", "json", "help", "verify-s0", "emit-snapshot", "skip-evidence"]);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    if (flags.has(key)) {
      args[key] = true;
    } else {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(`Missing value for --${key}`);
      }
      args[key] = value;
      index += 1;
    }
  }
  return args;
}

class UsageError extends Error {}

function run(command, args, cwd, { allowFailure = false, env } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: env ?? process.env,
    shell: false,
  });
  const output = {
    status: result.status ?? (result.error ? 1 : 0),
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
    error: result.error ? String(result.error.message ?? result.error) : null,
  };
  if (output.status !== 0 && !allowFailure) {
    throw new Error(
      `Command failed (${output.status}): ${command} ${args.join(" ")}\n${output.stderr || output.stdout || output.error || ""}`
    );
  }
  return output;
}

function git(cloneDir, args, options) {
  return run("git", ["-C", cloneDir, ...args], REPO_ROOT, options);
}

function ensureSafeCloneTarget(cloneDir, s0Dir) {
  const resolvedClone = path.resolve(cloneDir);
  const resolvedS0 = path.resolve(s0Dir);
  if (resolvedClone === path.parse(resolvedClone).root) {
    throw new UsageError(`Refusing to use a filesystem root as clone dir: ${resolvedClone}`);
  }
  if (resolvedClone === resolvedS0 || resolvedS0.startsWith(resolvedClone + path.sep)) {
    throw new UsageError(`Refusing to replace ${resolvedClone}: it contains S0 (${resolvedS0})`);
  }
  if (resolvedClone === path.resolve(REPO_ROOT) || path.resolve(REPO_ROOT).startsWith(resolvedClone + path.sep)) {
    throw new UsageError(`Refusing to replace ${resolvedClone}: it contains the repository root`);
  }
  return resolvedClone;
}

function prepareCloneDir(cloneDir, { force }) {
  if (existsSync(cloneDir)) {
    const existing = readdirSync(cloneDir);
    if (existing.length > 0 && !force) {
      throw new UsageError(
        `Clone directory is not empty: ${cloneDir} (pass --force to replace it)`
      );
    }
    rmSync(cloneDir, { recursive: true, force: true });
  }
  mkdirSync(cloneDir, { recursive: true });
}

function initGit(cloneDir) {
  run("git", ["init", "-q", "-b", "main"], cloneDir, { allowFailure: true });
  // Older git may not support -b; fall back to plain init + symbolic-ref.
  if (!existsSync(path.join(cloneDir, ".git", "HEAD"))) {
    run("git", ["init", "-q"], cloneDir);
    run("git", ["symbolic-ref", "HEAD", "refs/heads/main"], cloneDir);
  }
  git(cloneDir, ["config", "core.autocrlf", "false"]);
  git(cloneDir, ["config", "core.eol", "lf"]);
  git(cloneDir, ["config", "user.email", "m2-harness@example.invalid"]);
  git(cloneDir, ["config", "user.name", "M2 Harness"]);
  git(cloneDir, ["config", "commit.gpgsign", "false"]);
  git(cloneDir, ["config", "advice.detachedHead", "false"]);
}

function commitAll(cloneDir, message) {
  git(cloneDir, ["add", "-A"]);
  git(cloneDir, ["commit", "-q", "-m", message]);
  return git(cloneDir, ["rev-parse", "HEAD"]).stdout;
}

function applyPatch(cloneDir, patchFile) {
  if (!existsSync(patchFile)) {
    throw new Error(`Patch not found: ${patchFile}`);
  }
  const check = git(cloneDir, ["apply", "--check", "--whitespace=nowarn", patchFile], {
    allowFailure: true,
  });
  if (check.status !== 0) {
    throw new Error(`Patch does not apply cleanly: ${patchFile}\n${check.stderr}`);
  }
  git(cloneDir, ["apply", "--whitespace=nowarn", patchFile]);
}

function listEvidenceFiles(cloneDir) {
  const dir = path.join(cloneDir, "artifacts", "evidence");
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .sort()
    .map((name) => {
      const abs = path.join(dir, name);
      const stat = statSync(abs);
      return {
        path: toPosix(path.relative(cloneDir, abs)),
        sha256: sha256File(abs),
        bytes: stat.size,
        mtimeMs: Math.round(stat.mtimeMs),
      };
    });
}

/** T4: install evidence bundles via the harness installer, or copy as fallback. */
function installT4Evidence(cloneDir) {
  const installer = path.join(EVIDENCE_DIR, "install-evidence.mjs");
  const bundles = [
    path.join(EVIDENCE_DIR, "bundles", "run-01.bundle.json"),
    path.join(EVIDENCE_DIR, "bundles", "run-02.bundle.json"),
  ];
  if (existsSync(installer)) {
    const result = run(process.execPath, [installer, "--clone", cloneDir], REPO_ROOT, {
      allowFailure: true,
    });
    if (result.status !== 0) {
      throw new Error(
        `T4 evidence installer failed (exit ${result.status}): ${result.stderr || result.stdout}`
      );
    }
    let parsed = null;
    const lastLine = result.stdout.split(/\r?\n/).filter(Boolean).pop();
    if (lastLine) {
      try {
        parsed = JSON.parse(lastLine);
      } catch {
        parsed = null;
      }
    }
    return {
      method: "T4-evidence/install-evidence.mjs",
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      parsed,
      bundles: listEvidenceFiles(cloneDir),
    };
  }
  // Fallback: copy bundles directly. mtimes are whatever the copy produces;
  // accept.mjs should then compare against the hashes recorded here.
  if (!bundles.every((file) => existsSync(file))) {
    throw new Error(
      `T4 evidence not available: ${installer} and ${bundles.join(", ")} are missing. ` +
        `Ask bench-eval to generate T4-evidence/, or pass --skip-evidence for a bare R4 clone.`
    );
  }
  const targetDir = path.join(cloneDir, "artifacts", "evidence");
  mkdirSync(targetDir, { recursive: true });
  for (const source of bundles) {
    copyFileSync(source, path.join(targetDir, path.basename(source)));
  }
  // If the layout document is available, honour source + bundle mtimes when
  // they can be parsed; otherwise keep the copy mtimes.
  const layoutPath = path.join(EVIDENCE_DIR, "layout.json");
  if (existsSync(layoutPath)) {
    try {
      applyLayoutMtimes(cloneDir, JSON.parse(readFileSync(layoutPath, "utf8")));
    } catch {
      // best-effort only in the fallback path
    }
  }
  return {
    method: "fallback-copy-bundles",
    status: 0,
    stdout: "",
    stderr: "",
    parsed: null,
    bundles: listEvidenceFiles(cloneDir),
  };
}

/** Best-effort mtime application for fallback T4 evidence installs. */
function applyLayoutMtimes(cloneDir, layout) {
  const entries = [];
  const push = (entry, fallbackPath) => {
    if (!entry || typeof entry !== "object") {
      return;
    }
    const rel = entry.path ?? entry.file ?? fallbackPath;
    const mtimeMs = entry.mtimeMs ?? entry.mtime;
    if (typeof rel === "string" && typeof mtimeMs === "number") {
      entries.push({ rel, mtimeMs });
    }
  };
  for (const container of [layout.files, layout.bundles, layout.evidence, layout.sourceFiles]) {
    if (Array.isArray(container)) {
      for (const entry of container) {
        push(entry);
      }
    } else if (container && typeof container === "object") {
      for (const [key, value] of Object.entries(container)) {
        if (typeof value === "number") {
          entries.push({ rel: key, mtimeMs: value });
        } else {
          push(value, key);
        }
      }
    }
  }
  for (const { rel, mtimeMs } of entries) {
    const normalized = toPosix(rel);
    const target = normalized.includes("artifacts/evidence/")
      ? path.join(cloneDir, normalized)
      : path.join(cloneDir, normalized.startsWith("server/") || normalized.startsWith("src/") || normalized.startsWith("shared/") || normalized.startsWith("test/") || normalized.startsWith("contracts/")
          ? normalized
          : path.join("artifacts", "evidence", path.basename(normalized)));
    if (existsSync(target)) {
      const mtime = new Date(mtimeMs);
      utimesSync(target, mtime, mtime);
    }
  }
}

/** Arm B: copy `.agent/skill` from S0 and invoke the overlay apply script. */
function applyArmB(cloneDir, s0Dir, { pevCommit, tarballsDir }) {
  const skillSource = path.join(s0Dir, ".agent");
  const agentResult = { copied: false, files: [], source: skillSource };
  if (existsSync(skillSource)) {
    copyTree(skillSource, path.join(cloneDir, ".agent"));
    agentResult.copied = true;
    agentResult.files = readdirSync(path.join(cloneDir, ".agent", "skill")).sort().map((name) => `.agent/skill/${name}`);
  } else {
    throw new Error(`Arm B requires .agent/skill in the S0 tree: ${skillSource} is missing`);
  }

  let cloneTarballsDir = null;
  const copiedTarballs = [];
  if (tarballsDir) {
    if (!existsSync(tarballsDir)) {
      throw new Error(`Arm B tarballs directory not found: ${tarballsDir}`);
    }
    cloneTarballsDir = path.join(cloneDir, ".pev", "pev-tarballs");
    mkdirSync(cloneTarballsDir, { recursive: true });
    for (const name of readdirSync(tarballsDir).sort()) {
      if (!name.endsWith(".tgz")) continue;
      copyFileSync(path.join(tarballsDir, name), path.join(cloneTarballsDir, name));
      copiedTarballs.push(name);
    }
  }

  const applyScript = path.join(OVERLAY_DIR, "apply.mjs");
  let overlay;
  if (existsSync(applyScript)) {
    const args = [applyScript, "--clone", cloneDir, "--s0", s0Dir];
    if (pevCommit) {
      args.push("--pev-commit", pevCommit);
    }
    if (cloneTarballsDir && copiedTarballs.length > 0) {
      args.push("--tarballs", cloneTarballsDir);
    }
    const result = run(process.execPath, args, REPO_ROOT, { allowFailure: true });
    let parsed = null;
    const lines = result.stdout.split(/\r?\n/).filter(Boolean);
    for (let index = lines.length - 1; index >= 0 && parsed === null; index -= 1) {
      try {
        parsed = JSON.parse(lines[index]);
      } catch {
        // keep scanning upward
      }
    }
    if (result.status !== 0) {
      throw new Error(
        `Arm B overlay apply.mjs failed (exit ${result.status}): ${result.stderr || result.stdout}`
      );
    }
    // apply.mjs writes a machine-readable marker; prefer it over stdout parsing.
    let marker = null;
    const markerPath = path.join(cloneDir, ".pev-overlay-arm-b.json");
    if (existsSync(markerPath)) {
      try {
        marker = JSON.parse(readFileSync(markerPath, "utf8"));
      } catch {
        marker = null;
      }
    }
    overlay = {
      method: "overlays/arm-b/apply.mjs",
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      parsed: marker ?? parsed,
      marker: marker
        ? {
            format: marker.format ?? null,
            pevCommit: marker.pevCommit ?? null,
            filesModified: marker.filesModified ?? [],
            tarballsAvailable: marker.tarballsAvailable ?? null,
            needsInstall: marker.needsInstall ?? null,
          }
        : null,
      needsInstall: marker?.needsInstall ?? parsed?.needsInstall ?? null,
      tarballsAvailable: marker?.tarballsAvailable ?? null,
    };
  } else {
    // Fallback for an overlay that is just a set of replacement files:
    // copy `overlays/arm-b/files/**` (or top-level non-doc files) over the clone.
    const filesDir = path.join(OVERLAY_DIR, "files");
    const copied = [];
    if (existsSync(filesDir)) {
      copyTree(filesDir, cloneDir);
      copied.push(...walkRelative(filesDir));
    } else if (existsSync(OVERLAY_DIR)) {
      for (const entry of readdirSync(OVERLAY_DIR, { withFileTypes: true })) {
        if (!entry.isFile()) {
          continue;
        }
        if (
          entry.name === "apply.mjs" ||
          entry.name.endsWith(".md") ||
          entry.name.endsWith(".json")
        ) {
          continue;
        }
        copyFileSync(path.join(OVERLAY_DIR, entry.name), path.join(cloneDir, entry.name));
        copied.push(entry.name);
      }
    }
    if (copied.length === 0) {
      throw new Error(
        `Arm B overlay not available: ${applyScript} is missing and no overlay files were found in ${OVERLAY_DIR}`
      );
    }
    overlay = {
      method: "fallback-file-copy",
      status: 0,
      stdout: "",
      stderr: "",
      parsed: null,
      needsInstall: null,
      copied,
    };
  }
  return { agent: agentResult, overlay };
}

function walkRelative(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRelative(abs, base, out);
    } else if (entry.isFile()) {
      out.push(toPosix(path.relative(base, abs)));
    }
  }
  return out;
}

function setupNodeModules(cloneDir, s0Dir, mode, { sourceOverride = null } = {}) {
  if (mode === "none") {
    return { mode: "none", target: null, source: null };
  }
  const source = sourceOverride ? path.resolve(sourceOverride) : path.join(s0Dir, "node_modules");
  if (!existsSync(source)) {
    return { mode: "missing", target: null, source, warning: `node_modules source not found at ${source}` };
  }
  const target = path.join(cloneDir, "node_modules");
  if (existsSync(target)) {
    if (sourceOverride) {
      let currentReal = null;
      try {
        currentReal = realpathSync(target);
      } catch {
        currentReal = null;
      }
      const desiredReal = realpathSync(source);
      if (currentReal && currentReal.toLowerCase() === desiredReal.toLowerCase()) {
        return { mode: "existing", target, source };
      }
      // Replace stale S0 node_modules (e.g. linked by T4 install-evidence.mjs before Arm B overlay)
      // without ever traversing through a symlink/junction into S0.
      const st = lstatSync(target);
      if (st.isSymbolicLink()) {
        try {
          unlinkSync(target);
        } catch {
          rmdirSync(target);
        }
      } else {
        rmSync(target, { recursive: true, force: true });
      }
    } else {
      return { mode: "existing", target, source };
    }
  }
  if (mode === "copy") {
    try {
      cpSync(source, target, { recursive: true, verbatimSymlinks: true });
      return { mode: "copy", target, source };
    } catch (error) {
      // Fall through to a junction rather than failing the whole preparation.
      console.warn(`[prepare-run] node_modules copy failed (${error instanceof Error ? error.message : String(error)}); falling back to junction`);
    }
  }
  const linkType = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(realpathSync(source), target, linkType);
  return { mode: mode === "copy" ? "junction(fallback)" : "junction", target, source };
}

function hashClone(cloneDir, s0FileList, agentFiles) {
  const files = {};
  for (const rel of s0FileList) {
    const abs = path.join(cloneDir, rel);
    if (existsSync(abs)) {
      files[rel] = sha256File(abs);
    }
  }
  const agent = {};
  for (const rel of agentFiles ?? []) {
    const abs = path.join(cloneDir, rel);
    if (existsSync(abs)) {
      agent[rel] = sha256File(abs);
    }
  }
  return { files, agent };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`prepare-run: ${error.message}`);
    console.error(HELP);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    console.log(HELP);
    return;
  }
  const s0Dir = path.resolve(args.s0 ?? DEFAULT_S0_DIR);
  if (!existsSync(path.join(s0Dir, "package.json")) || !existsSync(path.join(s0Dir, "filecount.json"))) {
    console.error(`prepare-run: --s0 does not look like the S0 benchmark tree: ${s0Dir}`);
    process.exitCode = 2;
    return;
  }

  if (args["verify-s0"]) {
    const manifestPath = path.join(HARNESS_DIR, "lib", "s0-manifest.json");
    if (!existsSync(manifestPath)) {
      console.error(`prepare-run: ${manifestPath} is missing; run lib/build-tasks.mjs first`);
      process.exitCode = 1;
      return;
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const result = verifyS0Dir(s0Dir, manifest);
    const output = { s0Dir, manifest: manifestPath, ...result };
    if (args.json) {
      console.log(JSON.stringify(output, null, 2));
    } else {
      console.log(`[prepare-run] verify S0 (${s0Dir}): ${result.ok ? "OK" : "FAILED"} (files=${manifest.fileCount}, missing=${result.missing.length}, changed=${result.changed.length}, extra=${result.extra.length})`);
      for (const rel of result.missing) console.log(`  missing: ${rel}`);
      for (const rel of result.changed) console.log(`  changed: ${rel}`);
      for (const rel of result.extra) console.log(`  extra: ${rel}`);
    }
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (args["emit-snapshot"]) {
    const result = emitS0Snapshot({
      s0Dir,
      snapshotDir: args["snapshot-dir"] ? path.resolve(args["snapshot-dir"]) : path.join(HARNESS_DIR, "snapshots"),
    });
    console.log(
      `[prepare-run] S0 snapshot: ${result.tarPath} (${result.manifest.tar.bytes} bytes, ${result.manifest.tar.entries} files, sha256=${result.manifest.tar.sha256.slice(0, 16)}…) + ${result.manifestPath}`
    );
    return;
  }

  // ---- prepare a task-start clone -----------------------------------------
  try {
    const taskId = args.task;
    if (!taskId) {
      throw new UsageError("--task T1..T6 is required (or use --verify-s0 / --emit-snapshot / --help)");
    }
    const taskFile = path.join(TASKS_DIR, `${taskId}.json`);
    if (!existsSync(taskFile)) {
      throw new UsageError(`Unknown task "${taskId}": ${taskFile} not found`);
    }
    const task = JSON.parse(readFileSync(taskFile, "utf8"));
    const arm = String(args.arm ?? "A").toUpperCase();
    if (arm !== "A" && arm !== "B") {
      throw new UsageError(`--arm must be A or B (got ${args.arm})`);
    }
    if (
      arm === "A" &&
      (args["arm-b-mirror"] || args.tarballs || args["arm-b-node-modules"])
    ) {
      throw new UsageError(
        "--arm-b-mirror / --tarballs / --arm-b-node-modules are strictly forbidden for --arm A."
      );
    }
    if (args["run-dir"] && args["out-dir"]) {
      throw new UsageError("Use either --run-dir or --out-dir, not both");
    }
    if (!args["run-dir"] && !args["out-dir"]) {
      throw new UsageError("One of --run-dir <dir> or --out-dir <cloneDir> is required");
    }

    const runDir = args["run-dir"] ? path.resolve(args["run-dir"]) : null;
    const cloneDir = runDir ? path.join(runDir, "repo") : path.resolve(args["out-dir"]);
    ensureSafeCloneTarget(cloneDir, s0Dir);
    const metaPath = args.meta
      ? path.resolve(args.meta)
      : runDir
        ? path.join(runDir, "prepare.json")
        : `${cloneDir}.prepare.json`;
    const hashesPath = args.hashes
      ? path.resolve(args.hashes)
      : runDir
        ? path.join(runDir, "hashes.json")
        : `${cloneDir}.hashes.json`;
    if (runDir) {
      mkdirSync(runDir, { recursive: true });
    }
    prepareCloneDir(cloneDir, { force: Boolean(args.force) });

    const manifest = JSON.parse(readFileSync(path.join(HARNESS_DIR, "lib", "s0-manifest.json"), "utf8"));
    const s0FileList = Object.keys(manifest.files).sort();
    copyS0(s0Dir, cloneDir, { manifest });
    initGit(cloneDir);

    const applied = { setupPatch: null, referencePatch: null };
    let commit;
    let evidence = null;
    let skippedEvidence = false;

    if (task.setupState === "unstaged") {
      // T4: commit S0, then leave the setup patch (R4) as an unstaged diff.
      commit = commitAll(cloneDir, "Initial task snapshot");
      const patchName = task.setupPatch;
      if (!patchName) {
        throw new Error(`${taskId}: unstaged setup state requires setupPatch`);
      }
      const patchFile = path.join(PATCH_DIR, `${patchName}.patch`);
      applyPatch(cloneDir, patchFile);
      applied.setupPatch = { name: patchName, path: `patches/${patchName}.patch`, applied: "unstaged", sha256: sha256File(patchFile) };
      if (args["skip-evidence"]) {
        skippedEvidence = true;
      } else {
        evidence = installT4Evidence(cloneDir);
      }
    } else {
      if (task.setupPatch) {
        const patchFile = path.join(PATCH_DIR, `${task.setupPatch}.patch`);
        applyPatch(cloneDir, patchFile);
        applied.setupPatch = { name: task.setupPatch, path: `patches/${task.setupPatch}.patch`, applied: "committed", sha256: sha256File(patchFile) };
      }
      commit = commitAll(cloneDir, "Initial task snapshot");
    }

    let armB = null;
    let armBMirrorMeta = null;
    let armBNodeModulesOverride = args["arm-b-node-modules"]
      ? path.resolve(args["arm-b-node-modules"])
      : null;
    if (arm === "B") {
      let resolvedTarballsDir = args.tarballs ? path.resolve(args.tarballs) : null;
      let resolvedPevCommit = args["pev-commit"];
      if (args["arm-b-mirror"]) {
        const mirrorDir = path.resolve(args["arm-b-mirror"]);
        const manifestFile = path.join(mirrorDir, "mirror-manifest.json");
        if (!existsSync(manifestFile)) {
          throw new Error(
            `Arm B mirror manifest missing at ${manifestFile}. Run overlays/arm-b/build-runtime-mirror.mjs first.`
          );
        }
        const mirrorManifest = JSON.parse(readFileSync(manifestFile, "utf8"));
        if (mirrorManifest.format !== "pev.m2.arm-b-runtime-mirror") {
          throw new Error(`Invalid Arm B mirror manifest format at ${manifestFile}`);
        }
        if (!resolvedTarballsDir) {
          resolvedTarballsDir = path.resolve(mirrorDir, "tarballs");
        }
        if (!armBNodeModulesOverride) {
          armBNodeModulesOverride = path.resolve(mirrorDir, "workspace", "node_modules");
        }
        if (!resolvedPevCommit && mirrorManifest.pevCommit) {
          resolvedPevCommit = mirrorManifest.pevCommit;
        }
        armBMirrorMeta = {
          mirrorDir: toPosix(mirrorDir),
          manifestPath: toPosix(manifestFile),
          pevCommit: mirrorManifest.pevCommit ?? null,
          binDir: toPosix(path.resolve(mirrorDir, "bin")),
        };
      }
      armB = applyArmB(cloneDir, s0Dir, {
        pevCommit: resolvedPevCommit,
        tarballsDir: resolvedTarballsDir,
      });
    }

    const nodeModules = setupNodeModules(
      cloneDir,
      s0Dir,
      args["node-modules"] ?? "junction",
      { sourceOverride: arm === "B" ? armBNodeModulesOverride : null }
    );

    const head = git(cloneDir, ["rev-parse", "HEAD"]).stdout;
    const statusRaw = git(cloneDir, ["status", "--porcelain"]).stdout;
    const gitStatus = statusRaw ? statusRaw.split(/\r?\n/).filter(Boolean) : [];
    const commitCount = Number(git(cloneDir, ["rev-list", "--count", "HEAD"]).stdout);
    const s0AgentFiles = Object.keys(manifest.agentSkill?.files ?? {});
    const hashes = hashClone(cloneDir, s0FileList, s0AgentFiles);
    const untrackedOrChanged = s0FileList.filter((rel) => hashes.files[rel] !== manifest.files[rel].sha256);

    const hashesDoc = {
      taskId,
      arm,
      baseSnapshot: "S0",
      commit: head,
      s0FileCount: s0FileList.length,
      generatedBy: "benchmarks/m2-harness/prepare-run.mjs",
      files: hashes.files,
      agentSkill: hashes.agent,
      changedTrackedSinceS0: untrackedOrChanged,
      gitStatus,
      evidence: evidence?.bundles ?? [],
      armB: armB
        ? {
            agentFiles: armB.agent.files,
            overlayMethod: armB.overlay.method,
            overlayNeedsInstall: armB.overlay.needsInstall ?? null,
          }
        : null,
    };
    writeJson(hashesPath, hashesDoc);

    const meta = {
      taskId,
      title: task.title,
      arm,
      baseSnapshot: "S0",
      s0Dir,
      s0GitCommit: manifest.s0GitCommit,
      s0Manifest: "lib/s0-manifest.json",
      promptHash: task.promptHash,
      hiddenTestHashes: task.hiddenTestHashes,
      allowedPaths: task.allowedPaths,
      primaryFocusFiles: task.primaryFocusFiles,
      setupPatch: task.setupPatch,
      setupState: task.setupState,
      appliedPatches: applied,
      cloneDir,
      runDir,
      commit,
      commitCount,
      gitStatus,
      changedTrackedSinceS0: untrackedOrChanged,
      evidence: evidence?.bundles?.length ? evidence : null,
      evidenceInstall: evidence
        ? { method: evidence.method, status: evidence.status, parsed: evidence.parsed, needsInstall: evidence.parsed?.needsInstall ?? null }
        : null,
      skippedEvidence,
      armB: armB
        ? {
            agent: armB.agent,
            mirror: armBMirrorMeta,
            overlay: {
              method: armB.overlay.method,
              status: armB.overlay.status,
              parsed: armB.overlay.parsed,
              needsInstall: armB.overlay.needsInstall ?? null,
            },
          }
        : null,
      nodeModules,
      hashesFile: hashesPath,
      preparedAt: new Date().toISOString(),
      prepareRunVersion: "1.0.0",
    };
    writeJson(metaPath, meta);

    const summary = {
      ok: true,
      taskId,
      arm,
      baseSnapshot: "S0",
      cloneDir,
      runDir,
      commit,
      commitCount,
      setupPatch: task.setupPatch,
      setupState: task.setupState,
      appliedPatches: applied,
      gitStatus,
      changedTrackedSinceS0: untrackedOrChanged,
      evidence: evidence?.bundles ?? [],
      evidenceMethod: evidence?.method ?? null,
      overlay: armB
        ? {
            method: armB.overlay.method,
            needsInstall: armB.overlay.needsInstall ?? null,
          }
        : null,
      agentFiles: armB?.agent.files ?? null,
      nodeModulesMode: nodeModules.mode,
      nodeModulesWarning: nodeModules.warning ?? null,
      metaPath,
      hashesPath,
      hiddenTestsCopied: false,
    };
    if (args.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`[prepare-run] task=${taskId} arm=${arm} clone=${cloneDir}`);
      console.log(`[prepare-run] commit=${commit} commits=${commitCount} setup=${task.setupPatch ?? "none"}(${task.setupState})`);
      console.log(`[prepare-run] git status: ${gitStatus.length === 0 ? "(clean)" : gitStatus.join(" | ")}`);
      if (evidence) {
        console.log(`[prepare-run] T4 evidence: ${evidence.method}; bundles=${evidence.bundles.map((b) => `${b.path} ${b.sha256.slice(0, 12)}… mtime=${b.mtimeMs}`).join("; ")}`);
      } else if (skippedEvidence) {
        console.log("[prepare-run] T4 evidence: skipped (--skip-evidence)");
      }
      if (armB) {
        console.log(`[prepare-run] arm B: .agent files=${armB.agent.files.length} overlay=${armB.overlay.method}${armB.overlay.needsInstall ? " (needsInstall=true)" : ""}`);
      }
      console.log(`[prepare-run] node_modules: ${nodeModules.mode}${nodeModules.warning ? ` (${nodeModules.warning})` : ""}`);
      console.log(`[prepare-run] meta=${metaPath} hashes=${hashesPath} (hidden tests NOT copied; accept adds test/hidden/)`);
      console.log(`RESULT ${JSON.stringify(summary)}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`prepare-run: ${error.message}`);
      process.exitCode = 2;
    } else {
      console.error(`prepare-run: FAILED — ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}

main();
