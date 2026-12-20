import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sha256 } from "@pev/core";
import {
  PEV_CSRF_HEADER,
  PEV_PROXY_SECRET_HEADER,
  PevDaemon,
  type McpIngestCheckReportResult,
} from "@pev/daemon";
import { DaemonMcpHttpClient } from "@pev/mcp";
import type {
  ExternalVerificationSession,
  FeatureContextResult,
  VerificationEvidence,
} from "@pev/protocol";

const EXAMPLE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

const tempDirs: string[] = [];
const daemons: PevDaemon[] = [];

async function cloneExampleProject(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pev-fullstack-slice-"));
  tempDirs.push(dir);
  for (const sub of [".agent", "contracts", "server", "src", "test"]) {
    await cp(path.join(EXAMPLE_ROOT, sub), path.join(dir, sub), {
      recursive: true,
    });
  }
  return dir;
}

async function computeDiskHashes(
  root: string,
  files: readonly string[]
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const file of files) {
    const content = await readFile(path.join(root, file), "utf8");
    out[file] = sha256(content);
  }
  return out;
}

function parseToolPayload<T>(rpcResponse: { result?: unknown }): T {
  const res = rpcResponse.result as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  expect(res.isError).not.toBe(true);
  return JSON.parse(res.content[0]!.text) as T;
}

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 80,
    });
  }
});

describe("PEV Full-Stack Vertical Slice: Headless Context + Attributed Test & OpenAPI Contract Evidence", () => {
  it("resolves backend Feature Context headlessly ONLY when modes.headlessContext=true, and proves browser-green + failed-idempotency-test => overallVerdict='failed'", async () => {
    const root = await cloneExampleProject();
    const vitePort = 5181;
    const allowedOrigin = `http://127.0.0.1:${vitePort}`;

    const daemon = new PevDaemon({
      projectRoot: root,
      vitePort,
      modes: {
        headlessContext: true,
        contractAndTestEvidence: true,
      },
      bootScriptLoader: async () => "// boot",
    });
    daemons.push(daemon);
    await daemon.start();

    expect(daemon.getHealth().enabledModes).toEqual({
      headlessContext: true,
      contractAndTestEvidence: true,
      backendRuntimeObservability: false,
    });

    const mcp = new DaemonMcpHttpClient({
      port: daemon.port!,
      mcpToken: daemon.mcpToken,
    });

    // 1. Headless backend entry (ZERO browser tabs connected!): resolves checkout-payment skill + invariant
    const headlessCtx = parseToolPayload<FeatureContextResult>(
      await mcp.callTool(
        "pev_get_feature_context",
        { file: "server/checkout-service.ts" },
        1
      )
    );
    expect(headlessCtx.trustLevel).toBe("repo_advisory");
    expect(headlessCtx.skills.map((s) => s.path)).toEqual([
      ".agent/skill/checkout-payment.md",
    ]);
    expect(headlessCtx.invariants.map((i) => i.id)).toEqual([
      "inventory-deduct-once",
    ]);
    expect(headlessCtx.invariants[0]?.verification?.executableByPev).toBe(false);

    // 2. Connect a browser tab on /checkout and start an external verification session
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const bootRes = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
    });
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
        tabId: "tab-checkout",
        documentId: "doc-1",
        pageGeneration: 1,
        url: `${allowedOrigin}/checkout`,
      }),
    });

    const session = parseToolPayload<ExternalVerificationSession>(
      await mcp.callTool(
        "pev_begin_external_verify",
        {
          watchedFiles: [
            "src/features/checkout/PayButton.tsx",
            "server/checkout-service.ts",
            "contracts/checkout.openapi.json",
          ],
        },
        2
      )
    );
    expect(session.status).toBe("waiting_for_runtime");

    // 2b. Complete the real browser baseline handshake before any observation.
    const baselineRes = await fetch(`${baseUrl}/api/verify/baseline`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: session.verificationId,
        tabId: "tab-checkout",
        documentId: "doc-1",
        pageGeneration: 1,
        capturedAt: new Date().toISOString(),
        expectedFiles: session.watchedFiles,
        viewport: { width: 1280, height: 800 },
        existingFingerprints: [],
      }),
    });
    expect(baselineRes.status).toBe(200);

    // 3. Browser HMR update for PayButton.tsx passes cleanly (frontend_runtime = passed)
    const liveHashes = await computeDiskHashes(root, [
      "src/features/checkout/PayButton.tsx",
      "server/checkout-service.ts",
      "contracts/checkout.openapi.json",
    ]);
    await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: session.verificationId,
        observation: {
          tabId: "tab-checkout",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/features/checkout/PayButton.tsx?t=1"],
          appliedFileHashes: {
            "src/features/checkout/PayButton.tsx":
              liveHashes["src/features/checkout/PayButton.tsx"]!,
          },
          crossedFullReload: false,
          events: [],
        },
      }),
    });

    // 4. Ingest a Vitest JSON report where payment.idempotency.deduct-once FAILS!
    const failingVitestJson = JSON.stringify({
      success: false,
      testResults: [
        {
          name: path.join(root, "test", "payment-idempotency.test.ts"),
          assertionResults: [
            {
              fullName:
                "Checkout HTTP API & Inventory Idempotency payment.idempotency.deduct-once: deducts inventory exactly once",
              title: "payment.idempotency.deduct-once",
              status: "failed",
              failureMessages: ["Expected remainingStock 8, received 6"],
            },
          ],
        },
      ],
    });

    const failedIngest = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "vitest_json",
          worktreeRoot: root,
          fileHashes: liveHashes,
          reportedAt: new Date().toISOString(),
          vitestJson: failingVitestJson,
        },
        3
      )
    );

    expect(failedIngest.ingested.attributionStatus).toBe("verified_match");
    // KEY ASSERTION: browser runtime is green, YET overallVerdict MUST be "failed"!
    expect(failedIngest.verification.status).toBe("checks_passed");
    expect(failedIngest.verification.summaryDimensions?.overallVerdict).toBe(
      "failed"
    );
    const dimsFail = failedIngest.verification.summaryDimensions!.dimensions;
    expect(dimsFail.find((d) => d.dimension === "frontend_runtime")?.state).toBe(
      "passed"
    );
    expect(dimsFail.find((d) => d.dimension === "external_tests")?.state).toBe(
      "failed"
    );
    expect(dimsFail.find((d) => d.dimension === "invariants")?.state).toBe(
      "failed"
    );
    expect(
      failedIngest.verification.summaryDimensions!.blockingReasons.some((r) =>
        r.includes("inventory-deduct-once")
      )
    ).toBe(true);

    // 5. Inject a breaking OpenAPI change -> api_contract dimension = "failed"
    const contractPath = path.join(root, "contracts", "checkout.openapi.json");
    const originalContract = await readFile(contractPath, "utf8");
    const brokenSpec = JSON.parse(originalContract) as {
      paths: Record<string, { post: { responses: { "200": { content: { "application/json": { schema: { properties: Record<string, unknown> } } } } } } }>;
    };
    delete brokenSpec.paths["/api/orders/{orderId}/pay"]!.post.responses["200"]
      .content["application/json"].schema.properties.remainingStock;
    await writeFile(contractPath, JSON.stringify(brokenSpec, null, 2), "utf8");

    const brokenHashes = await computeDiskHashes(root, [
      "src/features/checkout/PayButton.tsx",
      "server/checkout-service.ts",
      "contracts/checkout.openapi.json",
    ]);
    const contractFailRes = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "openapi_diff",
          worktreeRoot: root,
          fileHashes: brokenHashes,
          reportedAt: new Date().toISOString(),
          contractFile: "contracts/checkout.openapi.json",
        },
        4
      )
    );
    expect(
      contractFailRes.verification.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "api_contract"
      )?.state
    ).toBe("failed");
    expect(contractFailRes.verification.summaryDimensions?.overallVerdict).toBe(
      "failed"
    );

    // 6. Restore compatible OpenAPI contract & mutate server/checkout-service.ts -> reusing OLD hashes MUST be stale_file_hash!
    await writeFile(contractPath, originalContract, "utf8");
    const passingVitestJson = JSON.stringify({
      success: true,
      testResults: [
        {
          name: path.join(root, "test", "payment-idempotency.test.ts"),
          assertionResults: [
            {
              fullName:
                "Checkout HTTP API & Inventory Idempotency payment.idempotency.deduct-once: deducts inventory exactly once",
              title: "payment.idempotency.deduct-once",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    });

    const svcPath = path.join(root, "server", "checkout-service.ts");
    const oldServiceHashes = await computeDiskHashes(root, [
      "src/features/checkout/PayButton.tsx",
      "server/checkout-service.ts",
      "contracts/checkout.openapi.json",
    ]);
    await writeFile(
      svcPath,
      `${await readFile(svcPath, "utf8")}\n// post-test edit\n`,
      "utf8"
    );

    // Reusing pre-edit hashes MUST be caught as stale_file_hash -> inconclusive!
    const staleRes = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "vitest_json",
          worktreeRoot: root,
          fileHashes: oldServiceHashes,
          reportedAt: new Date().toISOString(),
          vitestJson: passingVitestJson,
        },
        5
      )
    );
    expect(staleRes.ingested.attributionStatus).toBe("stale_file_hash");
    expect(staleRes.ingested.mismatchedFiles).toContain(
      "server/checkout-service.ts"
    );
    expect(
      staleRes.verification.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "external_tests"
      )?.state
    ).toBe("inconclusive");

    // Wrong worktreeRoot -> worktree_mismatch (NEVER passes!)
    const wrongWtRes = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "vitest_json",
          worktreeRoot: path.join(root, "different-worktree"),
          fileHashes: oldServiceHashes,
          reportedAt: new Date().toISOString(),
          vitestJson: passingVitestJson,
        },
        6
      )
    );
    expect(wrongWtRes.ingested.attributionStatus).toBe("worktree_mismatch");

    // Malformed vitestJson -> attributionStatus: "malformed" (never crashes or passes)
    const malformedRes = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "vitest_json",
          worktreeRoot: root,
          fileHashes: oldServiceHashes,
          reportedAt: new Date().toISOString(),
          vitestJson: "{not-valid-json",
        },
        7
      )
    );
    expect(malformedRes.ingested.attributionStatus).toBe("malformed");

    // 7. Re-run with FRESH live hashes + passing Vitest JSON + compatible contract + clean write_audit -> ALL 6 dimensions pass!
    const freshHashes = await computeDiskHashes(root, [
      "src/features/checkout/PayButton.tsx",
      "server/checkout-service.ts",
      "contracts/checkout.openapi.json",
    ]);
    await mcp.callTool(
      "pev_ingest_check_report",
      {
        changeId: session.verificationId,
        source: "vitest_json",
        worktreeRoot: root,
        fileHashes: freshHashes,
        reportedAt: new Date().toISOString(),
        vitestJson: passingVitestJson,
        contractFile: "contracts/checkout.openapi.json",
      },
      8
    );
    await mcp.callTool(
      "pev_audit_changes",
      {
        allowedFiles: [
          "server/checkout-service.ts",
          "contracts/checkout.openapi.json",
        ],
        changeId: session.verificationId,
      },
      9
    );

    const finalVer = parseToolPayload<VerificationEvidence>(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: session.verificationId },
        10
      )
    );
    expect(finalVer.summaryDimensions?.overallVerdict).toBe("passed");
    expect(finalVer.summaryDimensions?.blockingReasons).toEqual([]);
    expect(finalVer.summaryDimensions?.manualReviewRequired).toBe(true);
    for (const dimName of [
      "static_compile",
      "frontend_runtime",
      "external_tests",
      "api_contract",
      "invariants",
      "write_audit",
    ] as const) {
      expect(
        finalVer.summaryDimensions?.dimensions.find((d) => d.dimension === dimName)
          ?.state
      ).toBe("passed");
    }
  });
});

describe("v0.3 M1.1-6 combined negative regression: all four P0 false-green gaps stay closed in one session", () => {
  it("keeps write_audit-only incomplete, skipped target inconclusive, empty-suite crash failed, and required->optional response breaking in one verification lifecycle", async () => {
    const root = await cloneExampleProject();
    const vitePort = 5182;
    const daemon = new PevDaemon({
      projectRoot: root,
      vitePort,
      modes: { contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    daemons.push(daemon);
    await daemon.start();
    const mcp = new DaemonMcpHttpClient({
      port: daemon.port!,
      mcpToken: daemon.mcpToken,
    });

    const watchedFiles = [
      "server/checkout-service.ts",
      "contracts/checkout.openapi.json",
    ];
    const session = parseToolPayload<ExternalVerificationSession>(
      await mcp.callTool(
        "pev_begin_external_verify",
        { watchedFiles },
        1
      )
    );
    expect(session.plan?.requiredInvariants).toEqual([
      "inventory-deduct-once",
    ]);
    expect(session.plan?.requiredDimensions).toEqual([
      "external_tests",
      "invariants",
      "api_contract",
    ]);

    // (P0-4) A green post-hoc write audit while all required evidence is absent
    // must remain "incomplete" — never "passed".
    const audit = parseToolPayload<{ passed: boolean }>(
      await mcp.callTool(
        "pev_audit_changes",
        { allowedFiles: watchedFiles, changeId: session.verificationId },
        2
      )
    );
    expect(audit.passed).toBe(true);
    const afterAuditOnly = parseToolPayload<VerificationEvidence>(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: session.verificationId },
        3
      )
    );
    expect(afterAuditOnly.summaryDimensions?.overallVerdict).toBe("incomplete");
    expect(
      afterAuditOnly.summaryDimensions?.dimensions.find(
        (dimension) => dimension.dimension === "write_audit"
      )?.state
    ).toBe("passed");
    expect(
      afterAuditOnly.summaryDimensions?.missingRequiredDimensions
    ).toEqual(["external_tests", "invariants", "api_contract"]);
    expect(
      afterAuditOnly.summaryDimensions?.missingRequiredInvariants
    ).toEqual(["inventory-deduct-once"]);

    const testFileAbs = path.join(root, "test", "payment-idempotency.test.ts");
    const idempotencyTestName =
      "Checkout HTTP API & Inventory Idempotency payment.idempotency.deduct-once: deducts inventory exactly once";

    // (P0-1) The target invariant test is skipped while an unrelated test in the
    // same file passes. The invariant dimension must be inconclusive, never passed.
    const skippedTargetReport = JSON.stringify({
      success: true,
      testResults: [
        {
          name: testFileAbs,
          status: "passed",
          assertionResults: [
            {
              fullName: idempotencyTestName,
              title: "payment.idempotency.deduct-once",
              status: "skipped",
              failureMessages: [],
            },
            {
              fullName: "Checkout smoke: unrelated report-only check",
              title: "Checkout smoke",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    });
    const skippedHashes = await computeDiskHashes(root, watchedFiles);
    const skippedIngest = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "vitest_json",
          worktreeRoot: root,
          fileHashes: skippedHashes,
          reportedAt: new Date().toISOString(),
          vitestJson: skippedTargetReport,
        },
        4
      )
    );
    expect(skippedIngest.ingested.attributionStatus).toBe("verified_match");
    expect(
      skippedIngest.verification.summaryDimensions?.dimensions.find(
        (dimension) => dimension.dimension === "invariants"
      )?.state
    ).toBe("inconclusive");
    expect(
      skippedIngest.verification.summaryDimensions?.overallVerdict
    ).toBe("inconclusive");
    expect(
      skippedIngest.verification.summaryDimensions?.blockingReasons.some(
        (reason) =>
          reason.includes("inventory-deduct-once") &&
          reason.toLowerCase().includes("skipped")
      )
    ).toBe(true);

    // (P0-2) A suite-initialization crash with zero assertions and success=false
    // must make external_tests (and the overall verdict) explicitly failed.
    const emptySuiteCrashReport = JSON.stringify({
      success: false,
      numTotalTestSuites: 1,
      numFailedTestSuites: 1,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: 0,
      testResults: [
        {
          name: testFileAbs,
          status: "failed",
          message: "Error: Failed to resolve import './missing-module.js'",
          assertionResults: [],
        },
      ],
    });
    const crashIngest = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "vitest_json",
          worktreeRoot: root,
          fileHashes: skippedHashes,
          reportedAt: new Date().toISOString(),
          vitestJson: emptySuiteCrashReport,
        },
        5
      )
    );
    expect(crashIngest.ingested.attributionStatus).toBe("verified_match");
    expect(
      crashIngest.verification.summaryDimensions?.dimensions.find(
        (dimension) => dimension.dimension === "external_tests"
      )?.state
    ).toBe("failed");
    expect(crashIngest.verification.summaryDimensions?.overallVerdict).toBe(
      "failed"
    );

    // (P0-3) Removing a required field from a 2xx response schema while leaving
    // the property in place is a covariant breaking change, not a pass.
    const contractAbs = path.join(root, "contracts", "checkout.openapi.json");
    const originalContract = await readFile(contractAbs, "utf8");
    const degradedContract = JSON.parse(originalContract) as {
      paths: Record<
        string,
        {
          post: {
            responses: Record<
              string,
              {
                content: {
                  "application/json": {
                    schema: { required: string[] };
                  };
                };
              }
            >;
          };
        }
      >;
    };
    const responseSchema =
      degradedContract.paths["/api/orders/{orderId}/pay"]!.post.responses[
        "200"
      ]!.content["application/json"].schema;
    expect(responseSchema.required).toContain("remainingStock");
    responseSchema.required = responseSchema.required.filter(
      (field) => field !== "remainingStock"
    );
    await writeFile(
      contractAbs,
      JSON.stringify(degradedContract, null, 2),
      "utf8"
    );

    const degradedHashes = await computeDiskHashes(root, watchedFiles);
    const contractIngest = parseToolPayload<McpIngestCheckReportResult>(
      await mcp.callTool(
        "pev_ingest_check_report",
        {
          changeId: session.verificationId,
          source: "openapi_diff",
          worktreeRoot: root,
          fileHashes: degradedHashes,
          reportedAt: new Date().toISOString(),
          contractFile: "contracts/checkout.openapi.json",
        },
        6
      )
    );
    expect(
      contractIngest.verification.summaryDimensions?.dimensions.find(
        (dimension) => dimension.dimension === "api_contract"
      )?.state
    ).toBe("failed");
    expect(
      contractIngest.verification.summaryDimensions?.dimensions.find(
        (dimension) => dimension.dimension === "api_contract"
      )?.summary
    ).toMatch(/remainingStock.*optional/i);
    expect(contractIngest.verification.summaryDimensions?.overallVerdict).toBe(
      "failed"
    );
  });
});
