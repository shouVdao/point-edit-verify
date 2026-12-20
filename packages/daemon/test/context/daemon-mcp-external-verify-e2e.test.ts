import {
  mkdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { instrumentReactSource } from "@pev/adapter-react";
import { DaemonMcpHttpClient } from "@pev/mcp";
import type {
  ExternalVerificationSession,
  FeatureContextResult,
  SelectionSnapshot,
  VerificationEvidence,
  WriteAuditReport,
} from "@pev/protocol";
import {
  PEV_CSRF_HEADER,
  PEV_PROXY_SECRET_HEADER,
  PevDaemon,
} from "../../src/index.js";
import {
  createContextRouterTestHarness,
  makeInstance,
} from "../fixtures/context-router-harness.js";
import {
  captureTestBrowserBaseline,
  readTestFileHashes,
} from "../fixtures/m1-checkout-harness.js";

const { activeDaemons, makeTempDir, cleanup } = createContextRouterTestHarness();
afterEach(cleanup);

describe("v0.2 Gate 2 & Gate 3: ContextRouter (.agent/skill), Symlink/Worktree Security & External Verification", () => {
  it("Probe 3 / Gate 3 E2E via Daemon + MCP: Browser Channel minimum exposure, pev_get_feature_context, pev_begin_external_verify (HMR noise + compile error + passing + multi-tab), and tiered pev_audit_changes", async () => {
    const projectRoot = await makeTempDir("pev-v02-e2e-");
    await mkdir(path.join(projectRoot, ".agent", "skill"), { recursive: true });
    await mkdir(path.join(projectRoot, "src", "features", "checkout"), {
      recursive: true,
    });

    const payBtnSource =
      'export const PayButton = () => <button id="pay-btn" className="px-4 py-2">Pay</button>;\n';
    await writeFile(
      path.join(projectRoot, "src", "features", "checkout", "PayButton.tsx"),
      payBtnSource,
      "utf8"
    );
    await writeFile(
      path.join(projectRoot, ".agent", "skill", "payment.md"),
      "# Payment Invariants\nSECRET_INTERNAL_NOTES_NOT_FOR_BROWSER_DOM\n",
      "utf8"
    );
    await writeFile(
      path.join(projectRoot, ".agent", "skill", "feature-map.json"),
      JSON.stringify({
        version: 1,
        skillDir: ".agent/skill",
        rules: [
          {
            id: "checkout-payment",
            source: "declared",
            invariantFiles: ["src/features/checkout/PayButton.tsx"],
            components: ["PayButton"],
            routes: ["/checkout"],
            invariants: [
              {
                id: "idempotent-pay",
                description: "Payment webhook must be idempotent",
                severity: "critical",
              },
            ],
            skills: [".agent/skill/payment.md"],
          },
        ],
      }),
      "utf8"
    );

    const anchor = instrumentReactSource(payBtnSource, {
      file: "src/features/checkout/PayButton.tsx",
    }).anchors[0]!;

    const vitePort = 5176;
    const allowedOrigin = `http://127.0.0.1:${vitePort}`;
    const daemon = new PevDaemon({
      projectRoot,
      vitePort,
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const mcpClient = new DaemonMcpHttpClient({
      port: daemon.port!,
      mcpToken: daemon.mcpToken,
    });

    // 1. Before any browser tab connects -> pev_begin_external_verify truthfully returns no_browser_connected
    const noTabRpc = await mcpClient.callTool(
      "pev_begin_external_verify",
      { watchedFiles: ["src/features/checkout/PayButton.tsx"] },
      1
    );
    const noTabSession = JSON.parse(
      (noTabRpc.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as ExternalVerificationSession;
    expect(noTabSession.status).toBe("no_browser_connected");

    // Rejects path traversal & protected internal metadata paths
    const badPathRpc = await mcpClient.callTool(
      "pev_begin_external_verify",
      { watchedFiles: [".pev/daemon.json"] },
      2
    );
    expect((badPathRpc.result as { isError?: boolean }).isError).toBe(true);

    // 2. Bootstrap browser session & register tab-1 on /checkout
    const bootRes = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
    });
    expect(bootRes.status).toBe(200);
    const cookie = bootRes.headers.get("set-cookie")!.split(";")[0]!;
    const { csrfToken } = (await bootRes.json()) as { csrfToken: string };
    const browserHeaders = {
      "Content-Type": "application/json",
      Origin: allowedOrigin,
      Cookie: cookie,
      [PEV_CSRF_HEADER]: csrfToken,
      [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
    };

    await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        url: `${allowedOrigin}/checkout`,
      }),
    });

    // 3. Selection returns metadata-only featureContext (Browser Channel Minimum Exposure: ZERO raw Skill text!)
    const selRes = await fetch(`${baseUrl}/api/selection`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        anchor,
        instance: makeInstance(anchor.sourceId, "tab-1", "PayButton"),
        observedInstances: 1,
      }),
    });
    expect(selRes.status).toBe(200);
    const selBodyText = await selRes.text();
    expect(selBodyText).not.toContain("SECRET_INTERNAL_NOTES_NOT_FOR_BROWSER_DOM");
    const selJson = JSON.parse(selBodyText) as { selection: SelectionSnapshot };
    expect(selJson.selection.featureContext?.skills).toHaveLength(1);
    expect(selJson.selection.featureContext?.skills[0]?.path).toBe(
      ".agent/skill/payment.md"
    );
    expect(selJson.selection.featureContext?.invariants[0]?.id).toBe(
      "idempotent-pay"
    );

    // 4. MCP pev_get_feature_context (with empty args -> falls back to active selection!) returns full advisory content
    const ctxRpc = await mcpClient.callTool("pev_get_feature_context", {}, 3);
    const ctxResult = JSON.parse(
      (ctxRpc.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as FeatureContextResult;
    expect(ctxResult.trustLevel).toBe("repo_advisory");
    expect(ctxResult.skills).toHaveLength(1);
    expect(ctxResult.skills[0]?.content).toContain(
      "SECRET_INTERNAL_NOTES_NOT_FOR_BROWSER_DOM"
    );

    // 5. External Agent verification flow:
    const extStartRpc = await mcpClient.callTool(
      "pev_begin_external_verify",
      { watchedFiles: ["src/features/checkout/PayButton.tsx"] },
      4
    );
    const extSession = JSON.parse(
      (extStartRpc.result as { content: Array<{ text: string }> }).content[0]!
        .text
    ) as ExternalVerificationSession;
    expect(extSession.status).toBe("waiting_for_runtime");
    expect(extSession.tabId).toBe("tab-1");
    captureTestBrowserBaseline(daemon, extSession, {
      tabId: "tab-1",
      documentId: "doc-1",
    });

    // 5a. Unrelated file HMR update MUST NOT falsely mark checks_passed
    await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: extSession.verificationId,
        observation: {
          tabId: "tab-1",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/UnrelatedBanner.tsx?t=1"],
          crossedFullReload: false,
          events: [],
        },
      }),
    });
    const unrelatedVerRpc = await mcpClient.callTool(
      "pev_get_verification",
      { changeId: extSession.verificationId },
      5
    );
    const unrelatedVer = JSON.parse(
      (unrelatedVerRpc.result as { content: Array<{ text: string }> }).content[0]!
        .text
    ) as VerificationEvidence;
    expect(unrelatedVer.status).toBe("waiting_for_runtime");
    expect(unrelatedVer.summaryDimensions?.origin).toBe("external_agent");

    // 5b. Compile error surfaces regression_detected with static_compile: "failed"
    await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: extSession.verificationId,
        observation: {
          tabId: "tab-1",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: false,
          appliedFiles: ["/src/features/checkout/PayButton.tsx"],
          crossedFullReload: false,
          sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
          events: [
            {
              kind: "compile_error",
              fingerprint: "compile:pay-syntax",
              message: "Syntax error in PayButton.tsx",
              sourceFile: "/src/features/checkout/PayButton.tsx",
              timestamp: new Date().toISOString(),
            },
          ],
        },
      }),
    });
    const compileFailRpc = await mcpClient.callTool(
      "pev_get_verification",
      { changeId: extSession.verificationId },
      6
    );
    const compileFail = JSON.parse(
      (compileFailRpc.result as { content: Array<{ text: string }> }).content[0]!
        .text
    ) as VerificationEvidence;
    expect(compileFail.status).toBe("regression_detected");
    expect(
      compileFail.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "static_compile"
      )?.state
    ).toBe("failed");

    // 5c. Valid matching HMR update for PayButton.tsx confirms checks_passed + multi-dimensional summary
    await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: extSession.verificationId,
        observation: {
          tabId: "tab-1",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/features/checkout/PayButton.tsx?t=2"],
          appliedFileHashes: readTestFileHashes(projectRoot, [
            "src/features/checkout/PayButton.tsx",
          ]),
          crossedFullReload: false,
          sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
          events: [],
        },
      }),
    });
    const passRpc = await mcpClient.callTool(
      "pev_get_verification",
      { changeId: extSession.verificationId },
      7
    );
    const passed = JSON.parse(
      (passRpc.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as VerificationEvidence;
    expect(passed.status).toBe("checks_passed");
    expect(passed.summaryDimensions?.origin).toBe("external_agent");
    expect(passed.summaryDimensions?.manualReviewRequired).toBe(true);
    expect(
      passed.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "frontend_runtime"
      )?.state
    ).toBe("passed");
    expect(
      passed.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "invariants"
      )?.state
    ).toBe("not_run");

    // 6. External edit to invariant file PayButton.tsx without updating payment.md triggers tiered skill_sync_suggested in pev_audit_changes
    await writeFile(
      path.join(projectRoot, "src", "features", "checkout", "PayButton.tsx"),
      'export const PayButton = () => <button id="pay-btn" className="px-8 py-2">Pay Now</button>;\n',
      "utf8"
    );
    const auditRpc = await mcpClient.callTool(
      "pev_audit_changes",
      { allowedFiles: ["src/features/checkout/PayButton.tsx"] },
      8
    );
    const auditReport = JSON.parse(
      (auditRpc.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as WriteAuditReport;
    expect(auditReport.permissionLayer).toBe("write_audit");
    expect(auditReport.passed).toBe(true);
    expect(auditReport.findings).toHaveLength(1);
    expect(auditReport.findings[0]).toMatchObject({
      kind: "skill_sync_suggested",
      file: "src/features/checkout/PayButton.tsx",
      syncTier: "invariant",
      suggestedSkills: [".agent/skill/payment.md"],
    });
  });
});
