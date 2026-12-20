import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonMcpHttpClient } from "@pev/mcp";
import type {
  ObservationDeliveryFailure,
  RuntimeObservation,
  VerificationEvidence,
} from "@pev/protocol";
import {
  PEV_CSRF_HEADER,
  PEV_PROXY_SECRET_HEADER,
  PevDaemon,
  VerificationSessionConflictError,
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

async function seedTwoCompRepo(root: string): Promise<{
  fileA: string;
  fileB: string;
}> {
  const srcDir = path.join(root, "src");
  await mkdir(srcDir, { recursive: true });
  const fileA = path.join(srcDir, "CompA.tsx");
  const fileB = path.join(srcDir, "CompB.tsx");
  await writeFile(
    fileA,
    "export function CompA() { return <div>A v0</div>; }\n",
    "utf8"
  );
  await writeFile(
    fileB,
    "export function CompB() { return <div>B v0</div>; }\n",
    "utf8"
  );
  return { fileA, fileB };
}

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

describe("v0.3 Stabilization Review Follow-ups (S2 version binding, S2 file anomalies, S1 legacy guard, S5 visibility)", () => {
  it("S2: blocks delayed v1 observation (with v1 hash OR missing appliedFileHashes) after v2 is saved, handles concurrent next-round HMR & near-expiry", async () => {
    const root = await makeTempDir("pev-s2-version-bind-");
    const { fileA } = await seedTwoCompRepo(root);

    let clockMs = Date.parse("2026-12-20T09:00:00.000Z");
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

    daemon.heartbeatTab({
      tabId: "tab-vbind",
      documentId: "doc-1",
      pageGeneration: 1,
      url: TEST_URL,
    });

    // --- Case 1: Delayed v1 observation carrying v1 hash arrives AFTER v2 is written to disk ---
    const s1 = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx"],
    });
    captureTestBrowserBaseline(daemon, s1);

    await writeFile(
      fileA,
      "export function CompA() { return <div>A v1</div>; }\n",
      "utf8"
    );
    const v1Hashes = readTestFileHashes(root, ["src/CompA.tsx"]);
    const delayedV1Obs: RuntimeObservation = {
      tabId: "tab-vbind",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: new Date(clockMs + 1_000).toISOString(),
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=1"],
      appliedFileHashes: v1Hashes,
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      events: [],
    };

    // Save v2 BEFORE delayed v1 observation is delivered!
    await writeFile(
      fileA,
      "export function CompA() { return <div>A v2 broken or unverified</div>; }\n",
      "utf8"
    );
    const v2Hashes = readTestFileHashes(root, ["src/CompA.tsx"]);

    const afterDelayedV1 = daemon.observeVerification(
      s1.verificationId,
      delayedV1Obs
    );
    expect(afterDelayedV1.status).toBe("inconclusive");
    expect(afterDelayedV1.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(afterDelayedV1.summaryDimensions?.evidenceLifecycle).toBe("superseded");
    expect(afterDelayedV1.summaryDimensions?.driftedFiles).toContain(
      "src/CompA.tsx"
    );

    // Next-round v2 observation with matching v2 hash recovers cleanly to checks_passed / passed
    const round2Obs: RuntimeObservation = {
      tabId: "tab-vbind",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: new Date(clockMs + 2_000).toISOString(),
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=2"],
      appliedFileHashes: v2Hashes,
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
      events: [],
    };
    const afterRound2 = daemon.observeVerification(s1.verificationId, round2Obs);
    expect(afterRound2.status).toBe("checks_passed");
    expect(afterRound2.summaryDimensions?.overallVerdict).toBe("passed");

    // --- Case 2: Concurrent next-round HMR (round 2) arrives BEFORE delayed round 1 ---
    const sConcurrent = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx"],
    });
    captureTestBrowserBaseline(daemon, sConcurrent);
    const round2First = daemon.observeVerificationWithResult(
      sConcurrent.verificationId,
      round2Obs
    );
    expect(round2First.accepted).toBe(true);
    expect(round2First.evidence.status).toBe("checks_passed");
    expect(round2First.evidence.summaryDimensions?.overallVerdict).toBe("passed");

    // Delayed round 1 arrives later -> idempotently rejected, must NOT poison round 2's confirmed v2 hash
    const lateRound1 = daemon.observeVerificationWithResult(
      sConcurrent.verificationId,
      delayedV1Obs
    );
    expect(lateRound1.accepted).toBe(false);
    expect(lateRound1.rejectionReason).toBe("stale_sequence");
    expect(lateRound1.evidence.status).toBe("checks_passed");
    expect(lateRound1.evidence.summaryDimensions?.overallVerdict).toBe("passed");

    // --- Case 3: Observation omitting appliedFileHashes MUST NOT falsely pass ---
    const sNoHash = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx"],
    });
    captureTestBrowserBaseline(daemon, sNoHash);
    const noHashObs: RuntimeObservation = {
      tabId: "tab-vbind",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: new Date(clockMs + 3_000).toISOString(),
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=3"],
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      events: [],
    };
    const afterNoHash = daemon.observeVerification(sNoHash.verificationId, noHashObs);
    expect(afterNoHash.status).toBe("inconclusive");
    expect(afterNoHash.fileAttribution).toBe("missing_version_binding");
    expect(afterNoHash.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(afterNoHash.frontendFileStateIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: "src/CompA.tsx",
          kind: "missing_version_binding",
        }),
      ])
    );

    // --- Case 4: Near-expiry vs post-expiry delayed observation ---
    clockMs += 59_000; // 1s before 60s expiry
    const nearExpiry = daemon.observeVerification(sNoHash.verificationId, {
      ...round2Obs,
      sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
    });
    expect(nearExpiry.status).toBe("checks_passed");
    expect(nearExpiry.summaryDimensions?.overallVerdict).toBe("passed");

    clockMs += 2_000; // now expired
    expect(() =>
      daemon.observeVerification(sNoHash.verificationId, {
        ...round2Obs,
        sequence: { documentGeneration: 1, updateRound: 3, eventSeq: 0 },
      })
    ).toThrow(VerificationSessionConflictError);
    const expiredEv = daemon.getVerificationEvidence(sNoHash.verificationId);
    expect(expiredEv.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(expiredEv.summaryDimensions?.evidenceLifecycle).toBe("expired");
  });

  it("S2: explicitly distinguishes deleted/renamed, unreadable, and uncovered_baseline watched frontend files", async () => {
    const root = await makeTempDir("pev-s2-file-anomalies-");
    const { fileA, fileB } = await seedTwoCompRepo(root);

    const daemon = new PevDaemon({
      projectRoot: root,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    daemon.heartbeatTab({
      tabId: "tab-anom",
      documentId: "doc-1",
      pageGeneration: 1,
      url: TEST_URL,
    });

    // 1. Delete / rename CompB while confirming CompA -> MUST be inconclusive with kind: "deleted"
    const sDel = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx", "src/CompB.tsx"],
    });
    captureTestBrowserBaseline(daemon, sDel);

    await rename(fileB, path.join(root, "src", "CompBRenamed.tsx"));
    const afterRename = daemon.observeVerification(sDel.verificationId, {
      tabId: "tab-anom",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-20T09:05:00.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=1"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompA.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      events: [],
    });
    expect(afterRename.status).toBe("inconclusive");
    expect(afterRename.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(afterRename.frontendFileStateIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "src/CompB.tsx", kind: "deleted" }),
      ])
    );

    // 2. Replace CompB with a directory (unreadable as regular file) -> kind: "unreadable"
    await mkdir(fileB);
    const afterDir = daemon.getVerificationEvidence(sDel.verificationId);
    expect(afterDir.status).toBe("inconclusive");
    expect(afterDir.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(afterDir.frontendFileStateIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "src/CompB.tsx", kind: "unreadable" }),
      ])
    );

    // Restore CompB as a regular file and confirm both
    await rm(fileB, { recursive: true, force: true });
    await writeFile(
      fileB,
      "export function CompB() { return <div>B restored</div>; }\n",
      "utf8"
    );
    const afterRestoreB = daemon.observeVerification(sDel.verificationId, {
      tabId: "tab-anom",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-20T09:05:05.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompB.tsx?t=2"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompB.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
      events: [],
    });
    expect(afterRestoreB.status).toBe("checks_passed");
    expect(afterRestoreB.summaryDimensions?.overallVerdict).toBe("passed");

    // Deleting CompB AFTER confirmation -> drifted + kind: "deleted" -> inconclusive / superseded
    await rm(fileB, { force: true });
    const afterPostConfirmDel = daemon.getVerificationEvidence(
      sDel.verificationId
    );
    expect(afterPostConfirmDel.status).toBe("inconclusive");
    expect(afterPostConfirmDel.summaryDimensions?.overallVerdict).toBe(
      "inconclusive"
    );
    expect(afterPostConfirmDel.summaryDimensions?.evidenceLifecycle).toBe(
      "superseded"
    );
    expect(afterPostConfirmDel.frontendFileStateIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "src/CompB.tsx", kind: "deleted" }),
      ])
    );

    // 3. Uncovered baseline file (budget_exceeded) cannot be silently assumed unmodified!
    await daemon.stop();
    await writeFile(
      fileB,
      `export function CompB() { return <div>${"x".repeat(400)}</div>; }\n`,
      "utf8"
    );
    const tightDaemon = new PevDaemon({
      projectRoot: root,
      baselineMemoryBudgetBytes: 80, // Fits CompA (~55B) but NOT CompB (~450B)
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(tightDaemon);
    await tightDaemon.start();
    tightDaemon.heartbeatTab({
      tabId: "tab-tight",
      documentId: "doc-1",
      pageGeneration: 1,
      url: TEST_URL,
    });

    const sUncovered = await tightDaemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx", "src/CompB.tsx"],
    });
    expect(
      sUncovered.baselineCoverage?.uncoveredFiles.some(
        (u) => u.path === "src/CompB.tsx" && u.reason === "budget_exceeded"
      )
    ).toBe(true);
    captureTestBrowserBaseline(tightDaemon, sUncovered);

    // Confirming ONLY CompA while CompB is uncovered_baseline -> MUST be inconclusive!
    const onlyAConfirmed = tightDaemon.observeVerification(
      sUncovered.verificationId,
      {
        tabId: "tab-tight",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-20T09:06:00.000Z",
        updateApplied: true,
        appliedFiles: ["/src/CompA.tsx?t=1"],
        appliedFileHashes: readTestFileHashes(root, ["src/CompA.tsx"]),
        crossedFullReload: false,
        sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
        events: [],
      }
    );
    expect(onlyAConfirmed.status).toBe("inconclusive");
    expect(onlyAConfirmed.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(onlyAConfirmed.frontendFileStateIssues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: "src/CompB.tsx",
          kind: "uncovered_baseline",
        }),
      ])
    );

    // Once CompB itself is confirmed with its real live hash -> recovers to checks_passed / passed!
    const confirmBToo = tightDaemon.observeVerification(
      sUncovered.verificationId,
      {
        tabId: "tab-tight",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-20T09:06:01.000Z",
        updateApplied: true,
        appliedFiles: ["/src/CompB.tsx?t=1"],
        appliedFileHashes: readTestFileHashes(root, ["src/CompB.tsx"]),
        crossedFullReload: false,
        sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
        events: [],
      }
    );
    expect(confirmBToo.status).toBe("checks_passed");
    expect(confirmBToo.summaryDimensions?.overallVerdict).toBe("passed");
    expect(confirmBToo.frontendFileStateIssues).toBeUndefined();
  });

  it("S1: blocks unsequenced legacy observations from overriding sequenced evidence across HTTP /api/verify/observe and MCP", async () => {
    const root = await makeTempDir("pev-s1-legacy-guard-");
    await seedTwoCompRepo(root);

    const daemon = new PevDaemon({
      projectRoot: root,
      vitePort: 5173,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;
    const headers = await bootstrapBrowserHeaders(baseUrl, daemon.proxySecret);
    const mcp = new DaemonMcpHttpClient({
      port: reg.port,
      mcpToken: daemon.mcpToken,
    });

    await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tabId: "tab-leg",
        documentId: "doc-1",
        pageGeneration: 1,
        url: TEST_URL,
      }),
    });

    const sSeq = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx"],
    });
    captureTestBrowserBaseline(daemon, sSeq, {
      tabId: "tab-leg",
      documentId: "doc-1",
    });

    const compAHashes = readTestFileHashes(root, ["src/CompA.tsx"]);

    // 1. Sequenced failure (1, 1, 1) accepted via HTTP
    const failRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: sSeq.verificationId,
        observation: {
          tabId: "tab-leg",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: "2026-12-20T09:10:00.000Z",
          updateApplied: true,
          appliedFiles: ["/src/CompA.tsx?t=1"],
          appliedFileHashes: compAHashes,
          crossedFullReload: false,
          sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 1 },
          events: [
            {
              kind: "uncaught_exception",
              fingerprint: "uncaught:seq-err-1",
              message: "Sequenced crash 1",
              timestamp: "2026-12-20T09:10:00.000Z",
            },
          ],
        },
      }),
    });
    expect(failRes.status).toBe(200);
    const failBody = (await failRes.json()) as {
      accepted: boolean;
      evidence: VerificationEvidence;
    };
    expect(failBody.accepted).toBe(true);
    expect(failBody.evidence.status).toBe("regression_detected");

    // 2. Unsequenced legacy error at same generation MUST NOT overwrite sequenced evidence
    const legacyAfterSeqErrRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: sSeq.verificationId,
        observation: {
          tabId: "tab-leg",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: "2026-12-20T09:10:05.000Z",
          updateApplied: true,
          appliedFiles: ["/src/CompA.tsx?t=1"],
          appliedFileHashes: compAHashes,
          crossedFullReload: false,
          events: [
            {
              kind: "uncaught_exception",
              fingerprint: "uncaught:legacy-override-attempt",
              message: "Legacy error trying to erase sequence watermark",
              timestamp: "2026-12-20T09:10:05.000Z",
            },
          ],
        },
      }),
    });
    expect(legacyAfterSeqErrRes.status).toBe(200);
    const legacyAfterSeqErr = (await legacyAfterSeqErrRes.json()) as {
      accepted: boolean;
      rejectionReason?: string;
      evidence: VerificationEvidence;
    };
    expect(legacyAfterSeqErr.accepted).toBe(false);
    expect(legacyAfterSeqErr.rejectionReason).toBe(
      "legacy_cannot_override_sequenced"
    );
    expect(legacyAfterSeqErr.evidence.newErrors[0]?.fingerprint).toBe(
      "uncaught:seq-err-1"
    );

    // 3. Sequenced genuine recovery (1, 2, 0) succeeds
    const passRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: sSeq.verificationId,
        observation: {
          tabId: "tab-leg",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: "2026-12-20T09:10:10.000Z",
          updateApplied: true,
          appliedFiles: ["/src/CompA.tsx?t=2"],
          appliedFileHashes: compAHashes,
          crossedFullReload: false,
          sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
          events: [],
        },
      }),
    });
    expect(((await passRes.json()) as { accepted: boolean }).accepted).toBe(true);

    // 4. Unsequenced legacy error (different documentId AND higher pageGeneration) MUST be rejected!
    for (const [docId, gen] of [
      ["doc-1", 1],
      ["doc-other", 1],
      ["doc-other", 2],
    ] as const) {
      const spoofRes = await fetch(`${baseUrl}/api/verify/observe`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          changeId: sSeq.verificationId,
          observation: {
            tabId: "tab-leg",
            documentId: docId,
            pageGeneration: gen,
            observedAt: "2026-12-20T09:10:20.000Z",
            updateApplied: true,
            appliedFiles: ["/src/CompA.tsx?t=2"],
            appliedFileHashes: compAHashes,
            crossedFullReload: gen > 1,
            events: [
              {
                kind: "uncaught_exception",
                fingerprint: `uncaught:legacy-${docId}-${gen}`,
                message: "Stale legacy message",
                timestamp: "2026-12-20T09:10:20.000Z",
              },
            ],
          },
        }),
      });
      expect(spoofRes.status).toBe(200);
      const spoofBody = (await spoofRes.json()) as {
        accepted: boolean;
        rejectionReason?: string;
        evidence: VerificationEvidence;
      };
      expect(spoofBody.accepted).toBe(false);
      expect(spoofBody.rejectionReason).toBe("legacy_cannot_override_sequenced");
      expect(spoofBody.evidence.status).toBe("checks_passed");
    }

    // 5. Duplicate sequence replay returns HTTP 200 with explicit accepted: false
    const dupRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: sSeq.verificationId,
        observation: {
          tabId: "tab-leg",
          documentId: "doc-1",
          pageGeneration: 1,
          observedAt: "2026-12-20T09:10:25.000Z",
          updateApplied: true,
          appliedFiles: ["/src/CompA.tsx?t=2"],
          appliedFileHashes: compAHashes,
          crossedFullReload: false,
          sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
          events: [],
        },
      }),
    });
    const dupBody = (await dupRes.json()) as {
      accepted: boolean;
      rejectionReason?: string;
    };
    expect(dupRes.status).toBe(200);
    expect(dupBody.accepted).toBe(false);
    expect(dupBody.rejectionReason).toBe("duplicate_sequence");

    // MCP pev_get_verification sees untouched checks_passed / passed
    const mcpEv = parseToolPayload<VerificationEvidence>(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: sSeq.verificationId },
        1
      )
    );
    expect(mcpEv.status).toBe("checks_passed");
    expect(mcpEv.summaryDimensions?.overallVerdict).toBe("passed");

    // 6. Pure-legacy session: different-document late message & stale-timestamp error rejected,
    //    while same-document newer error updates regression cleanly
    const sPureLegacy = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompB.tsx"],
    });
    captureTestBrowserBaseline(daemon, sPureLegacy, {
      tabId: "tab-leg",
      documentId: "doc-1",
    });
    const compBHashes = readTestFileHashes(root, ["src/CompB.tsx"]);

    const leg1 = daemon.observeVerificationWithResult(sPureLegacy.verificationId, {
      tabId: "tab-leg",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-20T09:11:10.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompB.tsx"],
      appliedFileHashes: compBHashes,
      crossedFullReload: false,
      events: [
        {
          kind: "uncaught_exception",
          fingerprint: "uncaught:leg-1",
          message: "Legacy err 1",
          timestamp: "2026-12-20T09:11:10.000Z",
        },
      ],
    });
    expect(leg1.accepted).toBe(true);

    const diffDocLegacy = daemon.observeVerificationWithResult(
      sPureLegacy.verificationId,
      {
        tabId: "tab-leg",
        documentId: "doc-other",
        pageGeneration: 1,
        observedAt: "2026-12-20T09:11:20.000Z",
        updateApplied: true,
        appliedFiles: ["/src/CompB.tsx"],
        appliedFileHashes: compBHashes,
        crossedFullReload: false,
        events: [
          {
            kind: "uncaught_exception",
            fingerprint: "uncaught:diff-doc",
            message: "Different doc late error",
            timestamp: "2026-12-20T09:11:20.000Z",
          },
        ],
      }
    );
    expect(diffDocLegacy.accepted).toBe(false);
    expect(diffDocLegacy.rejectionReason).toBe("legacy_document_mismatch");

    const olderErrLegacy = daemon.observeVerificationWithResult(
      sPureLegacy.verificationId,
      {
        tabId: "tab-leg",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-20T09:11:05.000Z",
        updateApplied: true,
        appliedFiles: ["/src/CompB.tsx"],
        appliedFileHashes: compBHashes,
        crossedFullReload: false,
        events: [
          {
            kind: "uncaught_exception",
            fingerprint: "uncaught:older-ts",
            message: "Older timestamp error",
            timestamp: "2026-12-20T09:11:05.000Z",
          },
        ],
      }
    );
    expect(olderErrLegacy.accepted).toBe(false);
    expect(olderErrLegacy.rejectionReason).toBe("legacy_stale_timestamp");

    const newerErrLegacy = daemon.observeVerificationWithResult(
      sPureLegacy.verificationId,
      {
        tabId: "tab-leg",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-20T09:11:30.000Z",
        updateApplied: true,
        appliedFiles: ["/src/CompB.tsx"],
        appliedFileHashes: compBHashes,
        crossedFullReload: false,
        events: [
          {
            kind: "uncaught_exception",
            fingerprint: "uncaught:newer-leg-err",
            message: "Newer same-gen legacy error",
            timestamp: "2026-12-20T09:11:30.000Z",
          },
        ],
      }
    );
    expect(newerErrLegacy.accepted).toBe(true);
    expect(newerErrLegacy.evidence.status).toBe("regression_detected");
    expect(newerErrLegacy.evidence.newErrors[0]?.fingerprint).toBe(
      "uncaught:newer-leg-err"
    );
  });

  it("S5: surfaces permanent delivery failures over authenticated heartbeat to MCP pev_get_verification, enforces multi-tab isolation, and recovers on newer observation", async () => {
    const root = await makeTempDir("pev-s5-daemon-mcp-");
    await seedTwoCompRepo(root);

    const daemon = new PevDaemon({
      projectRoot: root,
      vitePort: 5173,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;
    const headers = await bootstrapBrowserHeaders(baseUrl, daemon.proxySecret);
    const mcp = new DaemonMcpHttpClient({
      port: reg.port,
      mcpToken: daemon.mcpToken,
    });

    await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tabId: "tab-A",
        documentId: "doc-A",
        pageGeneration: 1,
        url: TEST_URL,
      }),
    });

    const session = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx"],
      tabId: "tab-A",
    });
    captureTestBrowserBaseline(daemon, session, {
      tabId: "tab-A",
      documentId: "doc-A",
    });

    const failure: ObservationDeliveryFailure = {
      verificationId: session.verificationId,
      kind: "retries_exhausted",
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      attempts: 4,
      reason: "HTTP 503 Service Unavailable",
      failedAt: "2026-12-20T09:15:00.000Z",
    };

    // 1. Multi-tab isolation: Tab B MUST NOT be able to poison Tab A's session!
    const poisonRes = await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tabId: "tab-B",
        documentId: "doc-B",
        pageGeneration: 1,
        url: TEST_URL,
        deliveryFailures: [failure],
      }),
    });
    expect(poisonRes.status).toBe(200);
    const afterPoison = parseToolPayload<VerificationEvidence>(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: session.verificationId },
        2
      )
    );
    expect(afterPoison.status).toBe("waiting_for_runtime");
    expect(afterPoison.deliveryFailure).toBeUndefined();

    // 2. Bound Tab A reports permanent delivery failure over heartbeat -> visible in MCP!
    const reportRes = await fetch(`${baseUrl}/api/tabs/heartbeat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tabId: "tab-A",
        documentId: "doc-A",
        pageGeneration: 1,
        url: TEST_URL,
        deliveryFailures: [failure],
      }),
    });
    expect(reportRes.status).toBe(200);

    const mcpWithFailure = parseToolPayload<VerificationEvidence>(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: session.verificationId },
        3
      )
    );
    expect(mcpWithFailure.status).toBe("inconclusive");
    expect(mcpWithFailure.deliveryFailure).toEqual(failure);
    expect(mcpWithFailure.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(mcpWithFailure.summaryDimensions?.deliveryFailure).toEqual(failure);
    expect(
      mcpWithFailure.summaryDimensions?.blockingReasons.some((r) =>
        r.includes("retries_exhausted")
      )
    ).toBe(true);

    // 3. Strictly newer sequenced observation (1, 2, 0) with live-matching hash recovers cleanly!
    const recoverRes = await fetch(`${baseUrl}/api/verify/observe`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: session.verificationId,
        observation: {
          tabId: "tab-A",
          documentId: "doc-A",
          pageGeneration: 1,
          observedAt: "2026-12-20T09:15:10.000Z",
          updateApplied: true,
          appliedFiles: ["/src/CompA.tsx?t=2"],
          appliedFileHashes: readTestFileHashes(root, ["src/CompA.tsx"]),
          crossedFullReload: false,
          sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
          events: [],
        },
      }),
    });
    expect(recoverRes.status).toBe(200);
    const mcpRecovered = parseToolPayload<VerificationEvidence>(
      await mcp.callTool(
        "pev_get_verification",
        { changeId: session.verificationId },
        4
      )
    );
    expect(mcpRecovered.status).toBe("checks_passed");
    expect(mcpRecovered.summaryDimensions?.overallVerdict).toBe("passed");
    expect(mcpRecovered.deliveryFailure).toBeUndefined();
  });
});
