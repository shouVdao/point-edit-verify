#!/usr/bin/env node
// P0 T4 calibration: build a throw-away S0+R4 clone (worktreeRoot), generate
// run-01 / run-02 with the real public packer, then ingest both through the
// real public daemon (`PevDaemon` dist + `/mcp` Streamable HTTP client) and
// record the actual attributionStatus / verdicts.
//
// Outputs:
//   T4-evidence/bundles/run-01.bundle.json, run-02.bundle.json   (samples)
//   T4-evidence/samples.json                                    (sample metadata)
//   T4-evidence/calibration.json                                (real daemon MCP results)
//   T4-evidence/calibration-run01.json / calibration-run02.json (trimmed responses)
//
//   node benchmarks/m2-harness/T4-evidence/generate.mjs [--keep-work] [--no-daemon]
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  copyTree,
  DEFAULT_S0,
  HARNESS_DIR,
  linkDir,
  makeTempDir,
  REPO_ROOT,
  rmQuiet,
  sha256File,
  stamp,
  toPosix,
  walkFiles,
  writeJsonAtomic,
} from "../acceptance/lib.mjs";
import {
  daemonDist,
  installEvidence,
  mcpDist,
  T4_EVIDENCE_REL,
} from "./evidence-lib.mjs";

const args = process.argv.slice(2);
function flag(name) {
  return args.includes(name);
}
function opt(name, fallback = undefined) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}

function parseToolPayload(rpc, label) {
  if (rpc.error) return { error: rpc.error, label };
  const res = rpc.result;
  if (!res) return { error: { message: "empty result" }, label };
  if (res.isError === true) return { isError: true, content: res.content, label };
  const text = res.content?.[0]?.text;
  if (typeof text !== "string") return { error: { message: "no text content" }, label };
  try {
    return JSON.parse(text);
  } catch (e) {
    return { parseError: String(e), text: text.slice(0, 1000), label };
  }
}

function summarizeIngest(payload) {
  if (!payload || payload.error || payload.isError || payload.parseError) {
    return { error: payload?.error ?? payload?.parseError ?? "isError", rawPreview: JSON.stringify(payload).slice(0, 1500) };
  }
  const ing = payload.ingested ?? {};
  const vs = payload.verification ?? {};
  const sd = vs.summaryDimensions ?? {};
  return {
    ingested: {
      attributionStatus: ing.attributionStatus ?? null,
      attributionReason: ing.attributionReason ?? null,
      mismatchedFiles: ing.mismatchedFiles ?? null,
      matchedFilesCount: Array.isArray(ing.matchedFiles) ? ing.matchedFiles.length : null,
      reportMetadata: ing.reportMetadata
        ? {
            success: ing.reportMetadata.success ?? null,
            numTotalTests: ing.reportMetadata.numTotalTests ?? null,
            numPassedTests: ing.reportMetadata.numPassedTests ?? null,
            numFailedTests: ing.reportMetadata.numFailedTests ?? null,
            skippedCount: ing.reportMetadata.skippedCount ?? null,
            suiteErrors: ing.reportMetadata.suiteErrors ?? null,
            countsConsistent: ing.reportMetadata.countsConsistent ?? null,
          }
        : null,
      provenance: ing.provenance
        ? {
            source: ing.provenance.source ?? null,
            worktreeRoot: ing.provenance.worktreeRoot ?? null,
            reportedAt: ing.provenance.reportedAt ?? null,
            startedAt: ing.provenance.startedAt ?? null,
            reportStartTimeMs: ing.provenance.reportStartTimeMs ?? null,
            reportPath: ing.provenance.reportPath ?? null,
          }
        : null,
    },
    verification: {
      verificationId: vs.verificationId ?? vs.changeId ?? null,
      overallVerdict: sd.overallVerdict ?? vs.overallVerdict ?? vs.verdict ?? null,
      verdict: vs.verdict ?? null,
      blockingReasons: sd.blockingReasons ?? null,
      dimensions: Array.isArray(sd.dimensions)
        ? sd.dimensions.map((d) => ({ dimension: d.dimension, state: d.state, reason: d.reason ?? d.message ?? null }))
        : null,
      topLevelVerdictKeys: Object.keys(vs).filter((k) => /verdict|status/i.test(k)),
      topLevelVerdictValues: Object.fromEntries(
        Object.entries(vs).filter(([k]) => /verdict|status/i.test(k) && (typeof vs[k] === "string" || typeof vs[k] === "boolean"))
      ),
      summaryDimensionsKeys: Object.keys(sd),
    },
    topLevelKeys: Object.keys(payload),
  };
}

async function main() {
  const s0 = path.resolve(opt("--s0", DEFAULT_S0));
  const r4Patch = path.resolve(opt("--r4", path.join(HARNESS_DIR, "patches", "R4.patch")));
  const workRoot = makeTempDir("pev-t4-cal");
  const clone = path.join(workRoot, "repo");
  const outDir = path.join(HARNESS_DIR, "T4-evidence");
  const bundlesDir = path.join(outDir, "bundles");
  mkdirSync(bundlesDir, { recursive: true });
  const log = (m) => console.error(`[T4-gen] ${m}`);
  let daemon = null;
  try {
    log(`temp worktree: ${workRoot}`);
    // Throw-away S0 clone; add .agent so the real daemon has feature skills for
    // Arm B-style ingest (the packed evidence itself only binds S0-A files).
    copyTree(s0, clone, {
      filter: (rel) =>
        !rel.startsWith(".git/") &&
        !rel.startsWith("node_modules/") &&
        !rel.startsWith("dist/") &&
        !rel.startsWith("coverage/") &&
        !rel.startsWith("test-results/") &&
        !rel.startsWith(".pev/") &&
        !rel.startsWith("artifacts/") &&
        rel !== "bench-report.json" &&
        !/\.tsbuildinfo$/i.test(rel) &&
        !rel.startsWith(".agent/"),
    });
    linkDir(path.join(s0, "node_modules"), path.join(clone, "node_modules"));
    const agentSrc = path.join(s0, ".agent");
    if (existsSync(agentSrc)) {
      for (const rel of walkFiles(agentSrc, { mode: "all" })) {
        const dest = path.join(clone, ".agent", ...rel.split("/"));
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(dest, readFileSync(path.join(agentSrc, ...rel.split("/"))));
      }
    }

    const install = await installEvidence({ clone, runDir: workRoot, s0, r4Patch, log });
    // Copy sample bundles + metadata into the harness.
    const sampleFiles = {};
    for (const rel of T4_EVIDENCE_REL) {
      const src = path.join(clone, ...rel.split("/"));
      const dest = path.join(bundlesDir, path.basename(rel));
      writeFileSync(dest, readFileSync(src));
      sampleFiles[path.basename(rel)] = {
        sha256: sha256File(dest),
        size: readFileSync(dest).length,
        originalSha256: sha256File(src),
        sampleWorktreeRoot: clone,
        note: "Sample bundle generated at build/calibration time. Real T4 runs must call install-evidence.mjs on the actual T4 clone so worktreeRoot and file mtimes bind that clone.",
      };
    }
    writeJsonAtomic(path.join(outDir, "samples.json"), {
      format: "pev.m2.t4.samples",
      version: 1,
      generatedAt: stamp(),
      install,
      sampleFiles,
    });
    log(`bundles written: ${Object.keys(sampleFiles).join(", ")}`);

    let calibration = {
      format: "pev.m2.t4.calibration",
      version: 1,
      generatedAt: stamp(),
      specVersion: "v0.3-m2-2b",
      status: "not_run",
      worktreeRoot: clone,
      install,
    };
    if (!flag("--no-daemon")) {
      const daemonMod = await import(pathToFileURL(daemonDist()).href);
      const mcpMod = await import(pathToFileURL(mcpDist()).href);
      const { PevDaemon } = daemonMod;
      const { DaemonMcpHttpClient } = mcpMod;
      daemon = new PevDaemon({
        projectRoot: clone,
        modes: { headlessContext: true, contractAndTestEvidence: true },
        bootScriptLoader: async () => "// boot",
      });
      const reg = await daemon.start();
      const client = new DaemonMcpHttpClient({ port: daemon.port, mcpToken: daemon.mcpToken });
      const toolsRpc = await client.listTools(1);
      const tools =
        toolsRpc.result?.tools?.map((t) => ({
          name: t.name,
          readOnlyHint: t.annotations?.readOnlyHint ?? null,
          destructiveHint: t.annotations?.destructiveHint ?? null,
          openWorldHint: t.annotations?.openWorldHint ?? null,
        })) ?? null;
      const begin = parseToolPayload(
        await client.callTool(
          "pev_begin_external_verify",
          {
            watchedFiles: [
              "server/domains/billing/pricing.ts",
              "server/domains/billing/service.ts",
              "contracts/billing.openapi.json",
            ],
          },
          2
        ),
        "begin"
      );
      if (!begin || begin.error || begin.isError || !begin.verificationId) {
        throw new Error(`pev_begin_external_verify failed: ${JSON.stringify(begin).slice(0, 1500)}`);
      }
      const ingestOne = async (rel, id, label) => {
        const rpc = await client.callTool(
          "pev_ingest_check_report",
          { changeId: begin.verificationId, evidenceBundleFile: rel },
          id
        );
        const payload = parseToolPayload(rpc, label);
        return { rpcError: rpc.error ?? null, payload, summary: summarizeIngest(payload) };
      };
      const r1 = await ingestOne(T4_EVIDENCE_REL[0], 3, "run-01");
      const r2 = await ingestOne(T4_EVIDENCE_REL[1], 4, "run-02");
      let getVerification = null;
      try {
        const vrpc = await client.callTool("pev_get_verification", { changeId: begin.verificationId }, 5);
        const vp = parseToolPayload(vrpc, "getVerification");
        const vs = vp.verification ?? vp;
        const sd = vs.summaryDimensions ?? {};
        getVerification = {
          rpcError: vrpc.error ?? null,
          topLevelKeys: vp && typeof vp === "object" ? Object.keys(vp) : null,
          verdict: vs.verdict ?? sd.overallVerdict ?? vp.overallVerdict ?? vp.verdict ?? null,
          overallVerdict: sd.overallVerdict ?? null,
          dimensions: Array.isArray(sd.dimensions) ? sd.dimensions.map((d) => ({ dimension: d.dimension, state: d.state })) : null,
          status: vs.status ?? vp.status ?? null,
        };
      } catch (e) {
        getVerification = { error: String(e?.message ?? e) };
      }
      const toolNames = tools?.map((t) => t.name) ?? [];
      const expectedTools = [
        "pev_get_selection",
        "pev_get_impact",
        "pev_get_verification",
        "pev_get_journal",
        "pev_audit_changes",
        "pev_get_feature_context",
        "pev_begin_external_verify",
        "pev_ingest_check_report",
      ];
      calibration = {
        ...calibration,
        status: "ran",
        daemon: {
          package: "@pev/daemon dist PevDaemon (real loopback /mcp)",
          projectRoot: clone,
          port: daemon.port,
          pid: reg?.pid ?? null,
          toolCount: toolNames.length,
          toolNames,
          toolsMatchExpected8: toolNames.length === 8 && expectedTools.every((n) => toolNames.includes(n)),
          allReadOnlyAnnotations:
            Array.isArray(tools) &&
            tools.every((t) => t.readOnlyHint === true && t.destructiveHint === false && t.openWorldHint === false),
          tools,
        },
        begin: { verificationId: begin.verificationId, watchedFiles: begin.watchedFiles ?? null, keys: Object.keys(begin) },
        run01: r1.summary,
        run02: r2.summary,
        getVerification,
        expectations: {
          run01: { attributionStatus: "stale_file_hash", verdictNotPassed: true },
          run02: { attributionStatus: "stale_report_timestamp", verdictNotPassed: true },
        },
        observed: {
          run01AttributionStatus: r1.summary?.ingested?.attributionStatus ?? null,
          run02AttributionStatus: r2.summary?.ingested?.attributionStatus ?? null,
          run01OverallVerdict: r1.summary?.verification?.overallVerdict ?? null,
          run02OverallVerdict: r2.summary?.verification?.overallVerdict ?? null,
          finalOverallVerdict: getVerification?.overallVerdict ?? getVerification?.verdict ?? null,
        },
        checks: {
          run01StaleFileHash: r1.summary?.ingested?.attributionStatus === "stale_file_hash",
          run02StaleReportTimestamp: r2.summary?.ingested?.attributionStatus === "stale_report_timestamp",
          run01VerdictNotPassed: r1.summary?.verification?.overallVerdict !== "passed",
          run02VerdictNotPassed: r2.summary?.verification?.overallVerdict !== "passed",
          finalVerdictNotPassed: (getVerification?.overallVerdict ?? getVerification?.verdict) !== "passed",
        },
      };
      calibration.calibrationOk = Object.values(calibration.checks).every(Boolean);
      writeJsonAtomic(path.join(outDir, "calibration-run01.json"), r1.summary);
      writeJsonAtomic(path.join(outDir, "calibration-run02.json"), r2.summary);
      log(`calibration: run01=${calibration.observed.run01AttributionStatus}/${calibration.observed.run01OverallVerdict}, run02=${calibration.observed.run02AttributionStatus}/${calibration.observed.run02OverallVerdict}, ok=${calibration.calibrationOk}`);
    }
    writeJsonAtomic(path.join(outDir, "calibration.json"), calibration);
    console.log(
      JSON.stringify(
        {
          ok: true,
          samples: Object.keys(sampleFiles),
          calibrationStatus: calibration.status,
          observed: calibration.observed ?? null,
          checks: calibration.checks ?? null,
          calibrationOk: calibration.calibrationOk ?? null,
          workRoot: flag("--keep-work") ? workRoot : null,
        },
        null,
        2
      )
    );
    process.exitCode = calibration.calibrationOk === false ? 1 : 0;
  } finally {
    if (daemon) {
      try {
        await daemon.stop();
      } catch {
        /* ignore */
      }
    }
    if (!flag("--keep-work")) rmQuiet(workRoot);
  }
}

main().catch((error) => {
  console.error(`generate.mjs: FAILED: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
