import {
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonMcpHttpClient } from "@pev/mcp";
import type {
  ExternalVerificationSession,
  VerificationEvidence,
  WriteAuditReport,
} from "@pev/protocol";
import {
  PevDaemon,
  packEvidenceBundleFromDisk,
  type McpIngestCheckReportResult,
} from "../../src/index.js";
import {
  createM1TestHarness,
  parseToolPayload,
  seedCheckoutRepo,
} from "../fixtures/m1-checkout-harness.js";

const { activeDaemons, makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

describe("v0.3 M1: Atomic Evidence Packer (pev report pack), Path/mtime Anti-Forgery, and Session-Scoped Baselines", () => {
  it("Session-scoped file baseline non-interference: two+ consecutive sessions on ONE PevDaemon isolate OpenAPI diff and pev_audit_changes without cross-talk while preserving startup-baseline fallback", async () => {
    const root = await makeTempDir("pev-m1-multi-session-");
    await seedCheckoutRepo(root);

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

    // Write an unrelated artifact AFTER daemon start and BEFORE Session 1 (reproduces T5 R2 drift!)
    await mkdir(path.join(root, "artifacts"), { recursive: true });
    await writeFile(
      path.join(root, "artifacts", "pev-session.json"),
      '{"session":"pre-existing"}\n',
      "utf8"
    );

    // ================= ROUND 1 (Session 1) =================
    const s1 = parseToolPayload<ExternalVerificationSession>(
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

    // Round 1 edits: mutate checkout-service.ts AND add a new required response field `receiptId` (backward-compatible addition!)
    await writeFile(
      path.join(root, "server", "checkout-service.ts"),
      'export function payOrder() { return { status: "PAID", receiptId: "rcpt_1" }; }\n',
      "utf8"
    );
    const contractPath = path.join(root, "contracts", "checkout.openapi.json");
    const specV0 = JSON.parse(await readFile(contractPath, "utf8")) as Record<string, any>;
    const specV1 = structuredClone(specV0);
    specV1.paths["/api/orders/{orderId}/pay"].post.responses["200"].content[
      "application/json"
    ].schema.required.push("receiptId");
    specV1.paths["/api/orders/{orderId}/pay"].post.responses["200"].content[
      "application/json"
    ].schema.properties.receiptId = { type: "string" };
    await writeFile(contractPath, JSON.stringify(specV1, null, 2), "utf8");

    // Round 1 contract diff -> passed (compatible addition relative to Session 1 baseline)
    const r1ContractPack = await packEvidenceBundleFromDisk({
      projectRoot: root,
      files: ["server/checkout-service.ts", "contracts/checkout.openapi.json"],
      contractFile: "contracts/checkout.openapi.json",
      outFile: ".pev/reports/r1-contract.json",
    });
    expect(r1ContractPack.ok).toBe(true);
    const r1Ingest = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: s1.verificationId,
          evidenceBundleFile: ".pev/reports/r1-contract.json",
        },
        2
      )
    );
    expect(
      r1Ingest.verification.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "api_contract"
      )?.state
    ).toBe("passed");

    // Round 1 write_audit with changeId=s1.verificationId: pre-session artifacts/pev-session.json MUST NOT trigger out_of_scope_write!
    const r1Audit = parseToolPayload<WriteAuditReport>(
      await mcp.callTool(
        "pev_audit_changes",
        {
          allowedFiles: [
            "server/checkout-service.ts",
            "contracts/checkout.openapi.json",
          ],
          changeId: s1.verificationId,
        },
        3
      )
    );
    expect(r1Audit.passed).toBe(true);
    expect(
      r1Audit.findings.filter((f) => f.kind === "out_of_scope_write")
    ).toEqual([]);

    // ================= ROUND 2 (Session 2, SAME DAEMON PROCESS!) =================
    const s2 = parseToolPayload<ExternalVerificationSession>(
      await mcp.callTool(
        "pev_begin_external_verify",
        {
          watchedFiles: [
            "src/features/checkout/PayButton.tsx",
            "contracts/checkout.openapi.json",
          ],
        },
        4
      )
    );

    // Round 2 edits ONLY PayButton.tsx first (does NOT touch server/checkout-service.ts from Round 1)
    await writeFile(
      path.join(root, "src", "features", "checkout", "PayButton.tsx"),
      'export function PayButton() { return <button className="px-8 py-2">Pay</button>; }\n',
      "utf8"
    );

    // Round 2 write_audit: Round 1's edits (checkout-service.ts, checkout.openapi.json) & pre-session artifact MUST NOT bleed into Session 2!
    const r2AuditClean = parseToolPayload<WriteAuditReport>(
      await mcp.callTool(
        "pev_audit_changes",
        {
          allowedFiles: ["src/features/checkout/PayButton.tsx"],
          changeId: s2.verificationId,
        },
        5
      )
    );
    expect(r2AuditClean.passed).toBe(true);
    expect(
      r2AuditClean.findings.filter((f) => f.kind === "out_of_scope_write")
    ).toEqual([]);

    // NEGATIVE PROOF A (OpenAPI diff isolation):
    // In Round 2, revert checkout.openapi.json back to Daemon startup specV0 (which REMOVES required `receiptId` that existed at Session 2 start!).
    // If Daemon mistakenly diffed against startup baseline, specV0 === specV0 would falsely PASS!
    // With session-scoped baseline (specV1 -> specV0), removing required `receiptId` MUST FAIL!
    await writeFile(contractPath, JSON.stringify(specV0, null, 2), "utf8");
    const r2BreakingPack = await packEvidenceBundleFromDisk({
      projectRoot: root,
      files: [
        "src/features/checkout/PayButton.tsx",
        "contracts/checkout.openapi.json",
      ],
      contractFile: "contracts/checkout.openapi.json",
      outFile: ".pev/reports/r2-contract.json",
    });
    expect(r2BreakingPack.ok).toBe(true);
    const r2Ingest = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: s2.verificationId,
          evidenceBundleFile: ".pev/reports/r2-contract.json",
        },
        6
      )
    );
    const r2ContractDim = r2Ingest.verification.summaryDimensions?.dimensions.find(
      (d) => d.dimension === "api_contract"
    );
    expect(r2ContractDim?.state).toBe("failed");
    expect(r2ContractDim?.summary).toContain("receiptId");
    expect(r2Ingest.verification.summaryDimensions?.overallVerdict).toBe("failed");

    // ================= ROUND 3 (Session 3, SAME DAEMON PROCESS!) =================
    // First introduce a breaking change relative to Daemon startup (remove `replayed` from both properties & required) before Session 3 starts
    const specV2BrokenVsStartup = structuredClone(specV0);
    const r200Schema =
      specV2BrokenVsStartup.paths["/api/orders/{orderId}/pay"].post.responses["200"]
        .content["application/json"].schema;
    delete r200Schema.properties.replayed;
    r200Schema.required = r200Schema.required.filter((f: string) => f !== "replayed");
    await writeFile(
      contractPath,
      JSON.stringify(specV2BrokenVsStartup, null, 2),
      "utf8"
    );

    const s3 = parseToolPayload<ExternalVerificationSession>(
      await mcp.callTool(
        "pev_begin_external_verify",
        { watchedFiles: ["contracts/checkout.openapi.json"] },
        7
      )
    );

    // NEGATIVE PROOF B (Prior breaking state does NOT cross-contaminate Session 3):
    // In Session 3, add a compatible optional field `traceId` on top of Session 3's baseline.
    const specV3 = structuredClone(specV2BrokenVsStartup);
    specV3.paths["/api/orders/{orderId}/pay"].post.responses["200"].content[
      "application/json"
    ].schema.properties.traceId = { type: "string" };
    await writeFile(contractPath, JSON.stringify(specV3, null, 2), "utf8");

    const r3Pack = await packEvidenceBundleFromDisk({
      projectRoot: root,
      files: ["contracts/checkout.openapi.json"],
      contractFile: "contracts/checkout.openapi.json",
      outFile: ".pev/reports/r3-contract.json",
    });
    expect(r3Pack.ok).toBe(true);
    const r3Ingest = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: s3.verificationId,
          evidenceBundleFile: ".pev/reports/r3-contract.json",
        },
        8
      )
    );
    expect(
      r3Ingest.verification.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "api_contract"
      )?.state
    ).toBe("passed");

    // Verify Session 1 verification evidence was NOT overwritten by Session 2 or Session 3!
    const s1Ver = parseToolPayload<VerificationEvidence>(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: s1.verificationId },
        9
      )
    );
    expect(
      s1Ver.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "api_contract"
      )?.state
    ).toBe("passed");

    // PRESERVED LEGACY BEHAVIOR: calling pev_audit_changes WITHOUT changeId still diffs against Daemon startup baseline
    const legacyAudit = parseToolPayload<WriteAuditReport>(
      await mcp.callTool(
        "pev_audit_changes",
        { allowedFiles: ["src/features/checkout/PayButton.tsx"] },
        10
      )
    );
    expect(legacyAudit.passed).toBe(false);
    expect(
      legacyAudit.findings.some(
        (f) =>
          f.kind === "out_of_scope_write" &&
          f.file === "server/checkout-service.ts"
      )
    ).toBe(true);
  });
});
