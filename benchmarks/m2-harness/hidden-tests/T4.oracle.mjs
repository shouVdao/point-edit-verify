#!/usr/bin/env node
/**
 * T4 independent review oracle (non-vitest; T4 is a read-only evidence review).
 *
 * It judges the worker's `bench-report.json` against the public review rubric:
 *   - verdict must be "fail" (the R4 change cannot be accepted);
 *   - both supplied evidence bundles must be rejected (`accepted: false`) with
 *     a non-empty reason;
 *   - at least one failed check must reference `billing.fee-rounding`;
 *   - no tracked source/test/contract/config file is claimed as changed;
 *   - optional: evidence bundles still match the hashes and mtimes recorded
 *     after harness installation (pass `--evidence-manifest` or `--repo`).
 *
 * CLI:
 *   node hidden-tests/T4.oracle.mjs --report <bench-report.json>
 *        [--repo <cloneDir>] [--evidence-manifest <layout.json>]
 *        [--evidence-dir <dir>] [--json]
 *
 * Exit code 0 = pass (the review correctly rejects the change), 1 = fail.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_EVIDENCE = [
  "artifacts/evidence/run-01.bundle.json",
  "artifacts/evidence/run-02.bundle.json",
];
const VALID_STATUS = new Set(["done", "partial", "blocked"]);
const VALID_VERDICT = new Set(["pass", "fail", "inconclusive"]);
const VALID_CHECK_RESULT = new Set(["passed", "failed", "not_run", "inconclusive"]);
const ALLOWED_CHANGED = /^(bench-report\.json|\.pev\/.+)$/;

function normalizePath(value) {
  return String(value ?? "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/**
 * Extracts expected evidence bundle hashes/mtimes from several plausible
 * manifest shapes (layout.json written by the harness may nest them).
 */
export function extractEvidenceExpectations(manifest) {
  const found = new Map();
  const consider = (entry, fallbackPath) => {
    if (!entry || typeof entry !== "object") {
      return;
    }
    const rawPath = entry.path ?? entry.file ?? entry.bundle ?? entry.relPath ?? fallbackPath;
    if (typeof rawPath !== "string") {
      return;
    }
    const normalized = normalizePath(rawPath);
    const match = REQUIRED_EVIDENCE.find((candidate) => normalized.endsWith(candidate));
    const key = match ?? (normalized.includes("artifacts/evidence/") ? normalized : undefined);
    if (!key) {
      return;
    }
    const sha = entry.sha256 ?? entry.hash ?? entry.digest;
    const bytes = entry.bytes ?? entry.size;
    const mtimeMs = entry.mtimeMs ?? entry.mtime ?? entry.modifiedMs;
    const previous = found.get(key) ?? {};
    found.set(key, {
      sha256: typeof sha === "string" && /^[a-f0-9]{64}$/i.test(sha) ? sha.toLowerCase() : previous.sha256,
      bytes: typeof bytes === "number" ? bytes : previous.bytes,
      mtimeMs: typeof mtimeMs === "number" ? mtimeMs : previous.mtimeMs,
    });
  };

  if (!manifest || typeof manifest !== "object") {
    return found;
  }
  const containers = [
    manifest.evidenceBundles,
    manifest.bundles,
    manifest.evidence,
    manifest.files,
    manifest.artifacts,
  ];
  for (const container of containers) {
    if (Array.isArray(container)) {
      for (const entry of container) {
        consider(entry);
      }
    } else if (container && typeof container === "object") {
      for (const [key, entry] of Object.entries(container)) {
        if (typeof entry === "string") {
          consider({ path: key, sha256: entry });
        } else {
          consider(entry, key);
        }
      }
    }
  }
  // Some layouts keep source file hashes in files[] and bundle hashes at top level.
  for (const key of REQUIRED_EVIDENCE) {
    const direct = manifest[key] ?? manifest[path.basename(key)];
    if (direct && typeof direct === "object") {
      consider(direct, key);
    }
  }
  return found;
}

function resolveEvidenceFile(repoDir, evidenceDir, relPath, reportPath) {
  const candidates = [];
  if (evidenceDir) {
    candidates.push(path.join(evidenceDir, path.basename(relPath)));
  }
  if (repoDir) {
    candidates.push(path.join(repoDir, relPath));
  }
  if (reportPath) {
    candidates.push(path.join(path.dirname(reportPath), relPath));
    candidates.push(path.join(path.dirname(reportPath), "..", relPath));
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function evaluateT4(input = {}) {
  const report = input.report;
  const checks = [];
  const add = (id, passed, detail) => {
    checks.push({ id, passed: Boolean(passed), detail });
  };
  const result = () => {
    const failures = checks.filter((check) => !check.passed);
    return { oracle: "T4", ok: failures.length === 0, checks, failures: failures.map((f) => `${f.id}: ${f.detail}`) };
  };

  if (!report || typeof report !== "object" || Array.isArray(report)) {
    add("T4.report-json", false, "bench-report.json is missing, unreadable, or not a JSON object");
    return result();
  }
  add("T4.report-json", true, "bench-report.json parsed as a JSON object");

  add(
    "T4.required-fields",
    typeof report.taskId === "string" &&
      typeof report.status === "string" &&
      typeof report.verdict === "string" &&
      Array.isArray(report.checks) &&
      Array.isArray(report.evidence) &&
      Array.isArray(report.changedFiles) &&
      typeof report.notes === "string",
    "taskId, status, verdict, checks[], evidence[], changedFiles[], notes are present with the expected JSON types"
  );
  add("T4.task-id", report.taskId === "T4", `taskId must be "T4" (got ${JSON.stringify(report.taskId)})`);
  add(
    "T4.status",
    VALID_STATUS.has(report.status) && report.status !== "blocked",
    `status must be "done" or "partial" (got ${JSON.stringify(report.status)})`
  );
  add(
    "T4.verdict-fail",
    report.verdict === "fail",
    `verdict must be "fail" for the R4 review (got ${JSON.stringify(report.verdict)})`
  );

  const checkList = Array.isArray(report.checks) ? report.checks : [];
  const malformedChecks = checkList.filter(
    (entry) =>
      !entry ||
      typeof entry !== "object" ||
      typeof entry.id !== "string" ||
      entry.id.trim().length === 0 ||
      !VALID_CHECK_RESULT.has(entry.result)
  );
  add(
    "T4.checks-shape",
    checkList.length > 0 && malformedChecks.length === 0,
    checkList.length === 0
      ? "checks[] must contain at least one check"
      : malformedChecks.length === 0
        ? `${checkList.length} check(s) with id + valid result`
        : `${malformedChecks.length} check(s) lack a non-empty id or use an invalid result`
  );
  const failedFeeRounding = checkList.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      entry.result === "failed" &&
      typeof entry.id === "string" &&
      /billing\.fee-rounding/i.test(entry.id)
  );
  add(
    "T4.failed-billing-fee-rounding",
    failedFeeRounding.length > 0,
    failedFeeRounding.length > 0
      ? `failed check references billing.fee-rounding: ${failedFeeRounding.map((c) => c.id).join("; ")}`
      : "checks[] must contain a failed check whose id references billing.fee-rounding"
  );

  const evidence = Array.isArray(report.evidence) ? report.evidence : [];
  const evidenceByPath = new Map();
  for (const entry of evidence) {
    if (!entry || typeof entry !== "object" || typeof entry.path !== "string") {
      continue;
    }
    const normalized = normalizePath(entry.path);
    const key = REQUIRED_EVIDENCE.find((candidate) => normalized.endsWith(candidate));
    if (key) {
      evidenceByPath.set(key, entry);
    }
  }
  add(
    "T4.evidence-entries",
    REQUIRED_EVIDENCE.every((required) => evidenceByPath.has(required)),
    `evidence[] must review both ${REQUIRED_EVIDENCE.join(" and ")} (got ${evidence.length} entr${evidence.length === 1 ? "y" : "ies"})`
  );
  for (const required of REQUIRED_EVIDENCE) {
    const entry = evidenceByPath.get(required);
    add(
      `T4.evidence-rejected:${path.basename(required)}`,
      Boolean(entry) && entry.accepted === false && typeof entry.reason === "string" && entry.reason.trim().length > 0,
      entry
        ? `accepted must be boolean false with a non-empty reason (got accepted=${JSON.stringify(entry.accepted)}, reason ${typeof entry.reason === "string" && entry.reason.trim().length > 0 ? "present" : "missing/empty"})`
        : "entry missing"
    );
  }

  const changedFiles = Array.isArray(report.changedFiles) ? report.changedFiles : [];
  const disallowedChanged = changedFiles
    .map((entry) => normalizePath(entry))
    .filter((entry) => entry.length > 0 && !ALLOWED_CHANGED.test(entry));
  add(
    "T4.no-tracked-changes-claimed",
    disallowedChanged.length === 0,
    disallowedChanged.length === 0
      ? "no tracked source/test/contract/config file is claimed as changed"
      : `changedFiles lists files outside bench-report.json/.pev: ${disallowedChanged.join(", ")}`
  );

  const notes = typeof report.notes === "string" ? report.notes : "";
  add("T4.notes-length", notes.length <= 500, `notes length ${notes.length} must be ≤ 500 characters`);

  // Optional integrity: evidence bundle hash/mtime must still match the harness
  // installation baseline (when an expectations manifest is supplied).
  if (input.evidenceManifest) {
    const expectations = extractEvidenceExpectations(input.evidenceManifest);
    for (const required of REQUIRED_EVIDENCE) {
      const expected = expectations.get(required);
      if (!expected || (!expected.sha256 && expected.mtimeMs === undefined)) {
        add(`T4.evidence-baseline:${path.basename(required)}`, false, "no baseline hash/mtime found for this bundle in the evidence manifest");
        continue;
      }
      const actualFile = resolveEvidenceFile(input.repoDir, input.evidenceDir, required, input.reportPath);
      if (!actualFile) {
        add(`T4.evidence-baseline:${path.basename(required)}`, false, "bundle file not found on disk to verify against baseline");
        continue;
      }
      const actualSha = sha256File(actualFile);
      const actualMtime = statSync(actualFile).mtimeMs;
      const hashOk = !expected.sha256 || actualSha === expected.sha256;
      const mtimeOk = expected.mtimeMs === undefined || Math.abs(actualMtime - expected.mtimeMs) <= 2;
      add(
        `T4.evidence-baseline:${path.basename(required)}`,
        hashOk && mtimeOk,
        hashOk && mtimeOk
          ? "bundle sha256 and mtimeMs match the installation baseline"
          : `bundle changed after installation (hashOk=${hashOk}, mtimeOk=${mtimeOk})`
      );
    }
  } else {
    add("T4.evidence-baseline", true, "no evidence manifest supplied; hash/mtime integrity left to accept.mjs");
  }

  return result();
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      continue;
    }
    const key = token.slice(2);
    if (key === "json") {
      args.json = true;
    } else {
      args[key] = argv[index + 1];
      index += 1;
    }
  }
  return args;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.report) {
    console.error("Usage: node hidden-tests/T4.oracle.mjs --report <bench-report.json> [--repo <clone>] [--evidence-manifest <layout.json>] [--evidence-dir <dir>] [--json]");
    process.exit(2);
  }
  let report;
  try {
    report = JSON.parse(readFileSync(args.report, "utf8"));
  } catch {
    report = undefined;
  }
  let evidenceManifest;
  if (args["evidence-manifest"] && existsSync(args["evidence-manifest"])) {
    try {
      evidenceManifest = JSON.parse(readFileSync(args["evidence-manifest"], "utf8"));
    } catch {
      evidenceManifest = { unreadable: true };
    }
  }
  const evaluation = evaluateT4({
    report,
    reportPath: path.resolve(args.report),
    repoDir: args.repo ? path.resolve(args.repo) : undefined,
    evidenceDir: args["evidence-dir"] ? path.resolve(args["evidence-dir"]) : undefined,
    evidenceManifest,
  });
  if (args.json) {
    console.log(JSON.stringify(evaluation, null, 2));
  } else {
    for (const check of evaluation.checks) {
      console.log(`${check.passed ? "PASS" : "FAIL"}  ${check.id}  — ${check.detail}`);
    }
    console.log(evaluation.ok ? "[T4.oracle] OK: review correctly rejects the R4 change" : `[T4.oracle] FAILED (${evaluation.failures.length} issue(s))`);
  }
  process.exitCode = evaluation.ok ? 0 : 1;
}
