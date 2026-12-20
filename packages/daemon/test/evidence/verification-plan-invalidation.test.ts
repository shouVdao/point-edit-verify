import {
  mkdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  sha256,
} from "@pev/core";
import { DaemonMcpHttpClient, PEV_MCP_TOOLS } from "@pev/mcp";
import type {
  ExternalVerificationSession,
  VerificationEvidence,
  WriteAuditReport,
} from "@pev/protocol";
import {
  PEV_DAEMON_MCP_TOOLS,
  PevDaemon,
  packEvidenceBundleFromDisk,
  type McpIngestCheckReportResult,
} from "../../src/index.js";
import {
  captureTestBrowserBaseline,
  createM1TestHarness,
  makeVitestJson,
  parseToolPayload,
  readTestFileHashes,
  seedCheckoutRepo,
} from "../fixtures/m1-checkout-harness.js";

const { activeDaemons, makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

describe("v0.3 M1.1-5 (P0-4): Upfront FeatureMap Invariant Registration, VerificationPlan Wiring & Stale/Expired Invalidation", () => {
  it("P0-4 exact reproduction: pev_begin_external_verify registers required invariants & VerificationPlan upfront so write_audit-only is ALWAYS incomplete (never passed), while pure-backend passes without a browser", async () => {
    expect(PEV_DAEMON_MCP_TOOLS).toEqual(PEV_MCP_TOOLS);

    const root = await makeTempDir("pev-m11-5-p0-4-");
    await seedCheckoutRepo(root);
    // Add an unmapped backend file AND a manual warning-only invariant alongside the critical automated invariant
    await writeFile(
      path.join(root, "server", "health.ts"),
      'export function health() { return { ok: true }; }\n',
      "utf8"
    );
    const featureMapPath = path.join(root, ".agent", "skill", "feature-map.json");
    const fm = JSON.parse(await readFile(featureMapPath, "utf8")) as {
      rules: Array<{ invariants: unknown[] }>;
    };
    fm.rules[0]!.invariants.push({
      id: "checkout-manual-copy-review",
      description: "Optional manual copy review warning",
      severity: "warning",
      verification: { type: "manual" },
    });
    await writeFile(featureMapPath, JSON.stringify(fm, null, 2), "utf8");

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

    // 1. Open external verification session for backend + OpenAPI contract (NO browser connected!)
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

    expect(session.plan).toBeDefined();
    expect(session.plan?.changeId).toBe(session.verificationId);
    expect(session.plan?.requiredDimensions).toEqual([
      "external_tests",
      "invariants",
      "api_contract",
    ]);
    // Only critical / automated invariants enter requiredInvariants (warning+manual does not deadlock)
    expect(session.plan?.requiredInvariants).toEqual(["inventory-deduct-once"]);
    expect(session.plan?.optionalDimensions).toContain("frontend_runtime");
    expect(session.plan?.optionalDimensions).toContain("static_compile");
    expect(session.plan?.optionalDimensions).toContain("write_audit");
    expect(session.plan?.baselineVersion).toMatch(/^ext:/);

    // 2. P0-4 REPRODUCTION: Edit watched file & run ONLY pev_audit_changes (NO tests/contract ingested!)
    const svcPath = path.join(root, "server", "checkout-service.ts");
    await writeFile(
      svcPath,
      'export function payOrder() { return { status: "PAID", v: 2 }; }\n',
      "utf8"
    );
    const auditOnly = parseToolPayload<WriteAuditReport>(
      await mcp.callTool(
        "pev_audit_changes",
        {
          allowedFiles: [
            "server/checkout-service.ts",
            "contracts/checkout.openapi.json",
          ],
          changeId: session.verificationId,
        },
        2
      )
    );
    expect(auditOnly.passed).toBe(true);

    // Query pev_get_verification -> MUST be "incomplete", listing missing requiredDimensions & requiredInvariants!
    const verAfterAuditOnly = parseToolPayload<VerificationEvidence>(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: session.verificationId },
        3
      )
    );
    expect(verAfterAuditOnly.summaryDimensions?.overallVerdict).toBe("incomplete");
    expect(
      verAfterAuditOnly.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "write_audit"
      )?.state
    ).toBe("passed");
    expect(
      verAfterAuditOnly.summaryDimensions?.missingRequiredDimensions
    ).toEqual(["external_tests", "invariants", "api_contract"]);
    expect(
      verAfterAuditOnly.summaryDimensions?.missingRequiredInvariants
    ).toEqual(["inventory-deduct-once"]);
    expect(
      verAfterAuditOnly.summaryDimensions?.blockingReasons.some((r) =>
        r.includes("inventory-deduct-once")
      )
    ).toBe(true);

    // 3. Even for a backend file with ZERO linked invariants, write_audit alone MUST NEVER pass!
    const noInvSession = parseToolPayload<ExternalVerificationSession>(
      await mcp.callTool(
        "pev_begin_external_verify",
        { watchedFiles: ["server/health.ts"] },
        4
      )
    );
    expect(noInvSession.plan?.requiredDimensions).toEqual(["external_tests"]);
    expect(noInvSession.plan?.requiredInvariants).toEqual([]);
    await mcp.callTool(
      "pev_audit_changes",
      {
        allowedFiles: ["server/health.ts"],
        changeId: noInvSession.verificationId,
      },
      5
    );
    const noInvVer = parseToolPayload<VerificationEvidence>(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: noInvSession.verificationId },
        6
      )
    );
    expect(noInvVer.summaryDimensions?.overallVerdict).toBe("incomplete");
    expect(noInvVer.summaryDimensions?.missingRequiredDimensions).toEqual([
      "external_tests",
    ]);

    // 4. Pure-backend session passes cleanly WITHOUT any browser connected once tests + invariant + contract pass!
    const svcStat = await stat(svcPath);
    const contractStat = await stat(
      path.join(root, "contracts", "checkout.openapi.json")
    );
    const testStartMs = Math.ceil(Math.max(svcStat.mtimeMs, contractStat.mtimeMs)) + 500;
    await mkdir(path.join(root, ".pev", "reports"), { recursive: true });
    await writeFile(
      path.join(root, ".pev", "reports", "vitest-p04.json"),
      JSON.stringify(makeVitestJson(root, testStartMs, true)),
      "utf8"
    );
    const packed = await packEvidenceBundleFromDisk({
      projectRoot: root,
      reportFile: ".pev/reports/vitest-p04.json",
      files: ["server/checkout-service.ts", "contracts/checkout.openapi.json"],
      contractFile: "contracts/checkout.openapi.json",
      outFile: ".pev/reports/bundle-p04.json",
      reportedAt: new Date(testStartMs + 200).toISOString(),
    });
    expect(packed.ok).toBe(true);

    const passedIngest = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          evidenceBundleFile: ".pev/reports/bundle-p04.json",
        },
        7
      )
    );
    expect(passedIngest.verification.status).toBe("no_browser_connected");
    expect(passedIngest.verification.summaryDimensions?.overallVerdict).toBe(
      "passed"
    );
    expect(passedIngest.verification.summaryDimensions?.blockingReasons).toEqual(
      []
    );
    expect(
      passedIngest.verification.summaryDimensions?.missingRequiredDimensions
    ).toBeUndefined();
    expect(
      passedIngest.verification.summaryDimensions?.missingRequiredInvariants
    ).toBeUndefined();
    expect(passedIngest.verification.summaryDimensions?.manualReviewRequired).toBe(
      true
    );

    // 5. Post-report disk mutation MUST invalidate prior green verdict immediately (no stale green reuse!)
    await writeFile(
      svcPath,
      'export function payOrder() { return { status: "PAID", v: 3, unverified: true }; }\n',
      "utf8"
    );
    const driftedVer = parseToolPayload<VerificationEvidence>(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: session.verificationId },
        8
      )
    );
    expect(driftedVer.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(
      driftedVer.summaryDimensions?.blockingReasons.some(
        (r) =>
          r.includes("superseded") && r.includes("server/checkout-service.ts")
      )
    ).toBe(true);

    // 6. Re-running tests & ingesting fresh evidence for v3 restores overallVerdict="passed"
    const svcStatV3 = await stat(svcPath);
    const testStartV3 = Math.ceil(svcStatV3.mtimeMs) + 500;
    await writeFile(
      path.join(root, ".pev", "reports", "vitest-p04-v3.json"),
      JSON.stringify(makeVitestJson(root, testStartV3, true)),
      "utf8"
    );
    const packedV3 = await packEvidenceBundleFromDisk({
      projectRoot: root,
      reportFile: ".pev/reports/vitest-p04-v3.json",
      files: ["server/checkout-service.ts", "contracts/checkout.openapi.json"],
      outFile: ".pev/reports/bundle-p04-v3.json",
      reportedAt: new Date(testStartV3 + 200).toISOString(),
    });
    expect(packedV3.ok).toBe(true);
    const reVerified = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          evidenceBundleFile: ".pev/reports/bundle-p04-v3.json",
        },
        9
      )
    );
    expect(reVerified.verification.summaryDimensions?.overallVerdict).toBe(
      "passed"
    );
  });

  it("invalidates expired external sessions (both before and after pruning) and detects post-observation frontend file drift", async () => {
    const root = await makeTempDir("pev-m11-5-expiry-drift-");
    await seedCheckoutRepo(root);

    let clockMs = Date.parse("2026-12-18T12:00:00.000Z");
    const daemon = new PevDaemon({
      projectRoot: root,
      externalVerifyTtlMs: 60_000,
      nowMs: () => clockMs,
      now: () => new Date(clockMs).toISOString(),
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    // Connect a browser tab so frontend PayButton.tsx is observed
    daemon.heartbeatTab({
      tabId: "tab-fe",
      documentId: "doc-fe",
      pageGeneration: 1,
      url: "http://127.0.0.1:5173/checkout",
    });

    // Fullstack session: PayButton.tsx (with linked critical invariant `inventory-deduct-once`)
    const session = await daemon.beginExternalVerification({
      watchedFiles: ["src/features/checkout/PayButton.tsx"],
    });
    expect(session.plan?.requiredDimensions).toEqual([
      "static_compile",
      "frontend_runtime",
      "external_tests",
      "invariants",
    ]);
    expect(session.plan?.requiredInvariants).toEqual(["inventory-deduct-once"]);

    // Browser HMR passes for PayButton.tsx, while invariant test has NOT run -> incomplete!
    captureTestBrowserBaseline(daemon, session);
    const obsPass = daemon.observeVerification(session.verificationId, {
      tabId: "tab-fe",
      documentId: "doc-fe",
      pageGeneration: 1,
      observedAt: new Date(clockMs + 1_000).toISOString(),
      updateApplied: true,
      appliedFiles: ["/src/features/checkout/PayButton.tsx?t=1"],
      appliedFileHashes: readTestFileHashes(root, [
        "src/features/checkout/PayButton.tsx",
      ]),
      crossedFullReload: false,
      events: [],
    });
    expect(obsPass.status).toBe("checks_passed");
    expect(obsPass.summaryDimensions?.overallVerdict).toBe("incomplete");
    expect(obsPass.summaryDimensions?.missingRequiredInvariants).toEqual([
      "inventory-deduct-once",
    ]);

    // Ingest passing invariant test for PayButton.tsx -> overallVerdict="passed"!
    const payBtnPath = path.join(root, "src", "features", "checkout", "PayButton.tsx");
    const payBtnHash = sha256(await readFile(payBtnPath, "utf8"));
    const ingestRes = await daemon.ingestCheckReport({
      changeId: session.verificationId,
      source: "structured_report",
      worktreeRoot: root,
      fileHashes: { "src/features/checkout/PayButton.tsx": payBtnHash },
      reportedAt: new Date(clockMs + 2_000).toISOString(),
      tests: [
        {
          testId: "test/payment-idempotency.test.ts::payment.idempotency.deduct-once",
          name: "payment.idempotency.deduct-once",
          status: "passed",
          file: "test/payment-idempotency.test.ts",
          invariantIds: ["inventory-deduct-once"],
        },
      ],
    });
    expect(ingestRes.verification.summaryDimensions?.overallVerdict).toBe("passed");

    // 1. Mutate PayButton.tsx on disk without new observation/test -> superseded ("inconclusive")!
    await writeFile(
      payBtnPath,
      'export function PayButton() { return <button className="px-10">Pay v2</button>; }\n',
      "utf8"
    );
    const driftedFe = daemon.getVerificationEvidence(session.verificationId);
    expect(driftedFe.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(
      driftedFe.summaryDimensions?.blockingReasons.some((r) =>
        r.includes("src/features/checkout/PayButton.tsx")
      )
    ).toBe(true);

    // 2. Restore PayButton.tsx and re-observe -> back to passed, then advance clock past TTL!
    await writeFile(
      payBtnPath,
      'export function PayButton() { return <button className="px-4 py-2">Pay</button>; }\n',
      "utf8"
    );
    daemon.observeVerification(session.verificationId, {
      tabId: "tab-fe",
      documentId: "doc-fe",
      pageGeneration: 1,
      observedAt: new Date(clockMs + 3_000).toISOString(),
      updateApplied: true,
      appliedFiles: ["/src/features/checkout/PayButton.tsx?t=2"],
      appliedFileHashes: readTestFileHashes(root, [
        "src/features/checkout/PayButton.tsx",
      ]),
      crossedFullReload: false,
      events: [],
    });
    expect(
      daemon.getVerificationEvidence(session.verificationId).summaryDimensions
        ?.overallVerdict
    ).toBe("passed");

    // Advance past 60s externalVerifyTtlMs -> MUST degrade to inconclusive BEFORE pruning!
    clockMs += 120_000;
    const expiredBeforePrune = daemon.getVerificationEvidence(
      session.verificationId
    );
    expect(expiredBeforePrune.summaryDimensions?.overallVerdict).toBe(
      "inconclusive"
    );
    expect(
      expiredBeforePrune.summaryDimensions?.blockingReasons.some((r) =>
        r.includes("expired:")
      )
    ).toBe(true);

    // Opening a new session triggers pruning of the expired session -> MUST STILL stay inconclusive!
    await daemon.beginExternalVerification({
      watchedFiles: ["server/checkout-service.ts"],
    });
    const expiredAfterPrune = daemon.getVerificationEvidence(
      session.verificationId
    );
    expect(expiredAfterPrune.summaryDimensions?.overallVerdict).toBe(
      "inconclusive"
    );
    expect(
      expiredAfterPrune.summaryDimensions?.blockingReasons.some((r) =>
        r.includes("expired:")
      )
    ).toBe(true);
  });
});
