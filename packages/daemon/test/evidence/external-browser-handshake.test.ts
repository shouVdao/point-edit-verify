import { afterEach, describe, expect, it } from "vitest";
import type {
  ExternalVerificationSession,
  TabHeartbeatResponse,
  VerificationEvidence,
} from "@pev/protocol";
import {
  PEV_CSRF_HEADER,
  PEV_PROXY_SECRET_HEADER,
  PevDaemon,
} from "../../src/index.js";
import {
  createM1TestHarness,
  readTestFileHashes,
  seedCheckoutRepo,
} from "../fixtures/m1-checkout-harness.js";

const { activeDaemons, makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

async function bootstrapBrowserHeaders(
  baseUrl: string,
  origin: string,
  proxySecret: string
): Promise<Record<string, string>> {
  const res = await fetch(`${baseUrl}/api/session/bootstrap`, {
    method: "POST",
    headers: {
      Origin: origin,
      [PEV_PROXY_SECRET_HEADER]: proxySecret,
    },
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = (await res.json()) as { csrfToken: string };
  return {
    "Content-Type": "application/json",
    Origin: origin,
    Cookie: cookie,
    [PEV_CSRF_HEADER]: csrfToken,
    [PEV_PROXY_SECRET_HEADER]: proxySecret,
  };
}

describe("v0.3 M1.2-6: Daemon External Verification Browser Baseline Handshake & Multi-Tab Security", () => {
  it("delivers non-sensitive pendingExternalSessions on heartbeat, locks expectedFiles & write-once baseline, diffs pre-existing fingerprints, and keeps headless backend sessions unblocked", async () => {
    const root = await makeTempDir("pev-m12-6-handshake-");
    await seedCheckoutRepo(root);

    const vitePort = 5178;
    const origin = `http://127.0.0.1:${vitePort}`;
    const daemon = new PevDaemon({
      projectRoot: root,
      vitePort,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();
    const baseUrl = `http://127.0.0.1:${daemon.port}`;

    // 1. Pure backend headless session (no browser connected): browserBaselineStatus = not_applicable
    const headlessSession = await daemon.beginExternalVerification({
      watchedFiles: ["server/checkout-service.ts"],
    });
    expect(headlessSession.browserBaselineStatus).toBe("not_applicable");
    expect(headlessSession.browserBaselineReady).toBe(false);
    expect(headlessSession.status).toBe("no_browser_connected");

    // 2. Connect single browser tab via Cookie+CSRF
    const browserHeaders = await bootstrapBrowserHeaders(
      baseUrl,
      origin,
      daemon.proxySecret
    );
    const hb0Res = await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        tabId: "tab-alpha",
        documentId: "doc-1",
        pageGeneration: 1,
        url: `${origin}/checkout`,
      }),
    });
    expect(hb0Res.status).toBe(200);
    const hb0 = (await hb0Res.json()) as TabHeartbeatResponse;
    expect(hb0.connectedTabIds).toEqual(["tab-alpha"]);
    expect(hb0.pendingExternalSessions).toBeUndefined();

    // 3. Begin external verification for PayButton.tsx -> bound to tab-alpha, pending_browser
    const extSession: ExternalVerificationSession =
      await daemon.beginExternalVerification({
        watchedFiles: ["src/features/checkout/PayButton.tsx"],
      });
    expect(extSession.tabId).toBe("tab-alpha");
    expect(extSession.browserBaselineStatus).toBe("pending_browser");
    expect(extSession.browserBaselineReady).toBe(false);

    const preHandshakeEv = daemon.getVerificationEvidence(
      extSession.verificationId
    );
    expect(preHandshakeEv.browserBaseline).toEqual({
      status: "pending_browser",
      ready: false,
    });

    // 4. Next heartbeat delivers pendingExternalSessions strictly for tab-alpha (zero secrets/Skill body)
    const hb1Res = await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        tabId: "tab-alpha",
        documentId: "doc-1",
        pageGeneration: 1,
        url: `${origin}/checkout`,
      }),
    });
    expect(hb1Res.status).toBe(200);
    const hb1Text = await hb1Res.text();
    expect(hb1Text).not.toContain(daemon.mcpToken);
    expect(hb1Text).not.toContain("idempotency"); // Never leaks raw Skill prose
    const hb1 = JSON.parse(hb1Text) as TabHeartbeatResponse;
    expect(hb1.pendingExternalSessions).toHaveLength(1);
    expect(hb1.pendingExternalSessions![0]).toMatchObject({
      verificationId: extSession.verificationId,
      watchedFiles: ["src/features/checkout/PayButton.tsx"],
      tabId: "tab-alpha",
      baselineStatus: "pending_browser",
    });

    // 4b. No placeholder baseline exists: an observation before the real browser
    // handshake is rejected and cannot falsely produce checks_passed.
    const prematureObsRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: extSession.verificationId,
        observation: {
          tabId: "tab-alpha",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/features/checkout/PayButton.tsx?t=1"],
          crossedFullReload: false,
          events: [],
        },
      }),
    });
    expect(prematureObsRes.status).toBe(409);
    expect(((await prematureObsRes.json()) as { code: string }).code).toBe(
      "BASELINE_NOT_READY"
    );
    expect(
      daemon.getVerificationEvidence(extSession.verificationId).status
    ).toBe("waiting_for_runtime");

    // 5. Overlay uploads real baseline (attempting to tamper expectedFiles -> MUST be locked to daemon's watchedFiles!)
    const baselineRes = await fetch(`${baseUrl}/api/verify/baseline`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: extSession.verificationId,
        tabId: "tab-alpha",
        documentId: "doc-1",
        pageGeneration: 1,
        capturedAt: new Date().toISOString(),
        expectedFiles: ["src/Tampered.tsx"],
        viewport: { width: 1440, height: 900 },
        existingFingerprints: ["console_error:legacy-preexisting-1"],
      }),
    });
    expect(baselineRes.status).toBe(200);
    const baselineJson = (await baselineRes.json()) as {
      ok: true;
      evidence: VerificationEvidence;
    };
    expect(baselineJson.evidence.browserBaseline).toMatchObject({
      status: "ready",
      ready: true,
      viewport: { width: 1440, height: 900 },
      existingFingerprintCount: 1,
    });

    // 6. Write-once guard: a duplicate/late baseline upload MUST NOT launder a post-edit error into existingFingerprints!
    const dupBaselineRes = await fetch(`${baseUrl}/api/verify/baseline`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: extSession.verificationId,
        tabId: "tab-alpha",
        documentId: "doc-1",
        pageGeneration: 1,
        capturedAt: new Date().toISOString(),
        expectedFiles: ["src/features/checkout/PayButton.tsx"],
        viewport: { width: 640, height: 480 },
        existingFingerprints: [
          "console_error:legacy-preexisting-1",
          "uncaught_exception:new-post-edit-crash",
        ],
      }),
    });
    expect(dupBaselineRes.status).toBe(200);
    const afterDup = daemon.getVerificationEvidence(extSession.verificationId);
    expect(afterDup.browserBaseline?.viewport).toEqual({
      width: 1440,
      height: 900,
    });
    expect(afterDup.browserBaseline?.existingFingerprintCount).toBe(1);

    // 7. Tampered expectedFiles was ignored -> observing src/Tampered.tsx MUST stay waiting_for_runtime!
    const tamperedObsRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: extSession.verificationId,
        observation: {
          tabId: "tab-alpha",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/Tampered.tsx?t=1"],
          crossedFullReload: false,
          events: [],
        },
      }),
    });
    expect(tamperedObsRes.status).toBe(200);
    const tamperedEv = (await tamperedObsRes.json()) as {
      evidence: VerificationEvidence;
    };
    expect(tamperedEv.evidence.status).toBe("waiting_for_runtime");

    // 8. Matching observation with ONLY pre-existing error passes (filtered by real existingFingerprints!)
    const passObsRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: extSession.verificationId,
        observation: {
          tabId: "tab-alpha",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/features/checkout/PayButton.tsx?t=2"],
          appliedFileHashes: readTestFileHashes(root, [
            "src/features/checkout/PayButton.tsx",
          ]),
          crossedFullReload: false,
          events: [
            {
              kind: "console_error",
              fingerprint: "console_error:legacy-preexisting-1",
              message: "Pre-existing legacy warning",
              timestamp: new Date().toISOString(),
            },
          ],
        },
      }),
    });
    expect(passObsRes.status).toBe(200);
    const passEv = (await passObsRes.json()) as {
      evidence: VerificationEvidence;
    };
    expect(passEv.evidence.status).toBe("checks_passed");
    expect(passEv.evidence.newErrors).toEqual([]);

    // 9. Genuine new post-edit crash is NOT laundered by the duplicate baseline -> regression_detected!
    const crashObsRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: extSession.verificationId,
        observation: {
          tabId: "tab-alpha",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/features/checkout/PayButton.tsx?t=3"],
          crossedFullReload: false,
          events: [
            {
              kind: "console_error",
              fingerprint: "console_error:legacy-preexisting-1",
              message: "Pre-existing legacy warning",
              timestamp: new Date().toISOString(),
            },
            {
              kind: "uncaught_exception",
              fingerprint: "uncaught_exception:new-post-edit-crash",
              message: "Checkout render failed",
              timestamp: new Date().toISOString(),
            },
          ],
        },
      }),
    });
    expect(crashObsRes.status).toBe(200);
    const crashEv = (await crashObsRes.json()) as {
      evidence: VerificationEvidence;
    };
    expect(crashEv.evidence.status).toBe("regression_detected");
    expect(crashEv.evidence.newErrors).toHaveLength(1);
    expect(crashEv.evidence.newErrors[0]?.fingerprint).toBe(
      "uncaught_exception:new-post-edit-crash"
    );
  });

  it("enforces strict multi-tab isolation: blocks unbound claims (409 TAB_UNBOUND) and cross-tab baseline/observation hijacking (409 TAB_MISMATCH)", async () => {
    const root = await makeTempDir("pev-m12-6-multitab-");
    await seedCheckoutRepo(root);

    const vitePort = 5179;
    const origin = `http://127.0.0.1:${vitePort}`;
    const daemon = new PevDaemon({
      projectRoot: root,
      vitePort,
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const browserHeaders = await bootstrapBrowserHeaders(
      baseUrl,
      origin,
      daemon.proxySecret
    );

    // Connect two tabs
    for (const tabId of ["tab-A", "tab-B"]) {
      await fetch(`${baseUrl}/api/tabs/heartbeat`, {
        method: "POST",
        headers: browserHeaders,
        body: JSON.stringify({
          tabId,
          documentId: `doc-${tabId}`,
          pageGeneration: 1,
          url: `${origin}/checkout`,
        }),
      });
    }

    // 1. Unbound external session with 2 tabs -> multiple_tabs & NOT delivered to either tab
    const unbound = await daemon.beginExternalVerification({
      watchedFiles: ["src/features/checkout/PayButton.tsx"],
    });
    expect(unbound.status).toBe("multiple_tabs");
    expect(unbound.browserBaselineStatus).toBe("not_applicable");

    for (const tabId of ["tab-A", "tab-B"]) {
      const hbRes = await fetch(`${baseUrl}/api/tabs/heartbeat`, {
        method: "POST",
        headers: browserHeaders,
        body: JSON.stringify({
          tabId,
          documentId: `doc-${tabId}`,
          pageGeneration: 1,
          url: `${origin}/checkout`,
        }),
      });
      const hb = (await hbRes.json()) as TabHeartbeatResponse;
      expect(hb.pendingExternalSessions).toBeUndefined();
    }

    // Attempting to claim unbound session from tab-A -> 409 TAB_UNBOUND
    const claimRes = await fetch(`${baseUrl}/api/verify/baseline`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: unbound.verificationId,
        tabId: "tab-A",
        documentId: "doc-tab-A",
        pageGeneration: 1,
        capturedAt: new Date().toISOString(),
        expectedFiles: ["src/features/checkout/PayButton.tsx"],
        viewport: { width: 1280, height: 800 },
        existingFingerprints: [],
      }),
    });
    expect(claimRes.status).toBe(409);
    expect(((await claimRes.json()) as { code: string }).code).toBe(
      "TAB_UNBOUND"
    );

    // 2. Explicitly bound external session to tab-A -> ONLY tab-A receives it on heartbeat
    const bound = await daemon.beginExternalVerification({
      watchedFiles: ["src/features/checkout/PayButton.tsx"],
      tabId: "tab-A",
    });
    expect(bound.tabId).toBe("tab-A");
    expect(bound.browserBaselineStatus).toBe("pending_browser");

    const hbA = (await (
      await fetch(`${baseUrl}/api/tabs/heartbeat`, {
        method: "POST",
        headers: browserHeaders,
        body: JSON.stringify({
          tabId: "tab-A",
          documentId: "doc-tab-A",
          pageGeneration: 1,
          url: `${origin}/checkout`,
        }),
      })
    ).json()) as TabHeartbeatResponse;
    expect(hbA.pendingExternalSessions?.map((s) => s.verificationId)).toEqual([
      bound.verificationId,
    ]);

    const hbB = (await (
      await fetch(`${baseUrl}/api/tabs/heartbeat`, {
        method: "POST",
        headers: browserHeaders,
        body: JSON.stringify({
          tabId: "tab-B",
          documentId: "doc-tab-B",
          pageGeneration: 1,
          url: `${origin}/checkout`,
        }),
      })
    ).json()) as TabHeartbeatResponse;
    expect(hbB.pendingExternalSessions).toBeUndefined();

    // tab-B attempting to hijack baseline or observation -> 409 TAB_MISMATCH
    const hijackBase = await fetch(`${baseUrl}/api/verify/baseline`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: bound.verificationId,
        tabId: "tab-B",
        documentId: "doc-tab-B",
        pageGeneration: 1,
        capturedAt: new Date().toISOString(),
        expectedFiles: ["src/features/checkout/PayButton.tsx"],
        viewport: { width: 800, height: 600 },
        existingFingerprints: [],
      }),
    });
    expect(hijackBase.status).toBe(409);
    expect(((await hijackBase.json()) as { code: string }).code).toBe(
      "TAB_MISMATCH"
    );

    const hijackObs = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: bound.verificationId,
        observation: {
          tabId: "tab-B",
          documentId: "doc-tab-B",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/features/checkout/PayButton.tsx"],
          crossedFullReload: false,
          events: [],
        },
      }),
    });
    expect(hijackObs.status).toBe(409);
    expect(((await hijackObs.json()) as { code: string }).code).toBe(
      "TAB_MISMATCH"
    );

    // tab-A baseline remains pending_browser and unpolluted
    expect(
      daemon.getVerificationEvidence(bound.verificationId).browserBaseline
    ).toEqual({
      status: "pending_browser",
      ready: false,
    });

    // A zero viewport (the old placeholder shape) is rejected at HTTP validation.
    const zeroViewportRes = await fetch(`${baseUrl}/api/verify/baseline`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: bound.verificationId,
        tabId: "tab-A",
        documentId: "doc-tab-A",
        pageGeneration: 1,
        capturedAt: new Date().toISOString(),
        expectedFiles: ["src/features/checkout/PayButton.tsx"],
        viewport: { width: 0, height: 0 },
        existingFingerprints: [],
      }),
    });
    expect(zeroViewportRes.status).toBe(400);
  });

  it("rejects late baseline/observation on expired sessions (409 SESSION_EXPIRED), invalid viewports (400), and MCP Bearer auth on /api/verify/baseline (403)", async () => {
    const root = await makeTempDir("pev-m12-6-expiry-sec-");
    await seedCheckoutRepo(root);

    let clockMs = Date.parse("2026-12-18T12:00:00.000Z");
    const vitePort = 5180;
    const origin = `http://127.0.0.1:${vitePort}`;
    const daemon = new PevDaemon({
      projectRoot: root,
      vitePort,
      externalVerifyTtlMs: 30_000,
      nowMs: () => clockMs,
      now: () => new Date(clockMs).toISOString(),
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const browserHeaders = await bootstrapBrowserHeaders(
      baseUrl,
      origin,
      daemon.proxySecret
    );

    await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        tabId: "tab-sec",
        documentId: "doc-sec",
        pageGeneration: 1,
        url: `${origin}/checkout`,
      }),
    });

    const session = await daemon.beginExternalVerification({
      watchedFiles: ["src/features/checkout/PayButton.tsx"],
    });

    // 1. Channel isolation: MCP Bearer token MUST be rejected with 403 on /api/verify/baseline
    const bearerRes = await fetch(`${baseUrl}/api/verify/baseline`, {
      method: "POST",
      headers: {
        ...browserHeaders,
        Authorization: `Bearer ${daemon.mcpToken}`,
      },
      body: JSON.stringify({
        changeId: session.verificationId,
        tabId: "tab-sec",
        documentId: "doc-sec",
        pageGeneration: 1,
        capturedAt: new Date(clockMs).toISOString(),
        expectedFiles: ["src/features/checkout/PayButton.tsx"],
        viewport: { width: 1280, height: 720 },
        existingFingerprints: [],
      }),
    });
    expect(bearerRes.status).toBe(403);

    // 2. Negative viewport rejected with 400
    const badViewportRes = await fetch(`${baseUrl}/api/verify/baseline`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: session.verificationId,
        tabId: "tab-sec",
        documentId: "doc-sec",
        pageGeneration: 1,
        capturedAt: new Date(clockMs).toISOString(),
        expectedFiles: ["src/features/checkout/PayButton.tsx"],
        viewport: { width: -10, height: 720 },
        existingFingerprints: [],
      }),
    });
    expect(badViewportRes.status).toBe(400);

    // 3. Advance clock past TTL -> heartbeat omits expired session and baseline/observe return 409 SESSION_EXPIRED
    clockMs += 60_000;
    const hbExpired = (await (
      await fetch(`${baseUrl}/api/tabs/heartbeat`, {
        method: "POST",
        headers: browserHeaders,
        body: JSON.stringify({
          tabId: "tab-sec",
          documentId: "doc-sec",
          pageGeneration: 1,
          url: `${origin}/checkout`,
        }),
      })
    ).json()) as TabHeartbeatResponse;
    expect(hbExpired.pendingExternalSessions).toBeUndefined();

    const lateBaselineRes = await fetch(`${baseUrl}/api/verify/baseline`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: session.verificationId,
        tabId: "tab-sec",
        documentId: "doc-sec",
        pageGeneration: 1,
        capturedAt: new Date(clockMs).toISOString(),
        expectedFiles: ["src/features/checkout/PayButton.tsx"],
        viewport: { width: 1280, height: 720 },
        existingFingerprints: [],
      }),
    });
    expect(lateBaselineRes.status).toBe(409);
    expect(((await lateBaselineRes.json()) as { code: string }).code).toBe(
      "SESSION_EXPIRED"
    );

    const lateObsRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: session.verificationId,
        observation: {
          tabId: "tab-sec",
          documentId: "doc-sec",
          pageGeneration: 1,
          observedAt: new Date(clockMs).toISOString(),
          updateApplied: true,
          appliedFiles: ["/src/features/checkout/PayButton.tsx"],
          crossedFullReload: false,
          events: [],
        },
      }),
    });
    expect(lateObsRes.status).toBe(409);
    expect(((await lateObsRes.json()) as { code: string }).code).toBe(
      "SESSION_EXPIRED"
    );
  });

  it("delivers every bound active session on heartbeat without a hidden 32-session truncation", async () => {
    const root = await makeTempDir("pev-m12-6-many-");
    await seedCheckoutRepo(root);

    const daemon = new PevDaemon({
      projectRoot: root,
      maxExternalVerifySessions: 40,
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    daemon.heartbeatTab({
      tabId: "tab-many",
      documentId: "doc-many",
      pageGeneration: 1,
      url: "http://127.0.0.1:5173/checkout",
    });

    const ids: string[] = [];
    for (let index = 0; index < 33; index += 1) {
      const session = await daemon.beginExternalVerification({
        watchedFiles: ["src/features/checkout/PayButton.tsx"],
      });
      ids.push(session.verificationId);
    }

    const pending =
      daemon.heartbeatTab({
        tabId: "tab-many",
        documentId: "doc-many",
        pageGeneration: 1,
        url: "http://127.0.0.1:5173/checkout",
      }).pendingExternalSessions ?? [];
    expect(pending).toHaveLength(33);
    expect(pending.map((entry) => entry.verificationId)).toEqual(ids);
    expect(pending.every((entry) => entry.tabId === "tab-many")).toBe(true);
  });
});
