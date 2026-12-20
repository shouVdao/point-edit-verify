import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeObservation } from "@pev/protocol";
import { PevDaemon } from "../../src/index.js";
import {
  captureTestBrowserBaseline,
  createM1TestHarness,
  readTestFileHashes,
} from "../fixtures/m1-checkout-harness.js";

const TEST_ORIGIN = ["http:", "", "127.0.0.1:5173"].join("/");
const TEST_URL = `${TEST_ORIGIN}/`;

const { activeDaemons, makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

async function seedTwoComponentRepo(root: string): Promise<{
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

describe("v0.3 Stabilization S1–S4 (Daemon VerificationSessionStore)", () => {
  it("S1: enforces monotonic (documentGeneration, updateRound, eventSeq) ordering, idempotency, genuine recovery, and legacy conflict protection", async () => {
    const root = await makeTempDir("pev-s1-order-");
    await seedTwoComponentRepo(root);

    const daemon = new PevDaemon({
      projectRoot: root,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    daemon.heartbeatTab({
      tabId: "tab-s1",
      documentId: "doc-1",
      pageGeneration: 1,
      url: TEST_URL,
    });

    const session = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx"],
    });
    captureTestBrowserBaseline(daemon, session);

    // 1. Same round: newer failure (1, 1, 1) arrives FIRST, then stale clean (1, 1, 0) arrives LATE
    const failObs: RuntimeObservation = {
      tabId: "tab-s1",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:00:01.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=1"],
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 1 },
      events: [
        {
          kind: "uncaught_exception",
          fingerprint: "uncaught:round1-boom",
          message: "Boom in round 1",
          timestamp: "2026-12-19T10:00:01.000Z",
        },
      ],
    };
    const afterFail = daemon.observeVerification(session.verificationId, failObs);
    expect(afterFail.status).toBe("regression_detected");
    expect(afterFail.summaryDimensions?.overallVerdict).toBe("failed");

    // Stale clean observation from same round (1, 1, 0) with a LATER wall-clock timestamp MUST NOT overwrite failure!
    const staleCleanSameRound: RuntimeObservation = {
      tabId: "tab-s1",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:00:59.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=1"],
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      events: [],
    };
    const afterStale = daemon.observeVerification(
      session.verificationId,
      staleCleanSameRound
    );
    expect(afterStale.status).toBe("regression_detected");
    expect(afterStale.summaryDimensions?.overallVerdict).toBe("failed");

    // 2. Duplicate delivery of same sequence (1, 1, 1) with conflicting clean body is strictly idempotent
    const dupSameSeq: RuntimeObservation = {
      ...staleCleanSameRound,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 1 },
    };
    const afterDup = daemon.observeVerification(
      session.verificationId,
      dupSameSeq
    );
    expect(afterDup.status).toBe("regression_detected");
    expect(afterDup.summaryDimensions?.overallVerdict).toBe("failed");

    // 3. New round genuine fix (1, 2, 0) MUST recover to checks_passed / passed
    const round2Fix: RuntimeObservation = {
      tabId: "tab-s1",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:00:02.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=2"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompA.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
      events: [],
    };
    const afterFix = daemon.observeVerification(session.verificationId, round2Fix);
    expect(afterFix.status).toBe("checks_passed");
    expect(afterFix.summaryDimensions?.overallVerdict).toBe("passed");

    // 4. Reverse out-of-order: late error from earlier round (1, 1, 2) MUST NOT overwrite newer round 2 pass
    const lateOldRoundFail: RuntimeObservation = {
      ...failObs,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 2 },
    };
    const afterLateOldRound = daemon.observeVerification(
      session.verificationId,
      lateOldRoundFail
    );
    expect(afterLateOldRound.status).toBe("checks_passed");
    expect(afterLateOldRound.summaryDimensions?.overallVerdict).toBe("passed");

    // 5. Cross-document late arrival: docGen 2 (2, 1, 0) accepted, then docGen 1 (1, 9, 9) arrives late -> rejected
    const docGen2Pass: RuntimeObservation = {
      tabId: "tab-s1",
      documentId: "doc-2",
      pageGeneration: 2,
      observedAt: "2026-12-19T10:00:03.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompA.tsx"]),
      crossedFullReload: true,
      sequence: { documentGeneration: 2, updateRound: 1, eventSeq: 0 },
      events: [],
    };
    expect(
      daemon.observeVerification(session.verificationId, docGen2Pass).status
    ).toBe("checks_passed");

    const lateDocGen1Fail: RuntimeObservation = {
      ...failObs,
      sequence: { documentGeneration: 1, updateRound: 9, eventSeq: 9 },
    };
    expect(
      daemon.observeVerification(session.verificationId, lateDocGen1Fail).status
    ).toBe("checks_passed");

    // 6. Legacy client without sequence cannot overwrite known failure at same pageGeneration
    const legacySession = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompB.tsx"],
    });
    captureTestBrowserBaseline(daemon, legacySession);
    const legacyFail: RuntimeObservation = {
      tabId: "tab-s1",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:00:10.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompB.tsx?t=1"],
      crossedFullReload: false,
      events: [
        {
          kind: "uncaught_exception",
          fingerprint: "uncaught:legacy-boom",
          message: "Legacy boom",
          timestamp: "2026-12-19T10:00:10.000Z",
        },
      ],
    };
    expect(
      daemon.observeVerification(legacySession.verificationId, legacyFail).status
    ).toBe("regression_detected");

    const legacyConflictingPass: RuntimeObservation = {
      tabId: "tab-s1",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:00:11.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompB.tsx?t=2"],
      crossedFullReload: false,
      events: [],
    };
    const afterLegacyConflict = daemon.observeVerification(
      legacySession.verificationId,
      legacyConflictingPass
    );
    expect(afterLegacyConflict.status).toBe("regression_detected");
    expect(afterLegacyConflict.summaryDimensions?.overallVerdict).toBe("failed");
  });

  it("S2: preserves per-file confirmed hashes across batched HMR updates in both A->B and B->A orders, flags unconfirmed edits, and does not misclassify untouched watched files", async () => {
    const root = await makeTempDir("pev-s2-batch-");
    const { fileA, fileB } = await seedTwoComponentRepo(root);

    const daemon = new PevDaemon({
      projectRoot: root,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    daemon.heartbeatTab({
      tabId: "tab-s2",
      documentId: "doc-1",
      pageGeneration: 1,
      url: TEST_URL,
    });

    // --- Order 1: A -> B ---
    const sAB = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx", "src/CompB.tsx"],
    });
    captureTestBrowserBaseline(daemon, sAB);

    // Edit ONLY A (B is declared in watchedFiles but untouched!) -> confirming A MUST pass!
    await writeFile(
      fileA,
      "export function CompA() { return <div>A v1</div>; }\n",
      "utf8"
    );
    const afterA1 = daemon.observeVerification(sAB.verificationId, {
      tabId: "tab-s2",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:01:00.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=1"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompA.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      events: [],
    });
    expect(afterA1.summaryDimensions?.overallVerdict).toBe("passed");

    // Now edit & confirm B -> both A and B confirmed
    await writeFile(
      fileB,
      "export function CompB() { return <div>B v1</div>; }\n",
      "utf8"
    );
    const afterB1 = daemon.observeVerification(sAB.verificationId, {
      tabId: "tab-s2",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:01:01.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompB.tsx?t=1"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompB.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
      events: [],
    });
    expect(afterB1.summaryDimensions?.overallVerdict).toBe("passed");

    // Mutate A on disk without observing A -> MUST invalidate (inconclusive / superseded)!
    await writeFile(
      fileA,
      "export function CompA() { return <div>A v2 unverified</div>; }\n",
      "utf8"
    );
    const afterMutateA = daemon.getVerificationEvidence(sAB.verificationId);
    expect(afterMutateA.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(afterMutateA.summaryDimensions?.evidenceLifecycle).toBe("superseded");
    expect(afterMutateA.summaryDimensions?.driftedFiles).toContain("src/CompA.tsx");

    // Re-verifying ONLY B MUST NOT restore passed or overwrite A's confirmed hash!
    const afterOnlyB = daemon.observeVerification(sAB.verificationId, {
      tabId: "tab-s2",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:01:02.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompB.tsx?t=2"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompB.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 3, eventSeq: 0 },
      events: [],
    });
    expect(afterOnlyB.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(afterOnlyB.summaryDimensions?.evidenceLifecycle).toBe("superseded");
    expect(afterOnlyB.summaryDimensions?.driftedFiles).toContain("src/CompA.tsx");

    // Confirming A now restores passed!
    const afterConfirmA2 = daemon.observeVerification(sAB.verificationId, {
      tabId: "tab-s2",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:01:03.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=2"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompA.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 4, eventSeq: 0 },
      events: [],
    });
    expect(afterConfirmA2.summaryDimensions?.overallVerdict).toBe("passed");

    // --- Order 2: B -> A, plus simultaneous edits where only one file is confirmed ---
    const sBA = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx", "src/CompB.tsx"],
    });
    captureTestBrowserBaseline(daemon, sBA);

    // Edit BOTH A and B before any observation, then confirm ONLY B -> A is modified but unconfirmed -> MUST NOT pass!
    await writeFile(
      fileA,
      "export function CompA() { return <div>A v3</div>; }\n",
      "utf8"
    );
    await writeFile(
      fileB,
      "export function CompB() { return <div>B v2</div>; }\n",
      "utf8"
    );
    const onlyBConfirmed = daemon.observeVerification(sBA.verificationId, {
      tabId: "tab-s2",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:02:00.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompB.tsx?t=3"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompB.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      events: [],
    });
    expect(onlyBConfirmed.summaryDimensions?.overallVerdict).not.toBe("passed");

    // Now confirm A -> both modified files are confirmed -> passes!
    const bothConfirmed = daemon.observeVerification(sBA.verificationId, {
      tabId: "tab-s2",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:02:01.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=3"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompA.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
      events: [],
    });
    expect(bothConfirmed.summaryDimensions?.overallVerdict).toBe("passed");

    // Mutate B without observation -> MUST invalidate!
    await writeFile(
      fileB,
      "export function CompB() { return <div>B v3 unverified</div>; }\n",
      "utf8"
    );
    expect(
      daemon.getVerificationEvidence(sBA.verificationId).summaryDimensions
        ?.overallVerdict
    ).toBe("inconclusive");

    // Re-verifying ONLY A cannot restore passed!
    const reverifyOnlyA = daemon.observeVerification(sBA.verificationId, {
      tabId: "tab-s2",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:02:02.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompA.tsx?t=4"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompA.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 3, eventSeq: 0 },
      events: [],
    });
    expect(reverifyOnlyA.summaryDimensions?.overallVerdict).toBe("inconclusive");

    // Confirming B restores passed!
    const confirmB3 = daemon.observeVerification(sBA.verificationId, {
      tabId: "tab-s2",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:02:03.000Z",
      updateApplied: true,
      appliedFiles: ["/src/CompB.tsx?t=4"],
      appliedFileHashes: readTestFileHashes(root, ["src/CompB.tsx"]),
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 4, eventSeq: 0 },
      events: [],
    });
    expect(confirmB3.summaryDimensions?.overallVerdict).toBe("passed");
  });

  it("S4: daemon ignores unrelated explicit compile_error for session B even when reported via absolute path", async () => {
    const root = await makeTempDir("pev-s4-daemon-");
    const { fileA } = await seedTwoComponentRepo(root);

    const daemon = new PevDaemon({
      projectRoot: root,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    daemon.heartbeatTab({
      tabId: "tab-s4",
      documentId: "doc-1",
      pageGeneration: 1,
      url: TEST_URL,
    });

    const sessionA = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompA.tsx"],
    });
    const sessionB = await daemon.beginExternalVerification({
      watchedFiles: ["src/CompB.tsx"],
    });
    captureTestBrowserBaseline(daemon, sessionA);
    captureTestBrowserBaseline(daemon, sessionB);

    const compileObs: RuntimeObservation = {
      tabId: "tab-s4",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:03:00.000Z",
      updateApplied: false,
      appliedFiles: [fileA],
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      events: [
        {
          kind: "compile_error",
          fingerprint: "compile:comp-a-err",
          message: "Syntax error in CompA.tsx",
          sourceFile: fileA,
          timestamp: "2026-12-19T10:03:00.000Z",
        },
      ],
    };

    const evA = daemon.observeVerification(sessionA.verificationId, compileObs);
    const evB = daemon.observeVerification(sessionB.verificationId, compileObs);

    expect(evA.status).toBe("regression_detected");
    expect(evA.summaryDimensions?.overallVerdict).toBe("failed");

    expect(evB.status).toBe("waiting_for_runtime");
    expect(evB.newErrors).toEqual([]);
    expect(evB.summaryDimensions?.overallVerdict).not.toBe("failed");
  });
});
