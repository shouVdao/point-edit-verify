import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ChangeVerifier,
  NodeFileSystemPort,
  createVerificationPlan,
  sha256,
} from "@pev/core";
import {
  PevDaemon,
  VerificationSessionStore,
  WorkspaceBaselineStore,
} from "../../src/index.js";
import {
  captureTestBrowserBaseline,
  createM1TestHarness,
  readTestFileHashes,
  seedCheckoutRepo,
} from "../fixtures/m1-checkout-harness.js";

const { activeDaemons, makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

describe("v0.3 M1.2-3: Centralized VerificationSessionStore lifecycle, zero-leak disposal & drift superseding", () => {
  it("pruneExpired atomically cancels armed timers, releases baselineRef, and purges ChangeVerifier maps while preserving expired tombstone verdict", async () => {
    const root = await makeTempDir("pev-m12-3-prune-");
    await seedCheckoutRepo(root);

    let clockMs = Date.parse("2026-12-18T12:00:00.000Z");
    const fs = new NodeFileSystemPort(root);
    const verifier = new ChangeVerifier();
    const baselineStore = new WorkspaceBaselineStore({
      projectRoot: root,
      fs,
      now: () => new Date(clockMs).toISOString(),
    });
    const store = new VerificationSessionStore({
      projectRoot: root,
      fs,
      verifier,
      now: () => new Date(clockMs).toISOString(),
      nowMs: () => clockMs,
    });

    const baselineRef = await baselineStore.captureSnapshot({
      priorityFiles: ["server/checkout-service.ts"],
    });
    const plan = createVerificationPlan({
      changeId: "ext_ttl_1",
      watchedFiles: ["server/checkout-service.ts"],
      origin: "external_agent",
      hasConnectedBrowser: false,
      baselineVersion: "ext:ext_ttl_1:abc123",
      createdAt: new Date(clockMs).toISOString(),
    });

    store.create({
      changeId: "ext_ttl_1",
      origin: "external_agent",
      plan,
      baselineRef,
      runtimeBaseline: {
        changeId: "ext_ttl_1",
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        capturedAt: new Date(clockMs).toISOString(),
        expectedFiles: ["server/checkout-service.ts"],
        viewport: { width: 1280, height: 720 },
        existingFingerprints: [],
      },
      expiresAtMs: clockMs + 5_000,
    });

    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
    }, 30);
    store.setHmrTimer("ext_ttl_1", timer);

    expect(verifier.hasChange("ext_ttl_1")).toBe(true);
    expect(baselineRef.isReleased).toBe(false);
    expect(store.getStats().activeTimerCount).toBe(1);
    expect(store.getStats().externalSessionCount).toBe(1);

    // Advance virtual clock past TTL and prune BEFORE real 30ms timer can fire
    clockMs += 10_000;
    const pruned = store.pruneExpired();
    expect(pruned).toEqual(["ext_ttl_1"]);

    // Wait longer than timer duration to prove timer was truly canceled
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(timerFired).toBe(false);

    // ZERO leaks across store, timer, baselineRef, and ChangeVerifier!
    expect(store.get("ext_ttl_1")).toBeUndefined();
    expect(store.getStats().activeTimerCount).toBe(0);
    expect(store.getStats().externalSessionCount).toBe(0);
    expect(store.getStats().tombstoneCount).toBe(1);
    expect(baselineRef.isReleased).toBe(true);
    expect(verifier.hasChange("ext_ttl_1")).toBe(false);

    const tombstone = store.getTombstone("ext_ttl_1");
    expect(tombstone?.reason).toBe("ttl_expired");
    expect(tombstone?.baselineVersion).toBe("ext:ext_ttl_1:abc123");

    // Querying expired pruned session MUST STILL return inconclusive with expired lifecycle
    const verdict = store.evaluateVerification({
      changeId: "ext_ttl_1",
      connectedTabIds: [],
    });
    expect(verdict.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(verdict.summaryDimensions?.evidenceLifecycle).toBe("expired");
    expect(
      verdict.summaryDimensions?.blockingReasons.some((r) =>
        r.includes("expired:ext:ext_ttl_1:abc123")
      )
    ).toBe(true);
  });

  it("capacity eviction and daemon.stop() dispose all sessions, baseline refs, timers, and verifier entries cleanly", async () => {
    const root = await makeTempDir("pev-m12-3-cap-");
    await seedCheckoutRepo(root);

    const daemon = new PevDaemon({
      projectRoot: root,
      maxExternalVerifySessions: 2,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    const s1 = await daemon.beginExternalVerification({
      watchedFiles: ["server/checkout-service.ts"],
    });
    const s2 = await daemon.beginExternalVerification({
      watchedFiles: ["server/checkout-service.ts"],
    });
    expect(daemon.getSessionStoreStats().externalSessionCount).toBe(2);

    // Creating s3 evicts oldest external session s1 with a tombstone
    const s3 = await daemon.beginExternalVerification({
      watchedFiles: ["server/checkout-service.ts"],
    });
    expect(daemon.getSessionStoreStats().externalSessionCount).toBe(2);
    expect(daemon.getSessionStoreStats().tombstoneCount).toBe(1);

    // Evicted s1 must evaluate as expired/inconclusive (never passed!)
    const s1Ver = daemon.getVerificationEvidence(s1.verificationId);
    expect(s1Ver.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(s1Ver.summaryDimensions?.evidenceLifecycle).toBe("expired");

    // s2 and s3 remain active
    expect(
      daemon.getVerificationEvidence(s2.verificationId).summaryDimensions
        ?.overallVerdict
    ).toBe("incomplete");
    expect(
      daemon.getVerificationEvidence(s3.verificationId).summaryDimensions
        ?.overallVerdict
    ).toBe("incomplete");

    // daemon.stop() calls disposeAll() + baselineStore.clear() -> 0 retained sessions/timers/bytes
    await daemon.stop();
    expect(daemon.getSessionStoreStats()).toEqual({
      totalActiveSessions: 0,
      externalSessionCount: 0,
      fastPathSessionCount: 0,
      activeTimerCount: 0,
      tombstoneCount: 0,
    });
    expect(daemon.getBaselineStoreStats().retainedBytes).toBe(0);
    expect(daemon.getBaselineStoreStats().activeSnapshotCount).toBe(0);
  });

  it("explicit invalidateOnDrift supersedes prior passing evidence and blocks browser-only or write_audit-only green bypass until fresh tests arrive", async () => {
    const root = await makeTempDir("pev-m12-3-drift-");
    await seedCheckoutRepo(root);

    let clockMs = Date.parse("2026-12-18T12:00:00.000Z");
    const daemon = new PevDaemon({
      projectRoot: root,
      nowMs: () => clockMs,
      now: () => new Date(clockMs).toISOString(),
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    daemon.heartbeatTab({
      tabId: "tab-fe",
      documentId: "doc-fe",
      pageGeneration: 1,
      url: "http://127.0.0.1:5173/checkout",
    });

    const session = await daemon.beginExternalVerification({
      watchedFiles: ["src/features/checkout/PayButton.tsx"],
    });

    // Pass both browser HMR and required invariant test
    captureTestBrowserBaseline(daemon, session);
    daemon.observeVerification(session.verificationId, {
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

    const payBtnPath = path.join(
      root,
      "src",
      "features",
      "checkout",
      "PayButton.tsx"
    );
    const v1Hash = sha256(await readFile(payBtnPath, "utf8"));
    const firstIngest = await daemon.ingestCheckReport({
      changeId: session.verificationId,
      source: "structured_report",
      worktreeRoot: root,
      fileHashes: { "src/features/checkout/PayButton.tsx": v1Hash },
      reportedAt: new Date(clockMs + 2_000).toISOString(),
      tests: [
        {
          testId:
            "test/payment-idempotency.test.ts::payment.idempotency.deduct-once",
          name: "payment.idempotency.deduct-once",
          status: "passed",
          file: "test/payment-idempotency.test.ts",
          invariantIds: ["inventory-deduct-once"],
        },
      ],
    });
    expect(firstIngest.verification.summaryDimensions?.overallVerdict).toBe(
      "passed"
    );

    // Explicitly invalidate on drift (simulating a second edit event)
    const driftRec = daemon.invalidateVerificationOnDrift(
      session.verificationId,
      {
        driftedFiles: ["src/features/checkout/PayButton.tsx"],
        reason: "Second edit touched PayButton.tsx",
      }
    );
    expect(driftRec?.driftedFiles).toEqual([
      "src/features/checkout/PayButton.tsx",
    ]);

    const afterDrift = daemon.getVerificationEvidence(session.verificationId);
    expect(afterDrift.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(afterDrift.summaryDimensions?.evidenceLifecycle).toBe("superseded");
    expect(afterDrift.summaryDimensions?.driftedFiles).toEqual([
      "src/features/checkout/PayButton.tsx",
    ]);
    expect(afterDrift.summaryDimensions?.supersededEvidenceCount).toBe(1);

    // NEGATIVE PROOF 1: Re-observing ONLY browser HMR MUST NOT bypass superseded invariant test!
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
    ).toBe("inconclusive");

    // NEGATIVE PROOF 2: Running write_audit MUST NOT restore passed!
    await daemon.auditChanges({
      allowedFiles: ["src/features/checkout/PayButton.tsx"],
      changeId: session.verificationId,
    });
    expect(
      daemon.getVerificationEvidence(session.verificationId).summaryDimensions
        ?.overallVerdict
    ).toBe("inconclusive");

    // Edit file to v2, re-observe browser + ingest fresh passing test -> restores passed while keeping superseded count!
    await writeFile(
      payBtnPath,
      'export function PayButton() { return <button className="px-6">Pay v2</button>; }\n',
      "utf8"
    );
    const v2Hash = sha256(await readFile(payBtnPath, "utf8"));
    daemon.observeVerification(session.verificationId, {
      tabId: "tab-fe",
      documentId: "doc-fe",
      pageGeneration: 1,
      observedAt: new Date(clockMs + 4_000).toISOString(),
      updateApplied: true,
      appliedFiles: ["/src/features/checkout/PayButton.tsx?t=3"],
      appliedFileHashes: { "src/features/checkout/PayButton.tsx": v2Hash },
      crossedFullReload: false,
      events: [],
    });
    const freshIngest = await daemon.ingestCheckReport({
      changeId: session.verificationId,
      source: "structured_report",
      worktreeRoot: root,
      fileHashes: { "src/features/checkout/PayButton.tsx": v2Hash },
      reportedAt: new Date(clockMs + 5_000).toISOString(),
      tests: [
        {
          testId:
            "test/payment-idempotency.test.ts::payment.idempotency.deduct-once",
          name: "payment.idempotency.deduct-once",
          status: "passed",
          file: "test/payment-idempotency.test.ts",
          invariantIds: ["inventory-deduct-once"],
        },
      ],
    });
    expect(freshIngest.verification.summaryDimensions?.overallVerdict).toBe(
      "passed"
    );
    expect(
      freshIngest.verification.summaryDimensions?.supersededEvidenceCount
    ).toBe(1);
  });

  it("polling getVerificationEvidence while drifted on disk is idempotent on driftHistory and cleanly restores on fresh verification", async () => {
    const root = await makeTempDir("pev-m12-3-poll-");
    await seedCheckoutRepo(root);

    const fs = new NodeFileSystemPort(root);
    const verifier = new ChangeVerifier();
    const store = new VerificationSessionStore({
      projectRoot: root,
      fs,
      verifier,
    });

    const svcPath = path.join(root, "server", "checkout-service.ts");
    const v1Hash = sha256(await readFile(svcPath, "utf8"));
    const plan = createVerificationPlan({
      changeId: "ext_poll",
      watchedFiles: ["server/checkout-service.ts"],
      origin: "external_agent",
      hasConnectedBrowser: false,
      baselineVersion: "ext:ext_poll:v1",
    });

    store.create({
      changeId: "ext_poll",
      origin: "external_agent",
      plan,
      expiresAtMs: Date.now() + 60_000,
    });
    store.recordExternalEvidence({
      changeId: "ext_poll",
      ingestedAt: new Date().toISOString(),
      attributionStatus: "verified_match",
      attributionReason: "matched",
      provenance: {
        source: "structured_report",
        worktreeRoot: root,
        fileHashes: { "server/checkout-service.ts": v1Hash },
        reportedAt: new Date().toISOString(),
      },
      matchedFiles: ["server/checkout-service.ts"],
      mismatchedFiles: [],
      tests: [
        {
          testId: "test/a.test.ts::ok",
          name: "ok",
          status: "passed",
        },
      ],
    });

    // Mutate file on disk and poll 5 times
    await writeFile(svcPath, 'export function payOrder() { return { v: 99 }; }\n', "utf8");
    for (let i = 0; i < 5; i += 1) {
      const ev = store.evaluateVerification({
        changeId: "ext_poll",
        connectedTabIds: [],
      });
      expect(ev.summaryDimensions?.overallVerdict).toBe("inconclusive");
      expect(ev.summaryDimensions?.evidenceLifecycle).toBe("superseded");
    }

    // Drift history recorded ONCE (no spam from repeated read-only polls)
    expect(store.get("ext_poll")?.driftHistory).toHaveLength(1);
    expect(verifier.getExternalEvidence("ext_poll")[0]?.lifecycleStatus).toBe(
      "superseded"
    );
  });
});
