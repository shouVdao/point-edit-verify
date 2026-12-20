import {
  mkdir,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonMcpHttpClient, PEV_MCP_TOOLS } from "@pev/mcp";
import {
  FeatureMapValidationError,
  PEV_DAEMON_MCP_TOOLS,
  PevDaemon,
  parseCliArgs,
  resolveFeatureContext,
  validateFeatureMapConfig,
} from "../../src/index.js";
import {
  captureTestBrowserBaseline,
  readTestFileHashes,
} from "../fixtures/m1-checkout-harness.js";
import {
  createContextRouterTestHarness,
} from "../fixtures/context-router-harness.js";

const { activeDaemons, makeTempDir, cleanup } = createContextRouterTestHarness();
afterEach(cleanup);

describe("v0.2 Gate 2 & Gate 3: ContextRouter (.agent/skill), Symlink/Worktree Security & External Verification", () => {
  it("enforces strict MCP tool schema parity, feature-map validation errors, and real PevModesConfig opt-in gating", async () => {
    // 1. Automated deep-equality parity between @pev/daemon and @pev/mcp tool schemas
    expect(PEV_DAEMON_MCP_TOOLS).toEqual(PEV_MCP_TOOLS);

    // 2. Strict feature-map.json validation catches unknown keys, duplicate IDs, and executableByPev: true
    const root = await makeTempDir("pev-modes-and-map-");
    await mkdir(path.join(root, ".agent", "skill"), { recursive: true });
    await writeFile(
      path.join(root, ".agent", "skill", "a.md"),
      "# Skill A\n",
      "utf8"
    );

    const badValidation = validateFeatureMapConfig(
      {
        version: 1,
        unknownTopField: true,
        rules: [
          {
            id: "dup-rule",
            unknownRuleKey: 123,
            skills: [".agent/skill/a.md"],
            invariants: [
              {
                id: "dup-inv",
                description: "Rule 1",
                severity: "critical",
                verification: {
                  type: "test_command",
                  command: "rm -rf /",
                  executableByPev: true,
                },
              },
            ],
          },
          {
            id: "dup-rule",
            skills: [".agent/skill/a.md"],
            invariants: [
              {
                id: "dup-inv",
                description: "Rule 2",
                severity: "warning",
              },
            ],
          },
        ],
      },
      root
    );
    expect(badValidation.valid).toBe(false);
    const messages = badValidation.issues.map((i) => i.message).join("\n");
    expect(messages).toContain('Unknown top-level field "unknownTopField"');
    expect(messages).toContain('Unknown rule field "unknownRuleKey"');
    expect(messages).toContain('Duplicate rule id "dup-rule"');
    expect(messages).toContain('Duplicate invariant id "dup-inv"');
    expect(messages).toContain("executableByPev cannot be true");

    await writeFile(
      path.join(root, ".agent", "skill", "feature-map.json"),
      JSON.stringify({ version: 1, bogusKey: 1, rules: [] }),
      "utf8"
    );
    await expect(
      resolveFeatureContext({ projectRoot: root, file: "src/a.ts" })
    ).rejects.toThrow(FeatureMapValidationError);

    // 3. CLI --enable-mode parsing
    const parsedCli = parseCliArgs([
      "dev",
      "--root",
      root,
      "--enable-mode",
      "headless_context",
      "--enable-mode",
      "contract_and_test_evidence",
    ]);
    expect(parsedCli.modes).toEqual({
      headlessContext: true,
      contractAndTestEvidence: true,
    });

    // 4. Unimplemented mode backendRuntimeObservability fails loudly instead of silently pretending
    expect(
      () =>
        new PevDaemon({
          projectRoot: root,
          modes: { backendRuntimeObservability: true },
        })
    ).toThrow(/MODE_NOT_IMPLEMENTED/);

    // 5. Default Core Mode (all opt-in modes false): headless context & check report ingestion are ACTUALLY disabled!
    await writeFile(
      path.join(root, ".agent", "skill", "feature-map.json"),
      JSON.stringify({
        version: 1,
        skillDir: ".agent/skill",
        rules: [
          {
            id: "core-a",
            files: ["src/a.ts"],
            skills: [".agent/skill/a.md"],
          },
        ],
      }),
      "utf8"
    );
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");

    const coreDaemon = new PevDaemon({
      projectRoot: root,
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(coreDaemon);
    await coreDaemon.start();

    expect(coreDaemon.getHealth().enabledModes).toEqual({
      headlessContext: false,
      contractAndTestEvidence: false,
      backendRuntimeObservability: false,
    });

    const coreMcp = new DaemonMcpHttpClient({
      port: coreDaemon.port!,
      mcpToken: coreDaemon.mcpToken,
    });

    // No browser connected + headlessContext=false -> MODE_DISABLED
    const blockedCtx = await coreMcp.callTool(
      "pev_get_feature_context",
      { file: "src/a.ts" },
      10
    );
    expect((blockedCtx.result as { isError?: boolean }).isError).toBe(true);
    expect(
      (blockedCtx.result as { content: Array<{ text: string }> }).content[0]?.text
    ).toContain("MODE_DISABLED (headlessContext)");

    // contractAndTestEvidence=false -> MODE_DISABLED
    const blockedIngest = await coreMcp.callTool(
      "pev_ingest_check_report",
      {
        changeId: "chg-1",
        source: "structured_report",
        worktreeRoot: root,
        fileHashes: {},
        reportedAt: new Date().toISOString(),
      },
      11
    );
    expect((blockedIngest.result as { isError?: boolean }).isError).toBe(true);
    expect(
      (blockedIngest.result as { content: Array<{ text: string }> }).content[0]
        ?.text
    ).toContain("MODE_DISABLED (contractAndTestEvidence)");

    // 6. CLI --headless / --no-vite flag parsing for pure-backend/headless workflows
    const parsedHeadless = parseCliArgs([
      "dev",
      "--root",
      root,
      "--headless",
      "--enable-mode",
      "headless_context",
    ]);
    expect(parsedHeadless.headless).toBe(true);
    expect(parsedHeadless.modes).toEqual({ headlessContext: true });

    // 7. Benchmark-exposed MCP DX fixes: source enum in schema, actionable error listing valid values,
    //    object vitestJson support, and preservation of browser observation across tab heartbeat TTL expiry
    const ingestSchema = PEV_DAEMON_MCP_TOOLS.find(
      (t) => t.name === "pev_ingest_check_report"
    );
    expect(ingestSchema?.inputSchema.properties.source?.enum).toEqual([
      "vitest_json",
      "openapi_diff",
      "structured_report",
    ]);

    await coreDaemon.stop();

    let nowClockMs = Date.parse("2026-12-18T07:00:00.000Z");
    const optInDaemon = new PevDaemon({
      projectRoot: root,
      vitePort: 5199,
      tabTtlMs: 30_000,
      nowMs: () => nowClockMs,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(optInDaemon);
    await optInDaemon.start();
    const optInMcp = new DaemonMcpHttpClient({
      port: optInDaemon.port!,
      mcpToken: optInDaemon.mcpToken,
    });

    // Invalid source returns specific actionable message naming all allowed enum values
    const badSourceRpc = await optInMcp.callTool(
      "pev_ingest_check_report",
      {
        changeId: "chg-dx",
        source: "vitest",
        worktreeRoot: root,
        fileHashes: {},
        reportedAt: new Date(nowClockMs).toISOString(),
      },
      12
    );
    expect(badSourceRpc.error?.code).toBe(-32602);
    expect(badSourceRpc.error?.message).toContain('"vitest_json"');
    expect(badSourceRpc.error?.message).toContain('"openapi_diff"');
    expect(badSourceRpc.error?.message).toContain('"structured_report"');

    // Accepts parsed JSON object for vitestJson (in addition to raw JSON string)
    const { sha256 } = await import("@pev/core");
    const liveAHash = sha256("export const a = 1;\n");
    const objVitestRpc = await optInMcp.callTool(
      "pev_ingest_check_report",
      {
        changeId: "chg-dx-obj",
        source: "vitest_json",
        worktreeRoot: root,
        fileHashes: { "src/a.ts": liveAHash },
        reportedAt: new Date(nowClockMs).toISOString(),
        vitestJson: {
          success: true,
          testResults: [
            {
              name: path.join(root, "test", "a.test.ts"),
              assertionResults: [
                { fullName: "a works", status: "passed", failureMessages: [] },
              ],
            },
          ],
        },
      },
      13
    );
    expect(objVitestRpc.error).toBeUndefined();
    const objIngestPayload = JSON.parse(
      (objVitestRpc.result as { content: Array<{ text: string }> }).content[0]!
        .text
    ) as { ingested: { attributionStatus: string; tests: unknown[] } };
    expect(objIngestPayload.ingested.attributionStatus).toBe("verified_match");
    expect(objIngestPayload.ingested.tests).toHaveLength(1);

    // Tab heartbeat + observation at t=0, then advance clock past 30s TTL -> browser checks_passed MUST survive!
    optInDaemon.heartbeatTab({
      tabId: "tab-ttl",
      documentId: "doc-ttl",
      pageGeneration: 1,
      url: "http://127.0.0.1:5199/",
    });
    const ttlSession = await optInDaemon.beginExternalVerification({
      watchedFiles: ["src/a.ts"],
    });
    captureTestBrowserBaseline(optInDaemon, ttlSession, {
      tabId: "tab-ttl",
      documentId: "doc-ttl",
    });
    optInDaemon.observeVerification(ttlSession.verificationId, {
      tabId: "tab-ttl",
      documentId: "doc-ttl",
      pageGeneration: 1,
      observedAt: new Date(nowClockMs + 1_000).toISOString(),
      updateApplied: true,
      appliedFiles: ["/src/a.ts?t=1"],
      appliedFileHashes: readTestFileHashes(root, ["src/a.ts"]),
      crossedFullReload: false,
      events: [],
    });
    nowClockMs += 60_000; // exceed 30s tab TTL
    const afterTtl = optInDaemon.getVerificationEvidence(
      ttlSession.verificationId
    );
    expect(afterTtl.status).toBe("checks_passed");
    expect(
      afterTtl.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "frontend_runtime"
      )?.state
    ).toBe("passed");
  });
});
