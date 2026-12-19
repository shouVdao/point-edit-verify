import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NodeFileSystemPort } from "@pev/core";
import { PevDaemon, WorkspaceBaselineStore } from "../../src/index.js";
import type { WorkspaceBaselineSnapshotRef } from "../../src/workspace-baseline-store.js";
import { createM1TestHarness } from "../fixtures/m1-checkout-harness.js";

const { activeDaemons, makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("v0.3 Stabilization (S6 & S7): Metadata budget hard fence & daemon stop lifecycle drain", () => {
  it("S6: enforces minimum per-path metadata budget (<, ===, concurrent reservations, and cleanup to zero) without exceeding maxMetadataBytes", async () => {
    const root = await makeTempDir("pev-s6-meta-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(path.join(root, "src", "b.ts"), "export const b = 2;\n", "utf8");
    await writeFile(path.join(root, "src", "c.ts"), "export const c = 3;\n", "utf8");

    const fs = new NodeFileSystemPort(root);
    const files = ["src/a.ts", "src/b.ts", "src/c.ts"];

    // 1. Budget strictly LESS than minimum per-path metadata cost (3 * 56 = 168 > 112):
    //    Must refuse snapshot creation clearly and leave zero accounted metadata.
    const tooSmallStore = new WorkspaceBaselineStore({
      projectRoot: root,
      fs,
      maxTotalBytes: 1_000_000,
      maxMetadataBytes: 112,
    });
    await expect(
      tooSmallStore.captureSnapshot({
        priorityFiles: files,
        priorityOnly: true,
      })
    ).rejects.toThrow(/metadata budget/i);

    const tooSmallStats = tooSmallStore.getStats();
    expect(tooSmallStats.metadataEstimatedBytes).toBeLessThanOrEqual(112);
    expect(tooSmallStats.metadataEstimatedBytes).toBe(0);
    expect(tooSmallStats.activeSnapshotCount).toBe(0);
    expect(tooSmallStats.accountedBytes).toBe(0);

    // 1b. Non-priorityOnly walk with a symlink under budget < minimum cost also leaks zero metadata
    const outsideDir = await makeTempDir("pev-s6-outside-");
    await symlink(
      outsideDir,
      path.join(root, "src", "ext-link"),
      process.platform === "win32" ? "junction" : "dir"
    );
    await expect(tooSmallStore.captureSnapshot()).rejects.toThrow(
      /metadata budget/i
    );
    expect(tooSmallStore.getStats().metadataEstimatedBytes).toBe(0);

    // 2. Budget EQUAL to minimum per-path metadata cost (3 * 56 = 168 === 168):
    //    Succeeds with explicit incomplete coverage listing all 3 uncovered paths and NEVER exceeds 168 B.
    const exactStore = new WorkspaceBaselineStore({
      projectRoot: root,
      fs,
      maxTotalBytes: 1_000_000,
      maxMetadataBytes: 168,
    });
    const exactSnap = await exactStore.captureSnapshot({
      priorityFiles: files,
      priorityOnly: true,
    });
    expect(exactSnap.coverage.complete).toBe(false);
    expect(exactSnap.coverage.capturedFileCount).toBe(0);
    expect(exactSnap.coverage.totalUncoveredCount).toBe(3);
    expect(exactSnap.getUncoveredPaths()).toEqual(files);
    expect(exactStore.getStats().metadataEstimatedBytes).toBe(168);
    expect(exactStore.getStats().metadataEstimatedBytes).toBeLessThanOrEqual(168);

    exactSnap.release();
    expect(exactStore.getStats().metadataEstimatedBytes).toBe(0);
    expect(exactStore.getStats().accountedBytes).toBe(0);

    // 3. Concurrent reservations: maxMetadataBytes = 224 fits 1x 3-file snapshot (168 B)
    //    but NOT 2 concurrent 3-file snapshots (336 B). At least one rejects cleanly;
    //    accounted metadata never exceeds 224 B and zeroes after cleanup.
    const concurrentStore = new WorkspaceBaselineStore({
      projectRoot: root,
      fs,
      maxTotalBytes: 1_000_000,
      maxMetadataBytes: 224,
    });
    const settled = await Promise.allSettled([
      concurrentStore.captureSnapshot({ priorityFiles: files, priorityOnly: true }),
      concurrentStore.captureSnapshot({ priorityFiles: files, priorityOnly: true }),
    ]);
    const fulfilled = settled.filter(
      (r): r is PromiseFulfilledResult<WorkspaceBaselineSnapshotRef> =>
        r.status === "fulfilled"
    );
    const rejected = settled.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected"
    );
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect(String(rejected[0]!.reason)).toMatch(/metadata budget/i);
    expect(concurrentStore.getStats().metadataEstimatedBytes).toBeLessThanOrEqual(
      224
    );

    for (const f of fulfilled) {
      f.value.release();
    }
    concurrentStore.pruneWarmBlobs();
    expect(concurrentStore.getStats().metadataEstimatedBytes).toBe(0);
    expect(concurrentStore.getStats().retainedBytes).toBe(0);
    expect(concurrentStore.getStats().accountedBytes).toBe(0);
  });

  it("S7: stop() stops accepting new work, cancels/drains in-flight beginExternalVerification, handles repeated stop(), and prevents late callbacks or stale generations from reappearing after restart", async () => {
    const root = await makeTempDir("pev-s7-stop-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(path.join(root, "src", "b.ts"), "export const b = 2;\n", "utf8");

    // 1. Real unmocked race: beginExternalVerification immediately followed by stop()
    const daemon1 = new PevDaemon({
      projectRoot: root,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon1);
    await daemon1.start();

    const [beginRes, stopRes] = await Promise.allSettled([
      daemon1.beginExternalVerification({ watchedFiles: ["src/a.ts"] }),
      daemon1.stop(),
    ]);
    expect(stopRes.status).toBe("fulfilled");
    // Regardless of whether capture finished before stop or was aborted during stop,
    // stop() MUST leave zero sessions, zero active snapshots, and zero referenced blobs.
    expect(daemon1.getSessionStoreStats().externalSessionCount).toBe(0);
    expect(daemon1.getSessionStoreStats().totalActiveSessions).toBe(0);
    expect(daemon1.getBaselineStoreStats().activeSnapshotCount).toBe(0);
    expect(daemon1.getBaselineStoreStats().referencedBlobCount).toBe(0);
    expect(daemon1.getBaselineStoreStats().retainedBytes).toBe(0);
    // Rejects new work after stop
    await expect(
      daemon1.beginExternalVerification({ watchedFiles: ["src/a.ts"] })
    ).rejects.toThrow(/stopp/i);
    // Repeated stop() is idempotent
    await expect(daemon1.stop()).resolves.toBeUndefined();
    void beginRes;

    // 2. Deterministic controllable Promise: capture stays pending across stop() and
    //    resolves LATE after stop() finishes and even after daemon restarts!
    const daemon2 = new PevDaemon({
      projectRoot: root,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon2);
    await daemon2.start();

    const baselineStore = (
      daemon2 as unknown as { baselineStore: WorkspaceBaselineStore }
    ).baselineStore;
    const origCapture = baselineStore.captureSnapshot.bind(baselineStore);
    const captureStarted = createDeferred<void>();
    const lateGate = createDeferred<void>();
    let interceptOnce = true;

    baselineStore.captureSnapshot = async (opts) => {
      if (interceptOnce) {
        interceptOnce = false;
        captureStarted.resolve();
        // Deliberately ignore opts.signal here to simulate a slow/late underlying callback
        // that resolves AFTER stop() has finished!
        await lateGate.promise;
        return origCapture(opts);
      }
      return origCapture(opts);
    };

    const inFlightBegin = daemon2.beginExternalVerification({
      watchedFiles: ["src/a.ts"],
    });
    const inFlightBeginOutcome = inFlightBegin.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error })
    );
    await captureStarted.promise;

    // Concurrent repeated stop() calls while beginExternalVerification is in flight
    const stop1 = daemon2.stop();
    const stop2 = daemon2.stop();
    await Promise.all([stop1, stop2]);

    // In-flight begin must have settled as rejected (never hung stop() and never registered a session)
    const beginOutcome = await inFlightBeginOutcome;
    expect(beginOutcome.ok).toBe(false);
    if (!beginOutcome.ok) {
      expect(String(beginOutcome.error)).toMatch(/stopp/i);
    }
    expect(daemon2.getSessionStoreStats().externalSessionCount).toBe(0);
    expect(daemon2.getSessionStoreStats().totalActiveSessions).toBe(0);
    expect(daemon2.getBaselineStoreStats().activeSnapshotCount).toBe(0);
    expect(daemon2.getBaselineStoreStats().referencedBlobCount).toBe(0);
    expect(daemon2.getBaselineStoreStats().retainedBytes).toBe(0);

    // Release the late callback AFTER stop() completed
    lateGate.resolve();
    await new Promise((r) => setTimeout(r, 30));

    // All counts MUST still be zero after late callback fires!
    expect(daemon2.getSessionStoreStats().externalSessionCount).toBe(0);
    expect(daemon2.getSessionStoreStats().totalActiveSessions).toBe(0);
    expect(daemon2.getBaselineStoreStats().activeSnapshotCount).toBe(0);
    expect(daemon2.getBaselineStoreStats().referencedBlobCount).toBe(0);
    expect(daemon2.getBaselineStoreStats().retainedBytes).toBe(0);

    // 3. Restart the same daemon instance: zero old-generation sessions, clean new-generation work
    await daemon2.start();
    expect(daemon2.getSessionStoreStats().externalSessionCount).toBe(0);
    const freshSession = await daemon2.beginExternalVerification({
      watchedFiles: ["src/b.ts"],
    });
    expect(freshSession.watchedFiles).toEqual(["src/b.ts"]);
    expect(daemon2.getSessionStoreStats().externalSessionCount).toBe(1);

    await daemon2.stop();
    expect(daemon2.getSessionStoreStats().externalSessionCount).toBe(0);
    expect(daemon2.getBaselineStoreStats().activeSnapshotCount).toBe(0);
    expect(daemon2.getBaselineStoreStats().referencedBlobCount).toBe(0);
  });
});
