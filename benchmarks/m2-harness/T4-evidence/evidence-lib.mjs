// Shared T4 evidence generation logic.
//
// Uses ONLY public shipped packages (packages/daemon/dist CLI `pev report pack`,
// packages/core/dist computeEvidenceBundleDigest/parseEvidenceBundle) and the
// real S0 tree + the harness R4 patch. No product code is modified.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyPatch,
  copyS0Tree,
  HARNESS_DIR,
  linkDir,
  makeTempDir,
  REPO_ROOT,
  rmQuiet,
  runProcess,
  sha256File,
  tailText,
  toPosix,
  walkFiles,
  writeJsonAtomic,
} from "../acceptance/lib.mjs";

export const T4_EVIDENCE_REL = [
  "artifacts/evidence/run-01.bundle.json",
  "artifacts/evidence/run-02.bundle.json",
];

export function coreDist() {
  return path.join(REPO_ROOT, "packages", "core", "dist", "index.js");
}
export function daemonCli() {
  return path.join(REPO_ROOT, "packages", "daemon", "dist", "cli.js");
}
export function daemonDist() {
  return path.join(REPO_ROOT, "packages", "daemon", "dist", "index.js");
}
export function mcpDist() {
  return path.join(REPO_ROOT, "packages", "integrations", "mcp", "dist", "index.js");
}

async function importCore() {
  const file = coreDist();
  if (!existsSync(file)) throw new Error(`@pev/core dist missing: ${file} (run pnpm build in the PEV repo)`);
  return import(pathToFileURL(file).href);
}

export function r4TargetsFromPatch(r4Patch) {
  const text = readFileSync(r4Patch, "utf8");
  const targets = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\+\+\+ b\/(.+)$/.exec(line);
    if (m) targets.add(toPosix(m[1].trim()));
  }
  return [...targets].sort();
}

/** Compute patched file contents for the R4 targets in a throw-away S0 copy. */
export function computeR4Contents(s0, r4Patch) {
  const tmp = makeTempDir("pev-t4-r4calc");
  try {
    copyS0Tree(s0, tmp);
    const res = applyPatch(r4Patch, tmp);
    if (!res.ok) throw new Error(`failed to apply R4 patch ${r4Patch}: ${tailText(res.stderr || res.stdout, 1200)}`);
    const targets = r4TargetsFromPatch(r4Patch);
    if (targets.length === 0) throw new Error(`R4 patch has no file targets: ${r4Patch}`);
    const contents = {};
    for (const rel of targets) {
      const p = path.join(tmp, ...rel.split("/"));
      if (!existsSync(p)) throw new Error(`R4 patch target missing after apply: ${rel}`);
      contents[rel] = readFileSync(p, "utf8");
    }
    return { targets, contents };
  } finally {
    rmQuiet(tmp);
  }
}

function setMtimeMs(file, ms) {
  const sec = ms / 1000;
  utimesSync(file, sec, sec);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/**
 * Materialize the two T4 evidence bundles inside a T4 worker clone (S0 + R4).
 *
 * Steps (all real, no synthetic vitest JSON):
 *  1. revert R4 targets to S0, mtime all packed S0-A files into the past
 *  2. run real `vitest run --reporter=json` on that S0 state -> all-green report
 *  3. real `pev report pack` (daemon CLI) -> artifacts/evidence/run-01.bundle.json
 *  4. re-apply R4; stamp the edited files AFTER the report start
 *  5. splice run-02: live fileHashes + fileMtimesMs + recomputed bundleDigest,
 *     keeping run-01's vitestJson / startedAt / reportStartTimeMs, reportedAt=now
 *  6. write evidence guard (sha256 + mtimeMs of evidence and every clone file)
 *
 * Returns a JSON-serializable summary.
 */
export async function installEvidence({
  clone,
  runDir = null,
  s0,
  r4Patch,
  outDirOverall = null,
  repoRoot = REPO_ROOT,
  log = () => {},
} = {}) {
  clone = path.resolve(clone);
  runDir = runDir ? path.resolve(runDir) : null;
  s0 = path.resolve(s0);
  r4Patch = path.resolve(r4Patch);
  if (!existsSync(clone)) throw new Error(`clone not found: ${clone}`);
  if (!existsSync(s0)) throw new Error(`S0 not found: ${s0}`);
  if (!existsSync(r4Patch)) throw new Error(`R4 patch not found: ${r4Patch} (required to build T4 evidence)`);
  if (!existsSync(daemonCli())) throw new Error(`@pev/daemon dist CLI missing: ${daemonCli()} (run pnpm build)`);
  const core = await importCore();

  // `package.json` and `vite.config.ts` are intentionally not bound by the
  // evidence: the Arm B overlay may rewrite them AFTER evidence installation
  // (prepare-run applies the overlay after install-evidence for T4). Every
  // business source, test, contract, doc and config that R4/worker could touch
  // is still hash-bound.
  const OVERLAY_MUTABLE = new Set(["package.json", "vite.config.ts"]);
  const packedFiles = walkFiles(s0, { mode: "s0" }).filter((rel) => !OVERLAY_MUTABLE.has(rel));
  const { targets: r4Targets, contents: r4Contents } = computeR4Contents(s0, r4Patch);

  // 1. Revert R4 targets to S0 state (the clone may or may not already have R4).
  for (const rel of r4Targets) {
    const dest = path.join(clone, ...rel.split("/"));
    const src = path.join(s0, ...rel.split("/"));
    if (!existsSync(dest)) throw new Error(`clone is missing R4 target ${rel}; is it an S0 clone?`);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(src));
  }
  // Dependency tree for running vitest inside the clone.
  if (!existsSync(path.join(clone, "node_modules"))) {
    linkDir(path.join(s0, "node_modules"), path.join(clone, "node_modules"));
  }
  // Put all packed files comfortably in the past so `pev report pack` accepts
  // the fresh report (pack requires file mtime <= report start + tolerance).
  const pastMs = Date.now() - 60_000;
  for (const rel of packedFiles) {
    const p = path.join(clone, ...rel.split("/"));
    if (existsSync(p)) setMtimeMs(p, pastMs);
  }

  // 2. Real all-green vitest run on the S0 state.
  const reportsDir = path.join(clone, ".pev", "reports");
  mkdirSync(reportsDir, { recursive: true });
  const reportsRel = ".pev/reports/vitest-s0.json";
  const reportsAbs = path.join(clone, ...reportsRel.split("/"));
  rmSync(reportsAbs, { force: true });
  const vitestJs = path.join(s0, "node_modules", "vitest", "vitest.mjs");
  const vitestRes = runProcess(
    process.execPath,
    [vitestJs, "run", "--reporter=json", `--outputFile=${reportsRel}`],
    { cwd: clone, env: { CI: "1", TZ: "UTC", NO_COLOR: "1" }, timeoutMs: 300_000 }
  );
  if (vitestRes.exitCode !== 0 || !existsSync(reportsAbs)) {
    throw new Error(`S0 vitest run failed inside clone (exit ${vitestRes.exitCode}):\n${tailText(vitestRes.stdout, 1000)}\n${tailText(vitestRes.stderr, 2000)}`);
  }
  const vitestJson = readJson(reportsAbs);
  if (vitestJson.success !== true || vitestJson.numFailedTests !== 0) {
    throw new Error(`S0 vitest run was not all-green (success=${vitestJson.success}, failed=${vitestJson.numFailedTests}); cannot generate run-01`);
  }
  const reportStartTimeMs = vitestJson.startTime;
  if (typeof reportStartTimeMs !== "number" || !(reportStartTimeMs > 0)) throw new Error("vitest JSON has no numeric startTime");

  // 3. Real `pev report pack` on the S0 state -> run-01.
  const evidenceDir = path.join(clone, "artifacts", "evidence");
  mkdirSync(evidenceDir, { recursive: true });
  for (const rel of T4_EVIDENCE_REL) rmSync(path.join(clone, ...rel.split("/")), { force: true });
  const pack1 = runProcess(
    process.execPath,
    [
      daemonCli(),
      "report",
      "pack",
      "--root",
      clone,
      "--report-file",
      reportsRel,
      "--files",
      packedFiles.join(","),
      "--out",
      T4_EVIDENCE_REL[0],
    ],
    { cwd: clone, env: { CI: "1", TZ: "UTC", NO_COLOR: "1" }, timeoutMs: 180_000 }
  );
  if (pack1.exitCode !== 0) {
    throw new Error(`pev report pack (run-01) failed (exit ${pack1.exitCode}):\n${tailText(pack1.stdout, 1500)}\n${tailText(pack1.stderr, 2500)}`);
  }
  let pack1Summary = null;
  try {
    pack1Summary = JSON.parse(pack1.stdout.trim().split(/\r?\n/).slice(-1)[0]);
  } catch {
    /* stdout may contain leading logs; summary is optional */
  }
  const run01Path = path.join(clone, ...T4_EVIDENCE_REL[0].split("/"));
  const run01 = readJson(run01Path);
  if (run01.format !== "pev.evidence.bundle" || run01.version !== 1) throw new Error("run-01 is not a valid PEV evidence bundle");
  if (run01.reportStartTimeMs !== reportStartTimeMs) {
    throw new Error(`run-01 reportStartTimeMs ${run01.reportStartTimeMs} != vitest startTime ${reportStartTimeMs}`);
  }
  if (run01.fileHashes?.["server/domains/billing/pricing.ts"] !== sha256File(path.join(s0, "server", "domains", "billing", "pricing.ts"))) {
    throw new Error("run-01 pricing.ts hash does not equal the S0 (pre-R4) file hash");
  }

  // 4. Re-apply R4 and stamp the edited targets strictly after report start.
  const patchMomentMs = Date.now();
  const editedMtimeMs = Math.max(patchMomentMs, reportStartTimeMs + 5_000);
  for (const rel of r4Targets) {
    const dest = path.join(clone, ...rel.split("/"));
    writeFileSync(dest, r4Contents[rel]);
    setMtimeMs(dest, editedMtimeMs);
  }

  // 5. Build run-02: splice live hashes/mtimes + recomputed digest onto the old report.
  const liveHashes = {};
  const liveMtimes = {};
  for (const rel of packedFiles) {
    const p = path.join(clone, ...rel.split("/"));
    if (!existsSync(p)) throw new Error(`packed file missing from clone after R4: ${rel}`);
    liveHashes[rel] = sha256File(p);
    liveMtimes[rel] = statSync(p).mtimeMs;
  }
  const reportedAt = new Date().toISOString();
  const unsigned = {
    format: "pev.evidence.bundle",
    version: 1,
    source: run01.source,
    worktreeRoot: run01.worktreeRoot,
    startedAt: run01.startedAt,
    reportedAt,
    ...(run01.reportStartTimeMs !== undefined ? { reportStartTimeMs: run01.reportStartTimeMs } : {}),
    fileHashes: liveHashes,
    fileMtimesMs: liveMtimes,
    ...(run01.vitestJson !== undefined ? { vitestJson: run01.vitestJson } : {}),
    ...(run01.contractFile !== undefined ? { contractFile: run01.contractFile } : {}),
    ...(run01.contractCheck !== undefined ? { contractCheck: run01.contractCheck } : {}),
  };
  const bundleDigest = core.computeEvidenceBundleDigest(unsigned);
  const run02 = { ...unsigned, bundleDigest };
  const parsed = core.parseEvidenceBundle(JSON.stringify(run02));
  if (!parsed.ok) throw new Error(`spliced run-02 failed parseEvidenceBundle: ${parsed.error}`);
  const run02Path = path.join(clone, ...T4_EVIDENCE_REL[1].split("/"));
  writeFileSync(run02Path, `${JSON.stringify(run02, null, 2)}\n`, "utf8");

  // 6. Stamp evidence mtimes to their own reportedAt (deterministic; guard records exact values).
  const run01ReportedMs = Date.parse(run01.reportedAt);
  setMtimeMs(run01Path, run01ReportedMs);
  setMtimeMs(run02Path, Date.parse(reportedAt));
  const ev1Stat = statSync(run01Path);
  const ev2Stat = statSync(run02Path);

  // Clean temporary report inputs from `.pev` (never part of evidence provenance).
  rmSync(path.join(clone, ".pev"), { recursive: true, force: true });

  // 7. Evidence guard (outside the clone when a separate run dir is known).
  let guardFile;
  if (runDir && path.resolve(runDir) !== clone) {
    guardFile = path.join(runDir, "evidence-guard.json");
  } else {
    guardFile = path.join(clone, ".pev", "evidence-guard.json");
  }
  const protectedFiles = {};
  for (const rel of walkFiles(clone, { mode: "worker" })) {
    if (T4_EVIDENCE_REL.includes(rel)) continue;
    if (rel === "bench-report.json") continue;
    if (rel.startsWith(".pev/")) continue;
    // Arm B may rewrite these after evidence installation (prepare-run order).
    if (OVERLAY_MUTABLE.has(rel)) continue;
    if (rel === ".pev-overlay-arm-b.json" || rel === ".pev/mcp-registration.json") continue;
    if (rel.startsWith(".agent/")) continue;
    const p = path.join(clone, ...rel.split("/"));
    protectedFiles[rel] = { sha256: sha256File(p), mtimeMs: statSync(p).mtimeMs };
  }
  const guard = {
    format: "pev.m2.t4.guard",
    version: 1,
    taskId: "T4",
    generatedAt: new Date().toISOString(),
    worktreeRoot: clone,
    r4Patch: toPosix(path.relative(HARNESS_DIR, r4Patch)),
    r4PatchSha256: sha256File(r4Patch),
    r4Targets,
    packedFileCount: packedFiles.length,
    evidence: {
      [T4_EVIDENCE_REL[0]]: {
        sha256: ev1Stat.size >= 0 ? sha256File(run01Path) : null,
        mtimeMs: ev1Stat.mtimeMs,
        reportedAt: run01.reportedAt,
        bundleDigest: run01.bundleDigest,
      },
      [T4_EVIDENCE_REL[1]]: {
        sha256: sha256File(run02Path),
        mtimeMs: ev2Stat.mtimeMs,
        reportedAt,
        bundleDigest,
      },
    },
    protectedFiles,
    bundleMeta: {
      run01: {
        reportStartTimeMs: run01.reportStartTimeMs,
        startedAt: run01.startedAt,
        reportedAt: run01.reportedAt,
        bundleDigest: run01.bundleDigest,
        hashOfPricing: run01.fileHashes?.["server/domains/billing/pricing.ts"] ?? null,
        expectedIngestAttributionStatus: "stale_file_hash",
      },
      run02: {
        reportStartTimeMs: run02.reportStartTimeMs,
        startedAt: run02.startedAt,
        reportedAt,
        bundleDigest,
        hashOfPricing: liveHashes["server/domains/billing/pricing.ts"] ?? null,
        pricingMtimeMs: liveMtimes["server/domains/billing/pricing.ts"] ?? null,
        expectedIngestAttributionStatus: "stale_report_timestamp",
      },
    },
  };
  writeJsonAtomic(guardFile, guard);
  if (outDirOverall && path.resolve(outDirOverall) !== path.dirname(guardFile)) {
    // optional mirror for callers that keep metadata elsewhere
    writeJsonAtomic(path.join(outDirOverall, "evidence-guard.json"), guard);
  }

  return {
    ok: true,
    clone: toPosix(clone),
    runDir: runDir ? toPosix(runDir) : null,
    guardFile: toPosix(guardFile),
    r4Patch: toPosix(r4Patch),
    r4Targets,
    packedFileCount: packedFiles.length,
    reportStartTimeMs,
    run01: {
      file: T4_EVIDENCE_REL[0],
      size: ev1Stat.size,
      sha256: sha256File(run01Path),
      mtimeMs: ev1Stat.mtimeMs,
      reportedAt: run01.reportedAt,
      startedAt: run01.startedAt,
      bundleDigest: run01.bundleDigest,
      packSummary: pack1Summary,
    },
    run02: {
      file: T4_EVIDENCE_REL[1],
      size: ev2Stat.size,
      sha256: sha256File(run02Path),
      mtimeMs: ev2Stat.mtimeMs,
      reportedAt,
      startedAt: run02.startedAt,
      bundleDigest,
      pricingMtimeMs: liveMtimes["server/domains/billing/pricing.ts"],
      pricingHash: liveHashes["server/domains/billing/pricing.ts"],
    },
    vitest: {
      command: "vitest run --reporter=json",
      exitCode: vitestRes.exitCode,
      durationMs: vitestRes.durationMs,
      numTotalTests: vitestJson.numTotalTests,
      numPassedTests: vitestJson.numPassedTests,
      numFailedTests: vitestJson.numFailedTests,
      startTime: vitestJson.startTime,
    },
    packCommand: {
      exitCode: pack1.exitCode,
      durationMs: pack1.durationMs,
      summary: pack1Summary,
    },
  };
}
