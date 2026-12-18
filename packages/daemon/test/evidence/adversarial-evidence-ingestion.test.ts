import {
  mkdir,
  readFile,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeEvidenceBundleDigest,
  sha256,
} from "@pev/core";
import { DaemonMcpHttpClient, PEV_MCP_TOOLS } from "@pev/mcp";
import type {
  ExternalVerificationSession,
  PevEvidenceBundle,
} from "@pev/protocol";
import {
  PEV_DAEMON_MCP_TOOLS,
  PevDaemon,
  packEvidenceBundleFromDisk,
  type McpIngestCheckReportResult,
} from "../../src/index.js";
import {
  createM1TestHarness,
  makeVitestJson,
  parseToolPayload,
  seedCheckoutRepo,
} from "../fixtures/m1-checkout-harness.js";

const { activeDaemons, makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

describe("v0.3 M1: Atomic Evidence Packer (pev report pack), Path/mtime Anti-Forgery, and Session-Scoped Baselines", () => {
  it("Adversarial pev_ingest_check_report: blocks post-edit hash splicing onto old vitestJson, tampered mtime, cross-worktree bundle, forged/symlink paths, tampered digest, and validates clear MCP DX & legacy compat", async () => {
    // Schema parity & strict read-only guarantees
    expect(PEV_DAEMON_MCP_TOOLS).toEqual(PEV_MCP_TOOLS);
    for (const tool of PEV_DAEMON_MCP_TOOLS) {
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.annotations.destructiveHint).toBe(false);
      expect(tool.annotations.openWorldHint).toBe(false);
    }

    const root = await makeTempDir("pev-m1-adv-");
    const otherWorktree = await makeTempDir("pev-m1-other-wt-");
    const outsideDir = await makeTempDir("pev-m1-outside-");
    await seedCheckoutRepo(root);
    await seedCheckoutRepo(otherWorktree);

    const daemon = new PevDaemon({
      projectRoot: root,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    const mcp = new DaemonMcpHttpClient({
      port: daemon.port!,
      mcpToken: daemon.mcpToken,
    });

    const session = parseToolPayload<ExternalVerificationSession>(
      await mcp.callTool(
        "pev_begin_external_verify",
        {
          watchedFiles: [
            "server/checkout-service.ts",
            "contracts/checkout.openapi.json",
          ],
        },
        1
      )
    );
    expect(session.sessionBaselineFileCount).toBeGreaterThanOrEqual(4);

    // 1. Happy path: 2-arg evidenceBundleFile ingestion!
    const svcStat0 = await stat(path.join(root, "server", "checkout-service.ts"));
    const contractStat0 = await stat(path.join(root, "contracts", "checkout.openapi.json"));
    const testStart0 = Math.ceil(Math.max(svcStat0.mtimeMs, contractStat0.mtimeMs)) + 500;
    const vitestV0 = makeVitestJson(root, testStart0, true);
    await mkdir(path.join(root, ".pev", "reports"), { recursive: true });
    await writeFile(
      path.join(root, ".pev", "reports", "vitest-v0.json"),
      JSON.stringify(vitestV0),
      "utf8"
    );

    const pack0 = await packEvidenceBundleFromDisk({
      projectRoot: root,
      reportFile: ".pev/reports/vitest-v0.json",
      files: ["server/checkout-service.ts", "contracts/checkout.openapi.json"],
      contractFile: "contracts/checkout.openapi.json",
      outFile: ".pev/reports/bundle-v0.json",
      reportedAt: new Date(testStart0 + 200).toISOString(),
    });
    expect(pack0.ok).toBe(true);

    // ONLY 2 ARGUMENTS needed on MCP call!
    const happyIngest = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          evidenceBundleFile: ".pev/reports/bundle-v0.json",
        },
        2
      )
    );
    expect(happyIngest.ingested.attributionStatus).toBe("verified_match");
    expect(happyIngest.ingested.provenance.reportPath).toBe(".pev/reports/bundle-v0.json");
    expect(happyIngest.verification.summaryDimensions?.overallVerdict).toBe("passed");
    expect(
      happyIngest.verification.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "external_tests"
      )?.state
    ).toBe("passed");
    expect(
      happyIngest.verification.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "invariants"
      )?.state
    ).toBe("passed");
    expect(
      happyIngest.verification.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "api_contract"
      )?.state
    ).toBe("passed");

    // 2. Happy path: reportFile raw Vitest JSON ingestion
    const liveHashes0 = {
      "server/checkout-service.ts": sha256(
        await readFile(path.join(root, "server", "checkout-service.ts"), "utf8")
      ),
      "contracts/checkout.openapi.json": sha256(
        await readFile(path.join(root, "contracts", "checkout.openapi.json"), "utf8")
      ),
    };
    const reportFileIngest = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "vitest_json",
          worktreeRoot: root,
          fileHashes: liveHashes0,
          reportedAt: new Date(testStart0 + 250).toISOString(),
          reportFile: ".pev/reports/vitest-v0.json",
        },
        3
      )
    );
    expect(reportFileIngest.ingested.attributionStatus).toBe("verified_match");

    // 3. ADVERSARIAL ATTACK: Edit code AFTER testStart0 -> recompute FRESH SHA-256 -> splice OLD vitestJson!
    const svcPath = path.join(root, "server", "checkout-service.ts");
    await writeFile(
      svcPath,
      'export function payOrder() { return { status: "PAID", buggyDoubleDeduct: true }; }\n',
      "utf8"
    );
    const editedTimeSec = (testStart0 + 3_000) / 1000;
    await utimes(svcPath, editedTimeSec, editedTimeSec);
    const freshHashesAfterEdit = {
      "server/checkout-service.ts": sha256(await readFile(svcPath, "utf8")),
      "contracts/checkout.openapi.json": liveHashes0["contracts/checkout.openapi.json"],
    };

    // 3a. Inline splice attack (fresh hashes + old vitestJson) -> MUST BE INTERCEPTED!
    const inlineSplice = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "vitest_json",
          worktreeRoot: root,
          fileHashes: freshHashesAfterEdit,
          reportedAt: new Date(testStart0 + 4_000).toISOString(),
          vitestJson: vitestV0,
        },
        4
      )
    );
    expect(inlineSplice.ingested.attributionStatus).toBe("stale_report_timestamp");
    expect(inlineSplice.ingested.mismatchedFiles).toContain("server/checkout-service.ts");
    expect(inlineSplice.verification.summaryDimensions?.overallVerdict).toBe("inconclusive");

    // 3b. reportFile splice attack (fresh hashes + old reportFile) -> MUST BE INTERCEPTED!
    const reportFileSplice = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "vitest_json",
          worktreeRoot: root,
          fileHashes: freshHashesAfterEdit,
          reportedAt: new Date(testStart0 + 4_000).toISOString(),
          reportFile: ".pev/reports/vitest-v0.json",
        },
        5
      )
    );
    expect(reportFileSplice.ingested.attributionStatus).toBe("stale_report_timestamp");
    expect(reportFileSplice.verification.summaryDimensions?.overallVerdict).toBe("inconclusive");

    // 3c. Forged bundle JSON with valid recomputed bundleDigest + fresh hashes + fake startedAt + old vitestJson -> INTERCEPTED!
    const forgedTimeMs = testStart0 + 5_000;
    const svcStatEdited = await stat(svcPath);
    const forgedUnsigned: Omit<PevEvidenceBundle, "bundleDigest"> = {
      format: "pev.evidence.bundle",
      version: 1,
      source: "vitest_json",
      worktreeRoot: root,
      startedAt: new Date(forgedTimeMs).toISOString(),
      reportedAt: new Date(forgedTimeMs + 100).toISOString(),
      reportStartTimeMs: forgedTimeMs,
      fileHashes: freshHashesAfterEdit,
      fileMtimesMs: {
        "server/checkout-service.ts": svcStatEdited.mtimeMs,
        "contracts/checkout.openapi.json": contractStat0.mtimeMs,
      },
      vitestJson: vitestV0,
    };
    const forgedBundle: PevEvidenceBundle = {
      ...forgedUnsigned,
      bundleDigest: computeEvidenceBundleDigest(forgedUnsigned),
    };
    await writeFile(
      path.join(root, ".pev", "reports", "forged-splice.json"),
      JSON.stringify(forgedBundle, null, 2),
      "utf8"
    );
    const forgedSplice = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          evidenceBundleFile: ".pev/reports/forged-splice.json",
        },
        6
      )
    );
    expect(forgedSplice.ingested.attributionStatus).toBe("stale_report_timestamp");
    expect(forgedSplice.verification.summaryDimensions?.overallVerdict).toBe("inconclusive");

    // 4. ADVERSARIAL ATTACK: Tampered disk mtime (utimes backdated) after valid pack -> INTERCEPTED!
    const freshTestStart = Math.ceil(svcStatEdited.mtimeMs) + 500;
    await writeFile(
      path.join(root, ".pev", "reports", "vitest-v1.json"),
      JSON.stringify(makeVitestJson(root, freshTestStart, true)),
      "utf8"
    );
    const pack1 = await packEvidenceBundleFromDisk({
      projectRoot: root,
      reportFile: ".pev/reports/vitest-v1.json",
      files: ["server/checkout-service.ts", "contracts/checkout.openapi.json"],
      outFile: ".pev/reports/bundle-v1.json",
      reportedAt: new Date(freshTestStart + 200).toISOString(),
    });
    expect(pack1.ok).toBe(true);

    // Backdate mtime by 10 seconds without touching file content
    const backdatedSec = (svcStatEdited.mtimeMs - 10_000) / 1000;
    await utimes(svcPath, backdatedSec, backdatedSec);
    const tamperedMtimeRes = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          evidenceBundleFile: ".pev/reports/bundle-v1.json",
        },
        7
      )
    );
    expect(tamperedMtimeRes.ingested.attributionStatus).toBe("stale_report_timestamp");
    expect(tamperedMtimeRes.ingested.attributionReason).toContain("diverged");

    // 5. ADVERSARIAL ATTACK: Cross-worktree bundle copied into active project -> worktree_mismatch!
    const otherSvcStat = await stat(
      path.join(otherWorktree, "server", "checkout-service.ts")
    );
    const otherStart = Math.ceil(otherSvcStat.mtimeMs) + 500;
    await mkdir(path.join(otherWorktree, ".pev", "reports"), { recursive: true });
    await writeFile(
      path.join(otherWorktree, ".pev", "reports", "vitest.json"),
      JSON.stringify(makeVitestJson(otherWorktree, otherStart, true)),
      "utf8"
    );
    const otherPack = await packEvidenceBundleFromDisk({
      projectRoot: otherWorktree,
      reportFile: ".pev/reports/vitest.json",
      files: ["server/checkout-service.ts", "contracts/checkout.openapi.json"],
      reportedAt: new Date(otherStart + 200).toISOString(),
    });
    expect(otherPack.ok).toBe(true);
    if (otherPack.ok) {
      await writeFile(
        path.join(root, ".pev", "reports", "cross-wt-bundle.json"),
        JSON.stringify(otherPack.bundle, null, 2),
        "utf8"
      );
      const crossWt = parseToolPayload<McpIngestCheckReportResult>(
        await mcp.callTool(
          "pev_ingest_check_report",
          {
            changeId: session.verificationId,
            evidenceBundleFile: ".pev/reports/cross-wt-bundle.json",
          },
          8
        )
      );
      expect(crossWt.ingested.attributionStatus).toBe("worktree_mismatch");
      expect(crossWt.verification.summaryDimensions?.overallVerdict).toBe("inconclusive");
    }

    // 6. ADVERSARIAL ATTACK: Tampered bundleDigest -> malformed!
    if (pack1.ok) {
      const brokenDigest = {
        ...pack1.bundle,
        bundleDigest: "0".repeat(64),
      };
      await writeFile(
        path.join(root, ".pev", "reports", "broken-digest.json"),
        JSON.stringify(brokenDigest, null, 2),
        "utf8"
      );
      const digestRes = parseToolPayload<McpIngestCheckReportResult>(
        await mcp.callTool(
          "pev_ingest_check_report",
          {
            changeId: session.verificationId,
            evidenceBundleFile: ".pev/reports/broken-digest.json",
          },
          9
        )
      );
      expect(digestRes.ingested.attributionStatus).toBe("malformed");
      expect(digestRes.ingested.attributionReason).toContain("bundleDigest");
    }

    // 7. ADVERSARIAL ATTACK: Forged bundle/report paths (traversal, .pev/daemon.json, .git, symlink/junction escape, ENOENT)
    await writeFile(
      path.join(outsideDir, "outside-bundle.json"),
      JSON.stringify({ secret: "DO_NOT_READ" }),
      "utf8"
    );
    const linkDir = path.join(root, "linked-reports");
    await symlink(
      outsideDir,
      linkDir,
      process.platform === "win32" ? "junction" : "dir"
    );

    for (const badPath of [
      "../outside-bundle.json",
      ".pev/daemon.json",
      ".pev/journal/entries.json",
      ".git/HEAD",
      "linked-reports/outside-bundle.json",
      ".pev/reports/does-not-exist.json",
    ]) {
      const badBundleRpc = await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          evidenceBundleFile: badPath,
        },
        10
      );
      const res = badBundleRpc.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).not.toContain(daemon.mcpToken);
      expect(res.content[0]?.text).not.toContain("DO_NOT_READ");
    }

    // Same containment guard for reportFile!
    const badReportFileRpc = await mcp.callTool(
      "pev_ingest_check_report",
      {
        changeId: session.verificationId,
        source: "vitest_json",
        worktreeRoot: root,
        fileHashes: freshHashesAfterEdit,
        reportedAt: new Date().toISOString(),
        reportFile: "linked-reports/outside-bundle.json",
      },
      11
    );
    expect((badReportFileRpc.result as { isError?: boolean }).isError).toBe(true);

    // 8. Clear MCP parameter DX & validation checks + legacy inline backward compatibility
    const missingBothRpc = await mcp.callTool(
      "pev_ingest_check_report",
      { changeId: session.verificationId },
      12
    );
    expect(missingBothRpc.error?.code).toBe(-32602);
    expect(missingBothRpc.error?.message).toContain("evidenceBundleFile");
    expect(missingBothRpc.error?.message).toContain("source");
    expect(missingBothRpc.error?.message).toContain("vitest_json");

    const conflictBundleRpc = await mcp.callTool(
      "pev_ingest_check_report",
      {
        changeId: session.verificationId,
        evidenceBundleFile: ".pev/reports/bundle-v1.json",
        vitestJson: "{}",
      },
      13
    );
    expect(conflictBundleRpc.error?.code).toBe(-32602);
    expect(conflictBundleRpc.error?.message).toContain("omit inline fields");

    const conflictReportAndInlineRpc = await mcp.callTool(
      "pev_ingest_check_report",
      {
        changeId: session.verificationId,
        source: "vitest_json",
        worktreeRoot: root,
        fileHashes: freshHashesAfterEdit,
        reportedAt: new Date().toISOString(),
        reportFile: ".pev/reports/vitest-v1.json",
        vitestJson: "{}",
      },
      14
    );
    expect(conflictReportAndInlineRpc.error?.code).toBe(-32602);
    expect(conflictReportAndInlineRpc.error?.message).toContain("not both");

    // Legacy v0.2 inline payload WITHOUT startedAt / reportStartTimeMs / evidenceBundleFile still works!
    const legacyInline = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "structured_report",
          worktreeRoot: root,
          fileHashes: freshHashesAfterEdit,
          reportedAt: new Date().toISOString(),
          tests: [
            {
              testId: "payment.idempotency.deduct-once",
              name: "legacy inline test",
              status: "passed",
              invariantIds: ["inventory-deduct-once"],
            },
          ],
        },
        15
      )
    );
    expect(legacyInline.ingested.attributionStatus).toBe("verified_match");
  });
});
