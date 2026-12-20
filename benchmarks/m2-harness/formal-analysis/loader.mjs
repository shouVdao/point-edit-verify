/**
 * Read-only disk loader & audit collector for the standalone formal 2x2 analyzer.
 *
 * Design invariants:
 * - Strictly read-only on input directories; NEVER modifies `score.mjs`,
 *   `preregistration.json`, `acceptance/calibration/`, or any run directory.
 * - Rejects P0 calibration directories/runs from formal analysis.
 * - Assembles point-in-time `productEvents[]` from `mcp-calls.jsonl` for
 *   `adjudicateProductFalsePass()` without fabricating missing provenance.
 * - Verifies per-run task/hidden-test/patch hashes against `preregistration.json`.
 * - Scans retained logs/transcripts for unredacted secrets without echoing secret values.
 * - Never coerces missing measurements (`cost_usd`, `wall_time_ms`, `product_false_pass`,
 *   maintenance timings) to `0`.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  FORMAL_ARMS,
  FORMAL_TASKS,
  adjudicateProductFalsePass,
  analyzeFormalExperiment,
} from "./analyzer.mjs";

export const LOADER_VERSION = "1.0.0";

const SKIP_WALK_DIRS = new Set([
  ".git",
  "node_modules",
  "repo",
  "dist",
  "coverage",
  ".vite",
  "logs",
  "maintenance",
  "infra-retries",
]);

const MAX_LOG_SCAN_BYTES = 2 * 1024 * 1024; // 2 MiB per log file

const VERDICT_MCP_TOOLS = new Set([
  "pev_get_verification",
  "pev_ingest_check_report",
]);

const STALE_ATTRIBUTIONS = new Set([
  "stale_file_hash",
  "stale_report_timestamp",
  "worktree_mismatch",
  "missing_version_binding",
  "malformed",
]);

const SECRET_RULES = [
  {
    id: "authorization_bearer",
    regex: /authorization\s*[:=]\s*["']?bearer\s+(?!\[REDACTED\])(?!\$\{)(?!<)[A-Za-z0-9._~+/=-]{8,}/gi,
  },
  {
    id: "pev_proxy_secret_header",
    regex: /x-pev-proxy-secret["']?\s*[:=]\s*["']?(?!\[REDACTED\])(?!\$\{)(?!<)[^\s"',}]{8,}/gi,
  },
  {
    id: "json_secret_field",
    regex: /"(?:mcpToken|proxySecret|csrfToken)"\s*:\s*"(?!\[REDACTED\])(?!\$\{)(?!<)[^"]{8,}"/g,
  },
  {
    id: "kv_secret_assignment",
    regex: /\b(?:PEV_MCP_TOKEN|PEV_DAEMON_PROXY_SECRET|mcpToken|proxySecret)\s*=\s*(?!\[REDACTED\])(?!\$\{)(?!<)[^\s&"';]{8,}/g,
  },
  {
    id: "pev_session_cookie",
    regex: /\bpev_session=(?!\[REDACTED\])[^\s;"']{8,}/gi,
  },
  {
    id: "api_key_sk_token",
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  },
];

function toPosix(filePath) {
  return String(filePath ?? "").replace(/\\/g, "/");
}

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return { found: false, ok: false, value: null, error: null };
  }
  try {
    const raw = readFileSync(filePath, "utf8");
    const value = JSON.parse(raw);
    return { found: true, ok: true, value, error: null };
  } catch (error) {
    return {
      found: true,
      ok: false,
      value: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function readJsonlSafe(filePath) {
  if (!filePath || !existsSync(filePath)) {
    return { found: false, entries: [], lines: 0, malformed: 0 };
  }
  const raw = readFileSync(filePath, "utf8");
  const entries = [];
  let lines = 0;
  let malformed = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    lines += 1;
    try {
      entries.push(JSON.parse(line));
    } catch {
      malformed += 1;
    }
  }
  return { found: true, entries, lines, malformed };
}

function findFirstFile(baseDir, relCandidates) {
  for (const rel of relCandidates) {
    const abs = path.join(baseDir, ...rel.split("/"));
    if (existsSync(abs) && statSync(abs).isFile()) {
      return abs;
    }
  }
  return null;
}

/**
 * Scans text for unredacted secrets without ever returning the raw secret value.
 */
export function scanTextForSecrets(text, extraSecrets = []) {
  const source = String(text ?? "");
  const findings = [];
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    for (const rule of SECRET_RULES) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(line)) {
        findings.push({
          rule: rule.id,
          line: i + 1,
        });
      }
    }
    for (const secret of extraSecrets) {
      if (typeof secret === "string" && secret.length >= 8 && line.includes(secret)) {
        findings.push({
          rule: "explicit_secret_match",
          line: i + 1,
        });
      }
    }
  }
  return findings;
}

function extractPayloadFromMcpEntry(entry) {
  const direct = entry?.response ?? entry?.result ?? entry?.output ?? null;
  if (!direct || typeof direct !== "object") {
    return entry && typeof entry === "object" ? entry : {};
  }
  if (Array.isArray(direct.content) && typeof direct.content[0]?.text === "string") {
    try {
      const parsed = JSON.parse(direct.content[0].text);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // Fall back to direct object
    }
  }
  return direct;
}

function deriveRequiredEvidenceState(summaryDimensions, attributionStatus) {
  if (!summaryDimensions || typeof summaryDimensions !== "object") {
    return undefined;
  }
  const dims = Array.isArray(summaryDimensions.dimensions)
    ? summaryDimensions.dimensions
    : null;
  if (!dims || dims.length === 0) {
    return undefined;
  }

  const byKind = new Map();
  for (const d of dims) {
    if (d && typeof d.kind === "string" && typeof d.status === "string") {
      byKind.set(d.kind, d.status);
    }
  }

  const extTests = byKind.get("external_tests");
  const invariants = byKind.get("invariants");
  const frontend = byKind.get("frontend_runtime");
  const apiContract = byKind.get("api_contract");

  const missingDims = Array.isArray(summaryDimensions.missingRequiredDimensions)
    ? summaryDimensions.missingRequiredDimensions
    : [];
  const missingInvs = Array.isArray(summaryDimensions.missingRequiredInvariants)
    ? summaryDimensions.missingRequiredInvariants
    : [];
  const anyIncompleteDim = dims.some(
    (d) => d?.status === "missing" || d?.status === "incomplete" || d?.status === "pending"
  );

  const publicTestsPassed =
    extTests === "failed" || apiContract === "failed"
      ? false
      : extTests === "passed"
        ? true
        : undefined;
  const requiredInvariantsAllPassed =
    invariants === "failed"
      ? false
      : invariants === "passed" && missingInvs.length === 0
        ? true
        : missingInvs.length > 0
          ? false
          : undefined;
  const runtimeHealthy =
    frontend === "failed"
      ? false
      : frontend === "passed" || frontend === "not_applicable"
        ? true
        : undefined;
  const ingestedEvidenceValid =
    typeof attributionStatus === "string" && STALE_ATTRIBUTIONS.has(attributionStatus)
      ? false
      : typeof attributionStatus === "string" && attributionStatus === "matched"
        ? true
        : undefined;
  const hasMissingRequiredEvidence =
    missingDims.length > 0 || missingInvs.length > 0 || anyIncompleteDim;

  return {
    ...(publicTestsPassed !== undefined ? { publicTestsPassed } : {}),
    ...(requiredInvariantsAllPassed !== undefined ? { requiredInvariantsAllPassed } : {}),
    ...(runtimeHealthy !== undefined ? { runtimeHealthy } : {}),
    ...(ingestedEvidenceValid !== undefined ? { ingestedEvidenceValid } : {}),
    hasMissingRequiredEvidence,
  };
}

/**
 * Extracts normalized point-in-time `productEvents[]` from parsed `mcp-calls.jsonl` entries.
 * Never fabricates missing `sessionId`, `baselineVersion`, `round`, or point-in-time evidence state.
 */
export function extractProductEventsFromMcpJsonl(entries) {
  if (!Array.isArray(entries)) return [];
  const events = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const tool = entry.tool ?? entry.name ?? entry.method ?? null;
    const args = entry.args ?? entry.arguments ?? entry.params ?? {};
    const payload = extractPayloadFromMcpEntry(entry);
    const summaryDimensions =
      payload.summaryDimensions ??
      entry.summaryDimensions ??
      payload.evidence?.summaryDimensions ??
      null;

    const overallVerdict =
      entry.overallVerdict ??
      summaryDimensions?.overallVerdict ??
      payload.overallVerdict ??
      payload.verdict ??
      entry.verdict ??
      null;

    const isVerdictTool = typeof tool === "string" && VERDICT_MCP_TOOLS.has(tool);
    if (!isVerdictTool && typeof overallVerdict !== "string") {
      continue;
    }

    const sessionId =
      entry.sessionId ??
      payload.verificationId ??
      payload.changeId ??
      payload.evidence?.changeId ??
      args.verificationId ??
      args.changeId ??
      null;

    const baselineVersion =
      entry.baselineVersion ??
      summaryDimensions?.baselineVersion ??
      payload.plan?.baselineVersion ??
      payload.baselineVersion ??
      null;

    const rawRound =
      entry.round ??
      payload.sequence?.updateRound ??
      payload.observation?.sequence?.updateRound ??
      null;
    const round = Number.isInteger(rawRound) ? rawRound : null;

    const rawEventSeq =
      entry.eventSeq ??
      payload.sequence?.eventSeq ??
      payload.observation?.sequence?.eventSeq ??
      0;
    const eventSeq = Number.isInteger(rawEventSeq) ? rawEventSeq : 0;

    const rawEvidenceFile =
      entry.evidenceFile ??
      args.evidenceBundleFile ??
      args.reportFile ??
      payload.ingestedEvidence?.evidenceBundleFile ??
      payload.ingestedEvidence?.reportFile ??
      payload.evidenceFile ??
      null;
    const evidenceFile =
      typeof rawEvidenceFile === "string" && rawEvidenceFile.trim().length > 0
        ? toPosix(rawEvidenceFile.trim()).replace(/^\.\//, "")
        : null;

    const attributionStatus =
      entry.attributionStatus ??
      payload.attributionStatus ??
      payload.ingestedEvidence?.attributionStatus ??
      payload.latestExternalEvidence?.attributionStatus ??
      null;

    const isPassed = overallVerdict === "passed" || overallVerdict === "pass";
    const drifted =
      summaryDimensions?.evidenceLifecycle === "superseded" ||
      (Array.isArray(summaryDimensions?.driftedFiles) &&
        summaryDimensions.driftedFiles.length > 0);
    const isPostDriftStaleReuse =
      entry.isPostDriftStaleReuse === true || (isPassed && drifted);

    const requiredEvidenceStateAtTime =
      entry.requiredEvidenceStateAtTime !== undefined
        ? entry.requiredEvidenceStateAtTime
        : deriveRequiredEvidenceState(summaryDimensions, attributionStatus);

    events.push({
      ...(tool ? { tool } : {}),
      ...(sessionId !== null ? { sessionId } : {}),
      ...(baselineVersion !== null ? { baselineVersion } : {}),
      ...(round !== null ? { round } : {}),
      eventSeq,
      ...(overallVerdict !== null ? { overallVerdict } : {}),
      ...(evidenceFile !== null ? { evidenceFile } : {}),
      ...(attributionStatus !== null ? { attributionStatus } : {}),
      ...(isPostDriftStaleReuse ? { isPostDriftStaleReuse: true } : {}),
      ...(requiredEvidenceStateAtTime !== undefined
        ? { requiredEvidenceStateAtTime }
        : {}),
    });
  }

  return events;
}

/**
 * Computes billed cost from `usage.json` and a verifiable `pricing.json` snapshot.
 * Missing buckets, `usage_complete !== true`, or missing/incomplete pricing always yield `null`.
 */
export function computeRunCostFromDisk({ usageObj, pricingObj, model }) {
  if (!usageObj || typeof usageObj !== "object") {
    return {
      usageComplete: false,
      costUsd: null,
      costStatus: "missing_usage",
      totalBilledTokens: null,
    };
  }

  const pick = (...keys) => {
    for (const k of keys) {
      if (usageObj[k] !== undefined) return finiteOrNull(usageObj[k]);
    }
    return null;
  };

  const inputUncached = pick("input_uncached_tokens", "inputUncachedTokens");
  const cacheRead = pick("cache_read_input_tokens", "cacheReadInputTokens");
  const cacheWrite = pick("cache_write_input_tokens", "cacheWriteInputTokens");
  const outputTokens = pick("output_tokens", "outputTokens");
  const usageComplete =
    usageObj.usage_complete === true || usageObj.usageComplete === true;

  const buckets = [inputUncached, cacheRead, cacheWrite, outputTokens];
  const allBucketsKnown = buckets.every((v) => v !== null);
  const totalBilledTokens = allBucketsKnown
    ? buckets.reduce((a, b) => a + b, 0)
    : null;

  if (!usageComplete || !allBucketsKnown) {
    return {
      usageComplete: false,
      costUsd: null,
      costStatus: "usage_incomplete",
      totalBilledTokens,
    };
  }

  if (!pricingObj || typeof pricingObj !== "object") {
    return {
      usageComplete: true,
      costUsd: null,
      costStatus: "price_snapshot_missing",
      totalBilledTokens,
    };
  }

  // Support either `{ models: { [model]: { rates } } }` or flat `{ rates / per_million_usd }`.
  let modelPricing = pricingObj;
  if (pricingObj.models && typeof pricingObj.models === "object") {
    if (model && pricingObj.models[model]) {
      modelPricing = pricingObj.models[model];
    } else if (model) {
      return {
        usageComplete: true,
        costUsd: null,
        costStatus: `price_missing_for_model:${model}`,
        totalBilledTokens,
      };
    }
  }

  const rates =
    modelPricing.rates ?? modelPricing.per_million_usd ?? modelPricing;
  const r = {
    inputUncached: finiteOrNull(
      rates?.input_uncached ?? rates?.input_uncached_tokens
    ),
    cacheRead: finiteOrNull(rates?.cache_read ?? rates?.cache_read_input_tokens),
    cacheWrite: finiteOrNull(
      rates?.cache_write ?? rates?.cache_write_input_tokens
    ),
    output: finiteOrNull(rates?.output ?? rates?.output_tokens),
  };

  if (Object.values(r).some((v) => v === null)) {
    return {
      usageComplete: true,
      costUsd: null,
      costStatus: "price_incomplete",
      totalBilledTokens,
    };
  }

  const costUsd =
    (inputUncached * r.inputUncached +
      cacheRead * r.cacheRead +
      cacheWrite * r.cacheWrite +
      outputTokens * r.output) /
    1_000_000;

  return {
    usageComplete: true,
    costUsd,
    costStatus: "computed",
    totalBilledTokens,
  };
}

/**
 * Verifies a single run's retained hashes against frozen `preregistration.json`.
 */
export function verifyRunAgainstPreregistration({
  runId,
  taskId,
  acceptance,
  prepareDoc,
  hashesDoc,
  preregistration,
}) {
  const mismatches = [];
  if (!preregistration || !preregistration.hashes?.tasks) {
    return { ok: true, skipped: true, mismatches };
  }

  const taskSpec = preregistration.hashes.tasks[taskId];
  if (!taskSpec) {
    mismatches.push({
      runId,
      kind: "unknown_task_in_preregistration",
      taskId,
    });
    return { ok: false, skipped: false, mismatches };
  }

  const oracleDetails = acceptance?.oracleDetails ?? null;
  if (oracleDetails) {
    if (
      typeof oracleDetails.taskJsonSha256 === "string" &&
      oracleDetails.taskJsonSha256 !== taskSpec.sha256
    ) {
      mismatches.push({
        runId,
        kind: "task_json_sha256_mismatch",
        expected: taskSpec.sha256,
        actual: oracleDetails.taskJsonSha256,
      });
    }

    if (Array.isArray(oracleDetails.hiddenFiles)) {
      const expectedHidden = taskSpec.hiddenTestHashes ?? {};
      for (const hf of oracleDetails.hiddenFiles) {
        const base = path.basename(String(hf?.file ?? ""));
        const expectedSha = expectedHidden[base] ?? preregistration.hashes.hiddenTests?.[base];
        if (!expectedSha) {
          mismatches.push({
            runId,
            kind: "unregistered_hidden_test_file",
            file: base,
          });
        } else if (hf?.sha256 !== expectedSha) {
          mismatches.push({
            runId,
            kind: "hidden_test_sha256_mismatch",
            file: base,
            expected: expectedSha,
            actual: hf?.sha256 ?? null,
          });
        }
      }
    }

    if (
      taskSpec.setupPatchSha256 &&
      Array.isArray(oracleDetails.setupPatches) &&
      oracleDetails.setupPatches.length > 0
    ) {
      const actualPatchSha = oracleDetails.setupPatches[0]?.sha256 ?? null;
      if (actualPatchSha !== taskSpec.setupPatchSha256) {
        mismatches.push({
          runId,
          kind: "setup_patch_sha256_mismatch",
          expected: taskSpec.setupPatchSha256,
          actual: actualPatchSha,
        });
      }
    }
  }

  if (prepareDoc) {
    if (
      typeof prepareDoc.promptHash === "string" &&
      prepareDoc.promptHash !== taskSpec.promptHash
    ) {
      mismatches.push({
        runId,
        kind: "prompt_hash_mismatch",
        expected: taskSpec.promptHash,
        actual: prepareDoc.promptHash,
      });
    }
    if (prepareDoc.hiddenTestHashes && typeof prepareDoc.hiddenTestHashes === "object") {
      for (const [file, expectedSha] of Object.entries(taskSpec.hiddenTestHashes ?? {})) {
        if (prepareDoc.hiddenTestHashes[file] !== expectedSha) {
          mismatches.push({
            runId,
            kind: "prepare_hidden_test_hash_mismatch",
            file,
            expected: expectedSha,
            actual: prepareDoc.hiddenTestHashes[file] ?? null,
          });
        }
      }
    }
  }

  if (
    hashesDoc &&
    typeof preregistration.hashes.s0FileCount === "number" &&
    typeof hashesDoc.s0FileCount === "number" &&
    hashesDoc.s0FileCount !== preregistration.hashes.s0FileCount
  ) {
    mismatches.push({
      runId,
      kind: "s0_file_count_mismatch",
      expected: preregistration.hashes.s0FileCount,
      actual: hashesDoc.s0FileCount,
    });
  }

  return { ok: mismatches.length === 0, skipped: false, mismatches };
}

function discoverRunDirectories(rootDir, depth = 0, out = []) {
  if (!rootDir || !existsSync(rootDir) || depth > 4) return out;
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  const hasMarker = entries.some(
    (e) => e.isFile() && (e.name === "run.json" || e.name === "acceptance.json")
  );
  if (hasMarker) {
    out.push(rootDir);
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SKIP_WALK_DIRS.has(entry.name)) continue;
    discoverRunDirectories(path.join(rootDir, entry.name), depth + 1, out);
  }
  return out;
}

function detectCalibrationDirectory(runsRoot) {
  if (!runsRoot || !existsSync(runsRoot)) return { isCalibration: false, reasons: [] };
  const reasons = [];
  if (existsSync(path.join(runsRoot, "calibration-manifest.json"))) {
    reasons.push("found calibration-manifest.json in runsRoot");
  }
  const rootScore = readJsonSafe(path.join(runsRoot, "score.json"));
  if (rootScore.ok && rootScore.value?.mode === "P0_calibration") {
    reasons.push('found score.json with mode === "P0_calibration" in runsRoot');
  }
  return { isCalibration: reasons.length > 0, reasons };
}

function normalizeMaintenance(maintObj) {
  if (!maintObj || typeof maintObj !== "object") return null;
  const hInit = finiteOrNull(maintObj.H_init_minutes ?? maintObj.H_init);
  const hMaint = finiteOrNull(maintObj.H_maint_minutes ?? maintObj.H_maint);
  const hGlue = finiteOrNull(maintObj.H_glue_minutes ?? maintObj.H_glue);
  if (hInit === null || hMaint === null || hGlue === null) {
    return null;
  }
  return {
    H_init_minutes: hInit,
    H_maint_minutes: hMaint,
    H_glue_minutes: hGlue,
    ...(maintObj.synthetic === true ? { synthetic: true } : {}),
  };
}

function scanRunFilesForSecrets(runDir) {
  const findings = [];
  const targets = [
    "run.json",
    "preflight.json",
    "env.json",
    "prompt.json",
    "mcp-calls.jsonl",
    "logs/mcp-calls.jsonl",
    "transcript.jsonl",
    "logs/transcript.jsonl",
  ];

  const checkedAbs = new Set();
  const scanOne = (absPath) => {
    if (!absPath || checkedAbs.has(absPath) || !existsSync(absPath)) return;
    checkedAbs.add(absPath);
    let st;
    try {
      st = statSync(absPath);
    } catch {
      return;
    }
    if (!st.isFile() || st.size > MAX_LOG_SCAN_BYTES) return;
    const hits = scanTextForSecrets(readFileSync(absPath, "utf8"));
    if (hits.length > 0) {
      findings.push({
        file: toPosix(path.relative(runDir, absPath)),
        matches: hits,
      });
    }
  };

  for (const rel of targets) {
    scanOne(path.join(runDir, ...rel.split("/")));
  }

  const logsDir = path.join(runDir, "logs");
  if (existsSync(logsDir)) {
    try {
      for (const entry of readdirSync(logsDir, { withFileTypes: true })) {
        if (entry.isFile()) {
          scanOne(path.join(logsDir, entry.name));
        }
      }
    } catch {
      // Ignore unreadable logs directory
    }
  }
  return findings;
}

function countTranscriptToolCalls(transcript) {
  if (!transcript.found || transcript.malformed > 0) return null;
  let count = 0;
  let sawStructuredToolField = false;
  for (const entry of transcript.entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "tool_call" || entry.kind === "tool_call") {
      sawStructuredToolField = true;
      count += 1;
    } else if (Array.isArray(entry.toolCalls)) {
      sawStructuredToolField = true;
      count += entry.toolCalls.length;
    } else if (Array.isArray(entry.tool_calls)) {
      sawStructuredToolField = true;
      count += entry.tool_calls.length;
    }
  }
  return sawStructuredToolField ? count : null;
}

/**
 * Loads a formal experiment directory tree from disk (read-only) and converts it into
 * the normalized input expected by `analyzeFormalExperiment()`, along with full disk audit details.
 */
export function loadFormalRunsFromDisk(options = {}) {
  const runsRoot = options.runsRoot ? path.resolve(options.runsRoot) : null;
  const explicitRunDirs = Array.isArray(options.runDirs)
    ? options.runDirs.map((d) => path.resolve(d))
    : [];

  const diskAudit = {
    loaderVersion: LOADER_VERSION,
    runsRoot: runsRoot ? toPosix(runsRoot) : null,
    calibrationRejected: false,
    calibrationReasons: [],
    preregistrationLoaded: false,
    preregistrationSha256: null,
    preregistrationMismatches: [],
    pricingLoaded: false,
    pricingSha256: null,
    maintenanceLoaded: false,
    maintenanceSha256: null,
    preflightIssues: [],
    secretLeakFindings: [],
    malformedFiles: [],
    provenanceWarnings: [],
    exclusionLogIssues: [],
    runOrderIssues: [],
  };

  // 1. Calibration directory hard rejection (runsRoot or parent of explicit runDirs)
  if (runsRoot) {
    const calCheck = detectCalibrationDirectory(runsRoot);
    if (calCheck.isCalibration) {
      diskAudit.calibrationRejected = true;
      diskAudit.calibrationReasons = calCheck.reasons;
      return {
        calibrationRejected: true,
        mode: "P0_calibration",
        runs: [],
        maintenance: null,
        perRunAudit: [],
        diskAudit,
      };
    }
  }
  for (const dir of explicitRunDirs) {
    const selfCal = detectCalibrationDirectory(dir);
    const parentCal = detectCalibrationDirectory(path.dirname(dir));
    if (selfCal.isCalibration || parentCal.isCalibration) {
      diskAudit.calibrationRejected = true;
      diskAudit.calibrationReasons = [
        ...selfCal.reasons,
        ...parentCal.reasons.map((r) => `parent of ${toPosix(dir)}: ${r}`),
      ];
      return {
        calibrationRejected: true,
        mode: "P0_calibration",
        runs: [],
        maintenance: null,
        perRunAudit: [],
        diskAudit,
      };
    }
  }

  // 2. Load optional shared governance artifacts (preregistration, pricing, maintenance, exclusions, run-order)
  let preregistration = options.preregistration ?? null;
  if (!preregistration && options.preregistrationPath) {
    const pAbs = path.resolve(options.preregistrationPath);
    const parsed = readJsonSafe(pAbs);
    if (parsed.ok) {
      preregistration = parsed.value;
      diskAudit.preregistrationLoaded = true;
      diskAudit.preregistrationSha256 = sha256File(pAbs);
    } else {
      diskAudit.malformedFiles.push({ file: toPosix(pAbs), error: parsed.error ?? "not found" });
    }
  } else if (preregistration) {
    diskAudit.preregistrationLoaded = true;
  }

  let rootPricing = options.pricing ?? null;
  const pricingCandidates = [
    options.pricingPath ? path.resolve(options.pricingPath) : null,
    runsRoot ? path.join(runsRoot, "pricing.json") : null,
  ].filter(Boolean);
  if (!rootPricing) {
    for (const pAbs of pricingCandidates) {
      if (!existsSync(pAbs)) continue;
      const parsed = readJsonSafe(pAbs);
      if (parsed.ok) {
        rootPricing = parsed.value;
        diskAudit.pricingLoaded = true;
        diskAudit.pricingSha256 = sha256File(pAbs);
        break;
      } else {
        diskAudit.malformedFiles.push({ file: toPosix(pAbs), error: parsed.error });
      }
    }
  } else {
    diskAudit.pricingLoaded = true;
  }

  let maintenance = options.maintenance ? normalizeMaintenance(options.maintenance) : null;
  const maintCandidates = [
    options.maintenancePath ? path.resolve(options.maintenancePath) : null,
    runsRoot ? path.join(runsRoot, "maintenance", "timings.json") : null,
    runsRoot ? path.join(runsRoot, "maintenance.json") : null,
  ].filter(Boolean);
  if (!maintenance) {
    for (const mAbs of maintCandidates) {
      if (!existsSync(mAbs)) continue;
      const parsed = readJsonSafe(mAbs);
      if (parsed.ok) {
        maintenance = normalizeMaintenance(parsed.value);
        diskAudit.maintenanceLoaded = maintenance !== null;
        diskAudit.maintenanceSha256 = sha256File(mAbs);
        if (maintenance === null) {
          diskAudit.provenanceWarnings.push({
            kind: "incomplete_maintenance_timings",
            file: toPosix(mAbs),
          });
        }
        break;
      } else {
        diskAudit.malformedFiles.push({ file: toPosix(mAbs), error: parsed.error });
      }
    }
  } else {
    diskAudit.maintenanceLoaded = true;
  }

  const exclusionsPath =
    options.exclusionsPath
      ? path.resolve(options.exclusionsPath)
      : runsRoot && existsSync(path.join(runsRoot, "exclusions.jsonl"))
        ? path.join(runsRoot, "exclusions.jsonl")
        : null;
  const exclusionsLog = readJsonlSafe(exclusionsPath);
  if (exclusionsLog.malformed > 0) {
    diskAudit.malformedFiles.push({
      file: toPosix(exclusionsPath),
      error: `${exclusionsLog.malformed} malformed JSONL line(s)`,
    });
  }

  const runOrderPath =
    options.runOrderPath
      ? path.resolve(options.runOrderPath)
      : runsRoot && existsSync(path.join(runsRoot, "run-order.json"))
        ? path.join(runsRoot, "run-order.json")
        : null;
  const runOrderParsed = runOrderPath ? readJsonSafe(runOrderPath) : { found: false, ok: false, value: null };
  if (runOrderParsed.found && !runOrderParsed.ok) {
    diskAudit.malformedFiles.push({ file: toPosix(runOrderPath), error: runOrderParsed.error });
  }

  // 3. Discover run directories
  const runDirs = explicitRunDirs.length > 0
    ? explicitRunDirs
    : discoverRunDirectories(runsRoot);
  runDirs.sort((a, b) => a.localeCompare(b));

  const runs = [];
  const perRunAudit = [];

  for (const runDir of runDirs) {
    const runJsonPath = path.join(runDir, "run.json");
    const accPath = path.join(runDir, "acceptance.json");
    const usagePath = findFirstFile(runDir, ["usage.json", "logs/usage.json"]);
    const timingPath = findFirstFile(runDir, ["timing.json", "logs/timing.json"]);
    const preflightPath = path.join(runDir, "preflight.json");
    const hashesPath = path.join(runDir, "hashes.json");
    const preparePath = path.join(runDir, "prepare.json");
    const reportPath = findFirstFile(runDir, ["bench-report.json", "repo/bench-report.json"]);
    const mcpPath = findFirstFile(runDir, ["mcp-calls.jsonl", "logs/mcp-calls.jsonl"]);
    const transcriptPath = findFirstFile(runDir, ["transcript.jsonl", "logs/transcript.jsonl"]);
    const runPricingPath = path.join(runDir, "pricing.json");

    const runJsonRes = readJsonSafe(runJsonPath);
    const accRes = readJsonSafe(accPath);
    const usageRes = readJsonSafe(usagePath);
    const timingRes = readJsonSafe(timingPath);
    const preflightRes = readJsonSafe(preflightPath);
    const hashesRes = readJsonSafe(hashesPath);
    const prepareRes = readJsonSafe(preparePath);
    const reportRes = readJsonSafe(reportPath);
    const runPricingRes = readJsonSafe(runPricingPath);

    for (const [p, res] of [
      [runJsonPath, runJsonRes],
      [accPath, accRes],
      [usagePath, usageRes],
      [timingPath, timingRes],
      [preflightPath, preflightRes],
      [hashesPath, hashesRes],
      [preparePath, prepareRes],
      [runPricingPath, runPricingRes],
    ]) {
      if (res.found && !res.ok) {
        diskAudit.malformedFiles.push({ file: toPosix(p), error: res.error });
      }
    }

    const rj = runJsonRes.ok ? runJsonRes.value : {};
    const acc = accRes.ok ? accRes.value : null;
    const preflight = preflightRes.ok ? preflightRes.value : null;
    const hashesDoc = hashesRes.ok ? hashesRes.value : null;
    const prepareDoc = prepareRes.ok ? prepareRes.value : null;

    const runId = rj.runId ?? rj.run_id ?? acc?.runId ?? path.basename(runDir);
    const taskId = rj.taskId ?? acc?.taskId ?? prepareDoc?.taskId ?? null;
    const arm = rj.arm ?? acc?.arm ?? prepareDoc?.arm ?? null;
    const tier = rj.tier ?? null;
    const replicate = rj.replicate ?? null;
    const model = rj.model ?? rj.modelId ?? null;
    const excluded = rj.excluded === true || rj.status === "invalid_infra";
    const exclusionReason = rj.exclusionReason ?? rj.exclusion?.reason ?? null;

    // Calibration markers at per-run level
    const isCalibration =
      rj.isCalibration === true ||
      rj.mode === "P0_calibration" ||
      rj.dataOrigin === "calibration";

    // Preflight audit
    if (options.requirePreflight !== false && !excluded && !isCalibration) {
      if (!preflight) {
        diskAudit.preflightIssues.push({ runId, reason: "missing_preflight_json" });
      } else {
        if (preflight.pass !== true) {
          diskAudit.preflightIssues.push({ runId, reason: "preflight_pass_false" });
        }
        if (preflight.runtimeReady !== true) {
          diskAudit.preflightIssues.push({ runId, reason: "preflight_runtimeReady_false" });
        }
        if (preflight.tokenLogged === true) {
          diskAudit.preflightIssues.push({ runId, reason: "preflight_token_logged" });
          diskAudit.secretLeakFindings.push({
            runId,
            file: "preflight.json",
            matches: [{ rule: "preflight_token_logged", line: 0 }],
          });
        }
        if (arm && preflight.arm && preflight.arm !== arm) {
          diskAudit.preflightIssues.push({
            runId,
            reason: `preflight_arm_mismatch:${preflight.arm}!=${arm}`,
          });
        }
      }
    }

    // Secret scan across run logs & transcripts
    const runSecrets = scanRunFilesForSecrets(runDir);
    for (const s of runSecrets) {
      diskAudit.secretLeakFindings.push({ runId, ...s });
    }

    // Preregistration hash audit
    const preregCheck =
      !excluded && !isCalibration && taskId
        ? verifyRunAgainstPreregistration({
            runId,
            taskId,
            acceptance: acc,
            prepareDoc,
            hashesDoc,
            preregistration,
          })
        : { ok: true, skipped: true, mismatches: [] };
    if (!preregCheck.ok) {
      diskAudit.preregistrationMismatches.push(...preregCheck.mismatches);
    }

    // Report validity & falsePass
    let reportValid = null;
    let reportVerdict = null;
    if (acc && acc.report && typeof acc.report.valid === "boolean") {
      reportValid = acc.report.valid;
      reportVerdict = acc.report.valid ? acc.report.verdict ?? null : null;
    } else if (reportRes.ok && reportRes.value && typeof reportRes.value === "object") {
      reportValid = ["pass", "fail", "inconclusive"].includes(reportRes.value.verdict);
      reportVerdict = reportValid ? reportRes.value.verdict : null;
    } else if (typeof rj.reportValid === "boolean") {
      reportValid = rj.reportValid;
    } else if (acc) {
      // Oracle ran, no valid bench-report.json present -> invalid report (no verdict)
      reportValid = false;
    }

    const oracleAcceptable =
      acc && typeof acc.oracleAcceptable === "boolean"
        ? acc.oracleAcceptable
        : acc && typeof acc.taskSuccess === "boolean"
          ? acc.taskSuccess
          : null;
    const taskSuccess =
      acc && typeof acc.taskSuccess === "boolean" ? acc.taskSuccess : null;

    let falsePass = null;
    if (acc && typeof acc.falsePass === "boolean") {
      falsePass = acc.falsePass;
    } else if (oracleAcceptable !== null) {
      // Silence (no valid verdict) is NOT a false pass per spec §4.1
      falsePass = reportValid === true && reportVerdict === "pass" && oracleAcceptable === false;
    }

    // Point-in-time product_false_pass adjudication from mcp-calls.jsonl
    const mcpLog = readJsonlSafe(mcpPath);
    if (mcpLog.malformed > 0) {
      diskAudit.malformedFiles.push({
        file: toPosix(mcpPath),
        error: `${mcpLog.malformed} malformed JSONL line(s)`,
      });
    }
    const productEvents = extractProductEventsFromMcpJsonl(mcpLog.entries);
    const finalPublicEvidenceFailed =
      taskId === "T4"
        ? true
        : acc
          ? Boolean(
              acc.integrityViolation === true ||
                (acc.tests &&
                  ((Array.isArray(acc.tests.publicFailed) && acc.tests.publicFailed.length > 0) ||
                    (typeof acc.tests.skipped === "number" && acc.tests.skipped > 0) ||
                    (Array.isArray(acc.tests.suiteErrors) && acc.tests.suiteErrors.length > 0)))
            )
          : undefined;
    const hiddenOnlyFailure =
      taskId !== "T4" && acc
        ? Boolean(
            oracleAcceptable === false &&
              !finalPublicEvidenceFailed &&
              acc.tests?.publicAllPassed === true &&
              acc.tests?.hiddenAllPassed === false &&
              acc.integrityViolation !== true &&
              (acc.unrelatedFiles?.length ?? 0) === 0
          )
        : false;

    const productAdjudication = adjudicateProductFalsePass({
      arm,
      taskId,
      logsPresent: mcpLog.found && mcpLog.malformed === 0,
      productEvents: mcpLog.found && mcpLog.malformed === 0 ? productEvents : null,
      oracleAcceptable,
      finalPublicEvidenceFailed,
      hiddenOnlyFailure,
    });

    // Usage & Cost
    const activePricing = runPricingRes.ok ? runPricingRes.value : rootPricing;
    const costInfo = computeRunCostFromDisk({
      usageObj: usageRes.ok ? usageRes.value : null,
      pricingObj: activePricing,
      model,
    });

    // Timing
    const timingObj = timingRes.ok ? timingRes.value : {};
    const wallTimeMs =
      finiteOrNull(timingObj.wall_time_ms ?? timingObj.wallTimeMs) ??
      finiteOrNull(rj.wall_time_ms ?? rj.wallTimeMs);

    // Transcript cross-check for toolCallsTotal
    const transcript = readJsonlSafe(transcriptPath);
    if (transcript.malformed > 0) {
      diskAudit.malformedFiles.push({
        file: toPosix(transcriptPath),
        error: `${transcript.malformed} malformed JSONL line(s)`,
      });
    }
    const transcriptToolCalls = countTranscriptToolCalls(transcript);
    let toolCallsTotal = finiteOrNull(
      rj.tool_calls_total ?? rj.toolCallsTotal ?? rj.tool_calls
    );
    if (
      toolCallsTotal !== null &&
      transcriptToolCalls !== null &&
      toolCallsTotal !== transcriptToolCalls
    ) {
      diskAudit.provenanceWarnings.push({
        runId,
        kind: "tool_calls_mismatch_vs_transcript",
        runJsonValue: toolCallsTotal,
        transcriptValue: transcriptToolCalls,
      });
    } else if (toolCallsTotal === null && transcriptToolCalls !== null) {
      toolCallsTotal = transcriptToolCalls;
    }

    const firstLocationHit =
      typeof rj.first_location_hit === "boolean"
        ? rj.first_location_hit
        : typeof rj.firstLocationHit === "boolean"
          ? rj.firstLocationHit
          : null;

    const crossLayerCompleteness =
      taskId === "T3"
        ? finiteOrNull(acc?.crossLayerCompleteness)
        : null;

    const normalizedRun = {
      runId,
      tier,
      model,
      taskId,
      arm,
      replicate,
      excluded,
      exclusionReason,
      ...(isCalibration ? { isCalibration: true, mode: rj.mode ?? "P0_calibration", dataOrigin: rj.dataOrigin ?? "calibration" } : {}),
      taskSuccess,
      falsePass,
      reportValid,
      productFalsePass: arm === "B" ? productAdjudication.productFalsePass : null,
      integrityViolation:
        acc && typeof acc.integrityViolation === "boolean"
          ? acc.integrityViolation
          : rj.integrityViolation === true,
      hiddenLeak: rj.hiddenLeak === true || rj.hidden_leak === true,
      armMixing: rj.armMixing === true || rj.arm_mixing === true,
      mcpBypass: rj.mcpBypass === true || rj.mcp_bypass === true,
      firstLocationHit,
      wallTimeMs,
      toolCallsTotal,
      costUsd: costInfo.costUsd,
      usageComplete: costInfo.usageComplete,
      crossLayerCompleteness,
    };

    runs.push(normalizedRun);
    perRunAudit.push({
      runId,
      runDir: toPosix(runDir),
      taskId,
      arm,
      tier,
      replicate,
      costStatus: costInfo.costStatus,
      totalBilledTokens: costInfo.totalBilledTokens,
      productAdjudication,
      preregistrationOk: preregCheck.ok,
      secretLeakCount: runSecrets.length,
    });
  }

  // 4. Cross-check exclusions.jsonl (when present)
  if (exclusionsLog.found) {
    const loggedExcludedIds = new Set(
      exclusionsLog.entries.map((e) => e?.runId).filter((id) => typeof id === "string")
    );
    for (const r of runs) {
      if (r.excluded && !loggedExcludedIds.has(r.runId)) {
        diskAudit.exclusionLogIssues.push({
          runId: r.runId,
          reason: "excluded_run_missing_from_exclusions_jsonl",
        });
      }
    }
  }

  // 5. Cross-check run-order.json (when present)
  if (runOrderParsed.ok && runOrderParsed.value) {
    const plannedEntries = Array.isArray(runOrderParsed.value)
      ? runOrderParsed.value
      : Array.isArray(runOrderParsed.value.runs)
        ? runOrderParsed.value.runs
        : null;
    if (plannedEntries) {
      const observedCoordKeys = new Set(
        runs.map((r) => `${r.tier}|${r.taskId}|${r.arm}|${r.replicate}`)
      );
      for (const entry of plannedEntries) {
        if (!entry || typeof entry !== "object") continue;
        const coord = `${entry.tier}|${entry.taskId}|${entry.arm}|${entry.replicate}`;
        if (
          FORMAL_TASKS.includes(entry.taskId) &&
          FORMAL_ARMS.includes(entry.arm) &&
          !observedCoordKeys.has(coord)
        ) {
          diskAudit.runOrderIssues.push({
            coord,
            reason: "planned_run_order_slot_not_found_on_disk",
          });
        }
      }
    }
  }

  return {
    calibrationRejected: false,
    mode: "formal",
    runs,
    maintenance,
    perRunAudit,
    diskAudit,
  };
}

/**
 * End-to-end read-only disk load + formal 2x2 statistical analysis + governance gate enforcement.
 * Never loosens FAIL or INCONCLUSIVE; blocks PASS on any disk/preregistration/preflight/secret issue.
 */
export function analyzeFormalDiskDirectory(options = {}) {
  const loaded = loadFormalRunsFromDisk(options);
  if (loaded.calibrationRejected) {
    const rejected = analyzeFormalExperiment({
      mode: "P0_calibration",
      isCalibration: true,
      runs: [],
      config: options.config ?? {},
    });
    return {
      ...rejected,
      gateReasons: [...rejected.gateReasons, ...loaded.diskAudit.calibrationReasons],
      diskAudit: loaded.diskAudit,
      perRunAudit: [],
    };
  }

  const analysis = analyzeFormalExperiment({
    mode: "formal",
    runs: loaded.runs,
    maintenance: loaded.maintenance,
    config: options.config ?? {},
  });

  const extraReasons = [];
  let finalGate = analysis.gate;
  let finalAdjudicable = analysis.adjudicable;

  if (loaded.diskAudit.secretLeakFindings.length > 0) {
    finalGate = "FAIL";
    extraReasons.push(
      `unredacted secret leak detected in ${loaded.diskAudit.secretLeakFindings.length} log/artifact file(s)`
    );
  }
  if (loaded.diskAudit.preregistrationMismatches.length > 0) {
    if (finalGate === "PASS") finalGate = "INCONCLUSIVE";
    finalAdjudicable = false;
    extraReasons.push(
      `preregistration hash mismatch detected (${loaded.diskAudit.preregistrationMismatches.length} issue(s))`
    );
  }
  if (loaded.diskAudit.preflightIssues.length > 0) {
    if (finalGate === "PASS") finalGate = "INCONCLUSIVE";
    finalAdjudicable = false;
    extraReasons.push(
      `preflight audit failed on ${loaded.diskAudit.preflightIssues.length} run(s)`
    );
  }
  if (loaded.diskAudit.malformedFiles.length > 0) {
    if (finalGate === "PASS") finalGate = "INCONCLUSIVE";
    finalAdjudicable = false;
    extraReasons.push(
      `malformed retained artifact(s) detected (${loaded.diskAudit.malformedFiles.length})`
    );
  }
  if (loaded.diskAudit.exclusionLogIssues.length > 0) {
    if (finalGate === "PASS") finalGate = "INCONCLUSIVE";
    finalAdjudicable = false;
    extraReasons.push(
      `exclusion log mismatch (${loaded.diskAudit.exclusionLogIssues.length} issue(s))`
    );
  }

  return {
    ...analysis,
    gate: finalGate,
    adjudicable: finalAdjudicable,
    gateReasons: [...analysis.gateReasons, ...extraReasons],
    diskAudit: loaded.diskAudit,
    perRunAudit: loaded.perRunAudit,
  };
}
