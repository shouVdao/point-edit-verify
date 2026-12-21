import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonMcpHttpClient } from "@pev/mcp";
import type {
  ExternalVerificationSession,
  VerificationEvidence,
} from "@pev/protocol";
import {
  PEV_CSRF_HEADER,
  PEV_PROXY_SECRET_HEADER,
  PevDaemon,
} from "../../src/index.js";
import {
  captureTestBrowserBaseline,
  createM1TestHarness,
  parseToolPayload,
  readTestFileHashes,
} from "../fixtures/m1-checkout-harness.js";

const TEST_ORIGIN = ["http:", "", "127.0.0.1:5173"].join("/");
const TEST_URL = `${TEST_ORIGIN}/`;

const { activeDaemons, makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

async function bootstrapBrowserHeaders(
  baseUrl: string,
  proxySecret: string
): Promise<Record<string, string>> {
  const res = await fetch(`${baseUrl}/api/session/bootstrap`, {
    method: "POST",
    headers: {
      Origin: TEST_ORIGIN,
      [PEV_PROXY_SECRET_HEADER]: proxySecret,
    },
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  const body = (await res.json()) as { csrfToken: string };
  return {
    Origin: TEST_ORIGIN,
    Cookie: cookie,
    [PEV_CSRF_HEADER]: body.csrfToken,
    [PEV_PROXY_SECRET_HEADER]: proxySecret,
    "Content-Type": "application/json",
  };
}

describe("P1-B Overlay/Daemon/MCP rejection reason consistency", () => {
  it("keeps lastObservationRejection consistent across HTTP /api/verify/observe, Daemon getVerificationEvidence, and MCP pev_get_verification, then clears on newer accepted observation", async () => {
    const root = await makeTempDir("pev-p1b-consistency-");
    const srcDir = path.join(root, "src");
    await mkdir(srcDir, { recursive: true });
    const appPath = path.join(srcDir, "App.tsx");
    await writeFile(
      appPath,
      "export function App() { return <button>v1</button>; }\n",
      "utf8"
    );

    const daemon = new PevDaemon({
      projectRoot: root,
      externalVerifyTtlMs: 60_000,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    const reg = await daemon.start();
    daemon.setVitePort(5173);
    const baseUrl = `http://127.0.0.1:${reg.port}`;
    const headers = await bootstrapBrowserHeaders(baseUrl, daemon.proxySecret);

    daemon.heartbeatTab({
      tabId: "tab-p1b",
      documentId: "doc-p1b",
      pageGeneration: 1,
      url: TEST_URL,
    });

    const mcp = new DaemonMcpHttpClient({
      port: reg.port,
      mcpToken: daemon.mcpToken,
    });
    const session = parseToolPayload<ExternalVerificationSession>(
      await mcp.callTool(
        "pev_begin_external_verify",
        { watchedFiles: ["src/App.tsx"] },
        1
      )
    );
    captureTestBrowserBaseline(daemon, session, {
      tabId: "tab-p1b",
      documentId: "doc-p1b",
      pageGeneration: 1,
    });

    const hashes = readTestFileHashes(root, ["src/App.tsx"]);

    // 1. Accept round 2 first
    const r2Res = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: session.verificationId,
        observation: {
          tabId: "tab-p1b",
          documentId: "doc-p1b",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/App.tsx"],
          appliedFileHashes: hashes,
          crossedFullReload: false,
          sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
          events: [],
        },
      }),
    });
    expect(r2Res.status).toBe(200);
    const r2Body = (await r2Res.json()) as {
      ok: true;
      accepted: boolean;
      evidence: VerificationEvidence;
    };
    expect(r2Body.accepted).toBe(true);

    // 2. Submit stale round 1 -> HTTP 200 accepted:false, rejectionReason: stale_sequence
    const staleRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: session.verificationId,
        observation: {
          tabId: "tab-p1b",
          documentId: "doc-p1b",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/App.tsx"],
          appliedFileHashes: hashes,
          crossedFullReload: false,
          sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
          events: [],
        },
      }),
    });
    expect(staleRes.status).toBe(200);
    const staleBody = (await staleRes.json()) as {
      ok: true;
      accepted: boolean;
      rejectionReason?: string;
      evidence: VerificationEvidence & {
        lastObservationRejection?: { reason: string };
      };
    };
    expect(staleBody.accepted).toBe(false);
    expect(staleBody.rejectionReason).toBe("stale_sequence");
    expect(staleBody.evidence.lastObservationRejection?.reason).toBe(
      "stale_sequence"
    );

    const daemonEv = daemon.getVerificationEvidence(
      session.verificationId
    ) as VerificationEvidence & {
      lastObservationRejection?: { reason: string };
    };
    expect(daemonEv.lastObservationRejection?.reason).toBe("stale_sequence");

    const mcpEv = parseToolPayload<
      VerificationEvidence & { lastObservationRejection?: { reason: string } }
    >(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: session.verificationId },
        2
      )
    );
    expect(mcpEv.lastObservationRejection?.reason).toBe("stale_sequence");

    // 3. Submit strictly newer round 3 -> accepted:true clears lastObservationRejection everywhere
    const r3Res = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: session.verificationId,
        observation: {
          tabId: "tab-p1b",
          documentId: "doc-p1b",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/App.tsx"],
          appliedFileHashes: hashes,
          crossedFullReload: false,
          sequence: { documentGeneration: 1, updateRound: 3, eventSeq: 0 },
          events: [],
        },
      }),
    });
    expect(r3Res.status).toBe(200);
    const r3Body = (await r3Res.json()) as {
      ok: true;
      accepted: boolean;
      evidence: VerificationEvidence & {
        lastObservationRejection?: { reason: string };
      };
    };
    expect(r3Body.accepted).toBe(true);
    expect(r3Body.evidence.lastObservationRejection).toBeUndefined();

    const mcpRecovered = parseToolPayload<
      VerificationEvidence & { lastObservationRejection?: { reason: string } }
    >(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: session.verificationId },
        3
      )
    );
    expect(mcpRecovered.lastObservationRejection).toBeUndefined();
  });
});
