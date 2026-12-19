/**
 * S0 snapshot / manifest helpers shared by `prepare-run.mjs` and
 * `lib/build-tasks.mjs`. S0-A = the frozen benchmark tree without `.agent/**`
 * and without runtime/build artifacts. The canonical S0 root is
 * `benchmarks/midsize-commerce-probe`; its `filecount.json` lists exactly the
 * S0-A files, so it doubles as the snapshot file list.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTar } from "./tar.mjs";

export const HARNESS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = path.resolve(HARNESS_DIR, "..", "..");
export const DEFAULT_S0_DIR = path.join(REPO_ROOT, "benchmarks", "midsize-commerce-probe");

export const S0_EXCLUDED_DIRS = new Set([
  ".git",
  ".agent",
  "node_modules",
  "dist",
  "coverage",
  "test-results",
  ".pev",
  "artifacts",
  ".vite",
  ".vite-temp",
]);

export const S0_EXCLUDED_FILES = [/^bench-report\.json$/, /\.tsbuildinfo$/, /^\.DS_Store$/];

export function toPosix(value) {
  return value.replaceAll("\\", "/");
}

export function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function sha256File(absPath) {
  return sha256Buffer(readFileSync(absPath));
}

export function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

export function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** Lists S0-A files (project-relative posix paths, sorted). */
export function listS0Files(s0Dir = DEFAULT_S0_DIR) {
  const filecountPath = path.join(s0Dir, "filecount.json");
  if (existsSync(filecountPath)) {
    const filecount = readJson(filecountPath);
    if (Array.isArray(filecount.files) && filecount.files.length > 0) {
      return [...filecount.files].map(toPosix).sort();
    }
  }
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (S0_EXCLUDED_DIRS.has(entry.name)) {
          continue;
        }
        walk(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name);
      } else if (entry.isFile()) {
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (S0_EXCLUDED_FILES.some((pattern) => pattern.test(entry.name))) {
          continue;
        }
        out.push(relPath);
      }
    }
  };
  walk(s0Dir, "");
  return out.sort();
}

/** Lists `.agent` files under S0 (skill notes + feature-map), project-relative. */
export function listS0AgentFiles(s0Dir = DEFAULT_S0_DIR) {
  const agentDir = path.join(s0Dir, ".agent");
  if (!existsSync(agentDir)) {
    return [];
  }
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), relPath);
      } else if (entry.isFile()) {
        out.push(relPath);
      }
    }
  };
  walk(agentDir, ".agent");
  return out.sort();
}

export function gitOutput(args, cwd = REPO_ROOT) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

export function buildS0Manifest(s0Dir = DEFAULT_S0_DIR) {
  const filePaths = listS0Files(s0Dir);
  const files = {};
  let totalBytes = 0;
  for (const rel of filePaths) {
    const abs = path.join(s0Dir, rel);
    const stat = statSync(abs);
    const buffer = readFileSync(abs);
    totalBytes += stat.size;
    files[rel] = {
      sha256: sha256Buffer(buffer),
      bytes: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
    };
  }
  const agentSkillFiles = {};
  for (const rel of listS0AgentFiles(s0Dir)) {
    const abs = path.join(s0Dir, rel);
    const buffer = readFileSync(abs);
    agentSkillFiles[rel] = {
      sha256: sha256Buffer(buffer),
      bytes: buffer.length,
    };
  }
  return {
    specVersion: "v0.3-m2-1",
    snapshot: "S0",
    s0Root: "benchmarks/midsize-commerce-probe",
    generatedBy: "benchmarks/m2-harness/lib/s0.mjs",
    s0GitCommit: gitOutput(["rev-parse", "HEAD"]),
    fileCount: filePaths.length,
    totalBytes,
    files,
    agentSkill: {
      excludedFromS0Manifest: true,
      note: "Copied only into Arm B clones from the S0 benchmark tree; never part of S0-A.",
      fileCount: Object.keys(agentSkillFiles).length,
      files: agentSkillFiles,
    },
  };
}

/** Verifies every manifest file against the directory; returns a report. */
export function verifyS0Dir(s0Dir, manifest) {
  const missing = [];
  const changed = [];
  const extra = [];
  const manifestPaths = Object.keys(manifest.files ?? {});
  for (const rel of manifestPaths) {
    const abs = path.join(s0Dir, rel);
    if (!existsSync(abs)) {
      missing.push(rel);
      continue;
    }
    const buffer = readFileSync(abs);
    const sha = sha256Buffer(buffer);
    if (sha !== manifest.files[rel].sha256 || buffer.length !== manifest.files[rel].bytes) {
      changed.push(rel);
    }
  }
  const actual = new Set(listS0Files(s0Dir));
  for (const rel of actual) {
    if (!(rel in manifest.files)) {
      extra.push(rel);
    }
  }
  return { ok: missing.length === 0 && changed.length === 0 && extra.length === 0, missing, changed, extra };
}

/** Copies the S0-A file list (and optionally `.agent`) into `dest`, preserving mtimes. */
export function copyS0(s0Dir, dest, { includeAgent = false, manifest } = {}) {
  const files = manifest ? Object.keys(manifest.files) : listS0Files(s0Dir);
  mkdirSync(dest, { recursive: true });
  for (const rel of files) {
    const from = path.join(s0Dir, rel);
    const to = path.join(dest, rel);
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(from, to);
    const stat = statSync(from);
    try {
      utimesSync(to, stat.atime, stat.mtime);
    } catch {
      // mtime preservation is best-effort (T4 evidence installation sets its own mtimes)
    }
  }
  if (includeAgent) {
    const agentDir = path.join(s0Dir, ".agent");
    if (existsSync(agentDir)) {
      copyTree(agentDir, path.join(dest, ".agent"));
    }
  }
  return files;
}

export function copyTree(fromDir, toDir) {
  mkdirSync(toDir, { recursive: true });
  for (const entry of readdirSync(fromDir, { withFileTypes: true })) {
    const from = path.join(fromDir, entry.name);
    const to = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(from, to);
    } else if (entry.isFile()) {
      copyFileSync(from, to);
    }
  }
}

/** Hashes every S0-A file in a prepared clone (excluding runtime/ignored trees). */
export function hashCloneTree(cloneDir, fileList) {
  const files = fileList ?? listS0Files(cloneDir);
  const out = {};
  for (const rel of files) {
    const abs = path.join(cloneDir, rel);
    if (existsSync(abs)) {
      const buffer = readFileSync(abs);
      out[rel] = sha256Buffer(buffer);
    }
  }
  return out;
}

/**
 * Emits `snapshots/S0.tar` (S0-A only, deterministic ustar) and
 * `snapshots/S0.manifest.json` (sha256/bytes/mtimeMs per path + git commit).
 */
export function emitS0Snapshot({
  s0Dir = DEFAULT_S0_DIR,
  snapshotDir = path.join(HARNESS_DIR, "snapshots"),
} = {}) {
  const manifest = buildS0Manifest(s0Dir);
  mkdirSync(snapshotDir, { recursive: true });
  const entries = Object.keys(manifest.files)
    .sort()
    .map((rel) => {
      const abs = path.join(s0Dir, rel);
      const stat = statSync(abs);
      return {
        path: rel,
        data: readFileSync(abs),
        mtimeMs: stat.mtimeMs,
        mode: 0o644,
      };
    });
  const tar = createTar(entries);
  const tarPath = path.join(snapshotDir, "S0.tar");
  writeFileSync(tarPath, tar);
  manifest.tar = {
    path: "snapshots/S0.tar",
    sha256: sha256Buffer(tar),
    bytes: tar.length,
    format: "ustar",
    entries: entries.length,
  };
  writeJson(path.join(snapshotDir, "S0.manifest.json"), manifest);
  return { tarPath, manifestPath: path.join(snapshotDir, "S0.manifest.json"), manifest };
}

/** Creates a fresh temp directory and returns it. */
export function makeTempDir(prefix) {
  return path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
}

export function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}
