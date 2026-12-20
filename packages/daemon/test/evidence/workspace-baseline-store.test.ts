import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NodeFileSystemPort, sha256 } from "@pev/core";
import {
  PevDaemon,
  WorkspaceBaselineStore,
} from "../../src/index.js";
import {
  createM1TestHarness,
  seedCheckoutRepo,
} from "../fixtures/m1-checkout-harness.js";

const { activeDaemons, makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

describe("v0.3 M1.2-4: Shared/Incremental Async WorkspaceBaselineStore, Global Memory Budget, LRU & Uncovered Transparency", () => {
  it("reuses unchanged files via content-addressed sharing (1x memory across snapshots) while isolating per-session diffs", async () => {
    const root = await makeTempDir("pev-m12-4-share-");
    await mkdir(path.join(root, "src"), { recursive: true });
    for (let i = 0; i < 15; i += 1) {
      await writeFile(
        path.join(root, "src", `mod-${String(i).padStart(2, "0")}.ts`),
        `export const mod${i} = ${i};\n`,
        "utf8"
      );
    }

    const fs = new NodeFileSystemPort(root);
    const store = new WorkspaceBaselineStore({
      projectRoot: root,
      fs,
    });

    // 1. First snapshot reads all 15 files from disk
    const s1 = await store.captureSnapshot({
      priorityFiles: ["src/mod-00.ts"],
    });
    expect(s1.size).toBe(15);
    expect(s1.coverage.complete).toBe(true);
    expect(s1.coverage.readFromDiskCount).toBe(15);
    expect(s1.coverage.reusedFromCacheCount).toBe(0);
    const bytesAfterS1 = store.getStats().retainedBytes;
    expect(bytesAfterS1).toBeGreaterThan(0);

    // 2. Second snapshot with ZERO disk edits -> 15 cache hits, 0 disk reads, 1x retained memory!
    const s2 = await store.captureSnapshot({
      priorityFiles: ["src/mod-00.ts"],
    });
    expect(s2.size).toBe(15);
    expect(s2.coverage.reusedFromCacheCount).toBe(15);
    expect(s2.coverage.readFromDiskCount).toBe(0);
    expect(store.getStats().retainedBytes).toBe(bytesAfterS1);
    expect(store.getStats().blobCount).toBe(15);

    // 3. Edit 1 file -> Snapshot 3 reuses 14 cached files and reads only 1 changed file
    await writeFile(
      path.join(root, "src", "mod-00.ts"),
      "export const mod0 = 99999;\n",
      "utf8"
    );
    const s3 = await store.captureSnapshot({
      priorityFiles: ["src/mod-00.ts"],
    });
    expect(s3.coverage.reusedFromCacheCount).toBe(14);
    expect(s3.coverage.readFromDiskCount).toBe(1);
    expect(s1.getFile("src/mod-00.ts")).toBe("export const mod0 = 0;\n");
    expect(s2.getFile("src/mod-00.ts")).toBe("export const mod0 = 0;\n");
    expect(s3.getFile("src/mod-00.ts")).toBe("export const mod0 = 99999;\n");
    expect(s3.getFileHash("src/mod-00.ts")).toBe(
      sha256("export const mod0 = 99999;\n")
    );

    // 4. Release s1 & s2 -> shared blobs stay live for s3; old mod-00 blob drops to warm pool
    s1.release();
    s2.release();
    expect(s1.isReleased).toBe(true);
    expect(store.getStats().activeSnapshotCount).toBe(1);
    expect(store.getStats().warmUnreferencedBlobCount).toBe(1);
    expect(store.pruneWarmBlobs()).toBe(1);
    expect(store.getStats().warmUnreferencedBlobCount).toBe(0);
    expect(s3.getFile("src/mod-00.ts")).toBe("export const mod0 = 99999;\n");

    s3.release();
    store.clear();
    expect(store.getStats().retainedBytes).toBe(0);
    expect(store.getStats().blobCount).toBe(0);
  });

  it("enforces strict global memory budget with LRU eviction, priority-first allocation, and non-thrashing oversized files", async () => {
    const root = await makeTempDir("pev-m12-4-budget-");
    await mkdir(path.join(root, "src"), { recursive: true });

    const payloadA = "A".repeat(400);
    const payloadB = "B".repeat(400);
    await writeFile(path.join(root, "src", "a.ts"), payloadA, "utf8");
    await writeFile(path.join(root, "src", "b.ts"), payloadB, "utf8");

    const fs = new NodeFileSystemPort(root);
    // Global content budget = 1,000 bytes (fits ~2 distinct 400B blobs = 800B, NOT 3 distinct
    // 400B blobs = 1,200B). Metadata is bounded by its own separate 64 MiB default budget.
    const store = new WorkspaceBaselineStore({
      projectRoot: root,
      fs,
      maxTotalBytes: 1_000,
    });

    const s1 = await store.captureSnapshot({ priorityFiles: ["src/a.ts"] });
    expect(s1.size).toBe(2);
    expect(store.getStats().retainedBytes).toBe(800);

    // Modify a.ts to unique 400B payloadC -> inserting s2 needs 400B more (800 + 400 > 1000),
    // so LRU must evict idle s1 (reclaiming payloadA = 400B) while keeping shared payloadB!
    await writeFile(path.join(root, "src", "a.ts"), "C".repeat(400), "utf8");
    const s2 = await store.captureSnapshot({ priorityFiles: ["src/a.ts"] });
    expect(s2.size).toBe(2);
    expect(s2.getFile("src/a.ts")).toBe("C".repeat(400));
    expect(s2.getFile("src/b.ts")).toBe(payloadB);
    expect(store.getStats().retainedBytes).toBeLessThanOrEqual(1_000);
    expect(store.getStats().metadataEstimatedBytes).toBeLessThanOrEqual(
      store.getStats().maxMetadataBytes
    );
    expect(store.getStats().totalEvictedSnapshots).toBeGreaterThanOrEqual(1);

    // Evicted s1 MUST honestly declare eviction (NEVER silently act as empty/unmodified!)
    expect(s1.isEvicted).toBe(true);
    expect(s1.getFile("src/a.ts")).toBeUndefined();
    expect(s1.getUncoveredReason("src/a.ts")).toBe("evicted");
    expect(s1.coverage.complete).toBe(false);

    // File larger than the ENTIRE global budget (1,500B > 1,000B) MUST be marked budget_exceeded
    // WITHOUT thrashing/evicting active s2!
    await writeFile(path.join(root, "src", "huge-for-budget.ts"), "X".repeat(1_500), "utf8");
    const s3 = await store.captureSnapshot({
      priorityFiles: ["src/a.ts"],
    });
    expect(s2.isEvicted).toBe(false);
    expect(s3.getFile("src/a.ts")).toBe("C".repeat(400));
    expect(s3.getUncoveredReason("src/huge-for-budget.ts")).toBe(
      "budget_exceeded"
    );
    expect(s3.coverage.complete).toBe(false);
    expect(
      s3.coverage.uncoveredFiles.some(
        (u) =>
          u.path === "src/huge-for-budget.ts" &&
          u.reason === "budget_exceeded" &&
          u.sizeBytes === 1_500
      )
    ).toBe(true);
    expect(store.getStats().retainedBytes).toBeLessThanOrEqual(1_000);

    // Priority preservation: when workspace exceeds budget, priorityFiles are captured FIRST
    await writeFile(path.join(root, "src", "z-priority.ts"), "P".repeat(500), "utf8");
    await writeFile(path.join(root, "src", "a-other.ts"), "O".repeat(600), "utf8");
    const s4 = await store.captureSnapshot({
      priorityFiles: ["src/z-priority.ts"],
    });
    expect(s4.getFile("src/z-priority.ts")).toBe("P".repeat(500));
    expect(store.getStats().retainedBytes).toBeLessThanOrEqual(1_000);

    // LRU touch ordering: touching an older snapshot protects it so the untouched newer snapshot evicts first.
    // LRU touch ordering: touching an older snapshot protects it so the untouched newer snapshot evicts first
    const lruRoot = await makeTempDir("pev-m12-4-lru-touch-");
    await mkdir(path.join(lruRoot, "src"), { recursive: true });
    const lruStore = new WorkspaceBaselineStore({
      projectRoot: lruRoot,
      fs: new NodeFileSystemPort(lruRoot),
      maxTotalBytes: 850,
    });
    await writeFile(path.join(lruRoot, "src", "f.ts"), "1".repeat(400), "utf8");
    const snapOld = await lruStore.captureSnapshot();
    await writeFile(path.join(lruRoot, "src", "f.ts"), "2".repeat(400), "utf8");
    const snapMid = await lruStore.captureSnapshot();
    // Touch snapOld so snapMid becomes the least-recently-used snapshot
    expect(snapOld.getFile("src/f.ts")).toBe("1".repeat(400));
    await writeFile(path.join(lruRoot, "src", "f.ts"), "3".repeat(400), "utf8");
    const snapNew = await lruStore.captureSnapshot();
    expect(snapMid.isEvicted).toBe(true);
    expect(snapOld.isEvicted).toBe(false);
    expect(snapNew.isEvicted).toBe(false);
    expect(lruStore.getStats().retainedBytes).toBeLessThanOrEqual(850);
  });

  it("blocks symlink/junction escapes, protected internal paths, binary files, and oversized files while reporting every uncovered entry honestly", async () => {
    const root = await makeTempDir("pev-m12-4-sec-");
    const outsideDir = await makeTempDir("pev-m12-4-outside-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(path.join(root, ".pev"), { recursive: true });
    await mkdir(path.join(root, ".git"), { recursive: true });

    await writeFile(path.join(root, "src", "safe.ts"), "export const ok = 1;\n", "utf8");
    await writeFile(
      path.join(root, "src", "binary.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02])
    );
    await writeFile(
      path.join(root, "src", "oversized.ts"),
      "L".repeat(1_024),
      "utf8"
    );
    await writeFile(
      path.join(root, ".pev", "daemon.json"),
      '{"mcpToken":"secret-token"}\n',
      "utf8"
    );
    await writeFile(
      path.join(root, ".git", "HEAD"),
      "ref: refs/heads/main\n",
      "utf8"
    );
    await writeFile(
      path.join(outsideDir, "secret.txt"),
      "TOP_SECRET_OUTSIDE_CONTENT",
      "utf8"
    );

    // Directory symlink / Windows NTFS Junction pointing outside projectRoot
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(outsideDir, path.join(root, "src", "linked-outside"), linkType);

    const fs = new NodeFileSystemPort(root);
    const store = new WorkspaceBaselineStore({
      projectRoot: root,
      fs,
      maxFileBytes: 512,
    });

    const snap = await store.captureSnapshot({
      priorityFiles: [
        "src/safe.ts",
        "src/linked-outside/secret.txt",
        ".pev/daemon.json",
      ],
    });

    expect(snap.getFile("src/safe.ts")).toBe("export const ok = 1;\n");

    // ZERO secret bytes or protected internal files ever captured!
    expect(snap.hasFile("src/linked-outside/secret.txt")).toBe(false);
    expect(snap.hasFile(".pev/daemon.json")).toBe(false);
    expect(snap.hasFile(".git/HEAD")).toBe(false);
    expect(snap.hasFile("src/binary.bin")).toBe(false);
    expect(snap.hasFile("src/oversized.ts")).toBe(false);

    // Every skipped reason is explicitly surfaced in coverage
    expect(snap.coverage.complete).toBe(false);
    expect(snap.getUncoveredReason("src/linked-outside/secret.txt")).toBe(
      "symlink_skipped"
    );
    expect(snap.getUncoveredReason("src/linked-outside")).toBe("symlink_skipped");
    expect(snap.getUncoveredReason(".pev/daemon.json")).toBe("protected_path");
    expect(snap.getUncoveredReason("src/binary.bin")).toBe("binary_file");
    expect(snap.getUncoveredReason("src/oversized.ts")).toBe("file_too_large");
    expect(snap.coverage.ignoredDirectories).toContain(".pev");
    expect(snap.coverage.ignoredDirectories).toContain(".git");

    // Post-warmup fail-closed check: warm cache on a legitimate subdirectory, then swap it
    // to a symlink/junction pointing outside projectRoot -> MUST NOT reuse cached bytes!
    const swapRoot = await makeTempDir("pev-m12-4-swap-");
    const swapOutside = await makeTempDir("pev-m12-4-swap-out-");
    await mkdir(path.join(swapRoot, "pkg"), { recursive: true });
    await writeFile(path.join(swapRoot, "pkg", "ok.ts"), "export const v = 1;\n", "utf8");
    await writeFile(path.join(swapOutside, "ok.ts"), "SECRET_AFTER_SWAP\n", "utf8");

    const swapStore = new WorkspaceBaselineStore({
      projectRoot: swapRoot,
      fs: new NodeFileSystemPort(swapRoot),
    });
    const warmSnap = await swapStore.captureSnapshot({ priorityFiles: ["pkg/ok.ts"] });
    expect(warmSnap.getFile("pkg/ok.ts")).toBe("export const v = 1;\n");

    await rm(path.join(swapRoot, "pkg"), { recursive: true, force: true });
    await symlink(swapOutside, path.join(swapRoot, "pkg"), linkType);

    const postSwapSnap = await swapStore.captureSnapshot({
      priorityFiles: ["pkg/ok.ts"],
    });
    expect(postSwapSnap.hasFile("pkg/ok.ts")).toBe(false);
    expect(postSwapSnap.getFile("pkg/ok.ts")).toBeUndefined();
    expect(postSwapSnap.getUncoveredReason("pkg/ok.ts")).toBe("symlink_skipped");
    expect(postSwapSnap.coverage.complete).toBe(false);
  });

  it("handles concurrent async captures safely under tight budget and degrades PevDaemon write_audit/api_contract honestly when baseline is uncovered", async () => {
    const root = await makeTempDir("pev-m12-4-concurrent-");
    await seedCheckoutRepo(root);

    // 1. Concurrent re-entrancy stress on WorkspaceBaselineStore under tight budget
    const fs = new NodeFileSystemPort(root);
    const stressStore = new WorkspaceBaselineStore({
      projectRoot: root,
      fs,
      maxTotalBytes: 2_048,
    });
    const concurrentSnaps = await Promise.all(
      Array.from({ length: 8 }, () =>
        stressStore.captureSnapshot({
          priorityFiles: ["server/checkout-service.ts"],
        })
      )
    );
    expect(stressStore.getStats().retainedBytes).toBeLessThanOrEqual(2_048);
    for (const snap of concurrentSnaps) {
      snap.release();
    }
    expect(stressStore.getStats().referencedBlobCount).toBe(0);
    stressStore.pruneWarmBlobs();
    expect(stressStore.getStats().retainedBytes).toBe(0);

    // 2. End-to-end PevDaemon honesty when a file exceeds global baseline budget
    // Add an extra 3 KiB text file while global baseline memory budget is 2.5 KiB
    await writeFile(
      path.join(root, "server", "unbudgeted-extra.ts"),
      `export const blob = "${"Z".repeat(3_000)}";\n`,
      "utf8"
    );

    const daemon = new PevDaemon({
      projectRoot: root,
      baselineMemoryBudgetBytes: 2_500,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    const session = await daemon.beginExternalVerification({
      watchedFiles: ["server/checkout-service.ts"],
    });
    expect(session.baselineCoverage).toBeDefined();
    expect(session.baselineCoverage?.complete).toBe(false);
    expect(
      session.baselineCoverage?.uncoveredFiles.some(
        (u) =>
          u.path === "server/unbudgeted-extra.ts" &&
          u.reason === "budget_exceeded"
      )
    ).toBe(true);
    expect(
      daemon.getBaselineStoreStats().retainedBytes
    ).toBeLessThanOrEqual(2_500);

    // Running workspace write_audit MUST report uncoveredBaselineFiles and degrade write_audit to inconclusive!
    const audit = await daemon.auditChanges({
      allowedFiles: ["server/checkout-service.ts"],
      changeId: session.verificationId,
    });
    expect(audit.uncoveredBaselineFiles).toContain("server/unbudgeted-extra.ts");
    const ver = daemon.getVerificationEvidence(session.verificationId);
    expect(
      ver.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "write_audit"
      )?.state
    ).toBe("inconclusive");
    expect(ver.summaryDimensions?.overallVerdict).toBe("inconclusive");

    // OpenAPI contract diff on an uncovered (oversized/budget_exceeded) contract file MUST be inconclusive (NEVER passed!)
    await writeFile(
      path.join(root, "contracts", "huge.openapi.json"),
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Huge", version: "1.0.0", description: "D".repeat(3_000) },
        paths: {},
      }),
      "utf8"
    );
    const contractSession = await daemon.beginExternalVerification({
      watchedFiles: ["contracts/huge.openapi.json"],
    });
    expect(
      contractSession.baselineCoverage?.uncoveredFiles.some(
        (u) =>
          u.path === "contracts/huge.openapi.json" &&
          u.reason === "budget_exceeded"
      )
    ).toBe(true);

    const hugeContractContent = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Huge", version: "1.0.0", description: "D".repeat(3_000) },
      paths: {},
    });
    const contractIngest = await daemon.ingestCheckReport({
      changeId: contractSession.verificationId,
      source: "openapi_diff",
      worktreeRoot: root,
      fileHashes: {
        "contracts/huge.openapi.json": sha256(hugeContractContent),
      },
      reportedAt: new Date().toISOString(),
      contractFile: "contracts/huge.openapi.json",
    });
    const contractDim =
      contractIngest.verification.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "api_contract"
      );
    expect(contractDim?.state).toBe("inconclusive");
    expect(contractDim?.summary).toContain("budget_exceeded");
    expect(
      contractIngest.verification.summaryDimensions?.overallVerdict
    ).toBe("inconclusive");
  });

  it("pins snapshots against LRU eviction until release and reports budget_exceeded instead of dropping a pinned baseline (F3)", async () => {
    const root = await makeTempDir("pev-m12-4-pinned-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "a.ts"), "A".repeat(400), "utf8");
    await writeFile(path.join(root, "src", "b.ts"), "B".repeat(400), "utf8");

    const store = new WorkspaceBaselineStore({
      projectRoot: root,
      fs: new NodeFileSystemPort(root),
      maxTotalBytes: 1_000,
    });

    const pinned = await store.captureSnapshot({
      priorityFiles: ["src/a.ts"],
      pinned: true,
    });
    expect(pinned.size).toBe(2);
    expect(pinned.isEvicted).toBe(false);
    expect(store.getStats().retainedBytes).toBe(800);

    // A later capture needs room for changed a.ts; LRU must NOT evict the pinned active
    // baseline. It must report the new content as budget_exceeded instead of silently
    // dropping the active session's snapshot.
    await writeFile(path.join(root, "src", "a.ts"), "C".repeat(400), "utf8");
    const later = await store.captureSnapshot({ priorityFiles: ["src/a.ts"] });
    expect(pinned.isEvicted).toBe(false);
    expect(pinned.getFile("src/a.ts")).toBe("A".repeat(400));
    expect(pinned.getFile("src/b.ts")).toBe("B".repeat(400));
    expect(pinned.coverage.complete).toBe(true);
    expect(later.isEvicted).toBe(false);
    expect(later.getFile("src/b.ts")).toBe("B".repeat(400));
    expect(later.getUncoveredReason("src/a.ts")).toBe("budget_exceeded");
    expect(later.coverage.complete).toBe(false);
    expect(store.getStats().activeSnapshotCount).toBe(2);
    expect(store.getStats().evictedSnapshotCount).toBe(0);
    expect(store.getStats().totalEvictedSnapshots).toBe(0);
    expect(store.getStats().retainedBytes).toBeLessThanOrEqual(1_000);

    // Releasing the pin makes it eligible again; a new capture can now reclaim its bytes.
    pinned.release();
    expect(pinned.isReleased).toBe(true);
    expect(store.getStats().activeSnapshotCount).toBe(1);
    const afterRelease = await store.captureSnapshot({
      priorityFiles: ["src/a.ts"],
      pinned: true,
    });
    expect(afterRelease.getFile("src/a.ts")).toBe("C".repeat(400));
    expect(afterRelease.getFile("src/b.ts")).toBe("B".repeat(400));
    expect(afterRelease.coverage.complete).toBe(true);
    expect(afterRelease.size).toBe(2);
    expect(store.getStats().retainedBytes).toBeLessThanOrEqual(1_000);
    expect(store.getStats().evictedSnapshotCount).toBe(0);
    expect(later.isReleased).toBe(false);
  });

  it("commits budget deterministically in sorted path order regardless of I/O concurrency and counts every disk read attempt (F7/F8)", async () => {
    const root = await makeTempDir("pev-m12-4-deterministic-");
    await mkdir(path.join(root, "src"), { recursive: true });
    const fileCount = 40;
    for (let i = 0; i < fileCount; i += 1) {
      const byteContent = `${String(i).padStart(3, "0")}-${"x".repeat(96)}`;
      await writeFile(
        path.join(root, "src", `f-${String(i).padStart(3, "0")}.ts`),
        byteContent,
        "utf8"
      );
    }

    const observedSets: string[][] = [];
    for (const ioConcurrency of [1, 3, 16, 32]) {
      const store = new WorkspaceBaselineStore({
        projectRoot: root,
        fs: new NodeFileSystemPort(root),
        maxTotalBytes: 500,
        ioConcurrency,
      });
      const snapshot = await store.captureSnapshot();
      const uncovered = snapshot.coverage.uncoveredFiles
        .filter((entry) => entry.reason === "budget_exceeded")
        .map((entry) => entry.path);
      observedSets.push(uncovered);
      expect(snapshot.coverage.capturedFileCount).toBe(5);
      expect(snapshot.coverage.capturedBytes).toBe(500);
      expect(snapshot.coverage.totalUncoveredCount).toBe(fileCount - 5);
      // Everything was attempted from disk, but only 5 files fit the content budget.
      expect(snapshot.coverage.diskReadAttempts).toBe(fileCount);
      expect(snapshot.coverage.readFromDiskCount).toBe(5);
      expect(store.getStats().totalDiskReadAttempts).toBe(fileCount);
      expect(store.getStats().totalDiskReads).toBe(5);
      expect(store.getStats().retainedBytes).toBe(500);
      expect(store.getStats().metadataEstimatedBytes).toBeLessThanOrEqual(
        store.getStats().maxMetadataBytes
      );
      const captured = Array.from(snapshot.keys()).sort();
      expect(captured).toEqual(
        Array.from({ length: 5 }, (_, i) => `src/f-${String(i).padStart(3, "0")}.ts`)
      );
    }
    // Deterministic exact uncovered set independent of the worker pool size.
    expect(observedSets.every((set) => JSON.stringify(set) === JSON.stringify(observedSets[0]))).toBe(true);
    expect(observedSets[0]).toEqual(
      Array.from({ length: 35 }, (_, i) => `src/f-${String(i + 5).padStart(3, "0")}.ts`)
    );
  });

  it("keeps active external verification baselines pinned across later sessions and releases them on TTL prune (F3/F4 wiring)", async () => {
    const root = await makeTempDir("pev-m12-4-pin-daemon-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "a.ts"), "A".repeat(400), "utf8");
    await writeFile(path.join(root, "src", "b.ts"), "B".repeat(400), "utf8");
    let nowMs = 1_000_000;
    const daemon = new PevDaemon({
      projectRoot: root,
      baselineMemoryBudgetBytes: 1_000,
      externalVerifyTtlMs: 10_000,
      now: () => new Date(nowMs).toISOString(),
      nowMs: () => nowMs,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    const first = await daemon.beginExternalVerification({
      watchedFiles: ["src/a.ts"],
    });
    // Startup scan is an unpinned shared snapshot; the first external session is pinned.
    expect(first.baselineCoverage?.complete).toBe(true);
    expect(first.baselineCoverage?.capturedFileCount).toBe(2);
    const activeBefore = daemon.getBaselineStoreStats().activeSnapshotCount;

    await writeFile(path.join(root, "src", "a.ts"), "C".repeat(400), "utf8");
    const second = await daemon.beginExternalVerification({
      watchedFiles: ["src/a.ts"],
    });
    // The changed 400B file cannot displace the pinned active session baseline: it is
    // honestly reported budget_exceeded, while the first session stays intact.
    expect(second.baselineCoverage?.uncoveredFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src/a.ts", reason: "budget_exceeded" }),
      ])
    );
    const stats = daemon.getBaselineStoreStats();
    expect(stats.retainedBytes).toBeLessThanOrEqual(1_000);
    expect(stats.metadataEstimatedBytes).toBeLessThanOrEqual(stats.maxMetadataBytes);
    expect(stats.activeSnapshotCount).toBe(activeBefore);
    expect(stats.activeSnapshotCount).toBe(2);
    // Only the unpinned startup baseline may have been evicted; no pinned session snapshot.
    expect(stats.evictedSnapshotCount).toBe(1);

    // Expire both sessions: VerificationSessionStore.dispose() must release both pins so
    // the store is emptied (all shared blobs are at most warm) and no pinned ref leaks.
    nowMs += 20_000;
    const pruned = daemon.pruneExpiredVerificationSessions();
    expect(pruned).toContain(first.verificationId);
    expect(pruned).toContain(second.verificationId);
    const afterPrune = daemon.getBaselineStoreStats();
    expect(afterPrune.activeSnapshotCount).toBe(0);
    expect(afterPrune.referencedBlobCount).toBe(0);
    expect(afterPrune.metadataEstimatedBytes).toBeLessThanOrEqual(
      afterPrune.maxMetadataBytes
    );
    await daemon.stop();
    expect(daemon.getBaselineStoreStats().retainedBytes).toBe(0);
    expect(daemon.getBaselineStoreStats().blobCount).toBe(0);
  });

  it("walks nested directories concurrently with identical deterministic coverage across ioConcurrency (F5)", async () => {
    const root = await makeTempDir("pev-m12-4-concurrent-walk-");
    for (let d = 0; d < 4; d += 1) {
      const dir = path.join(root, "pkgs", `d${d}`);
      await mkdir(dir, { recursive: true });
      for (let f = 0; f < 10; f += 1) {
        await writeFile(
          path.join(dir, `f${f}.ts`),
          `${String(d).padStart(2, "0")}-${String(f).padStart(2, "0")}-${"z".repeat(94)}`,
          "utf8"
        );
      }
    }
    const abstract = async (ioConcurrency: number) => {
      const store = new WorkspaceBaselineStore({
        projectRoot: root,
        fs: new NodeFileSystemPort(root),
        maxTotalBytes: 500, // exactly 5 x 100B files
        ioConcurrency,
      });
      const snapshot = await store.captureSnapshot();
      expect(snapshot.coverage.capturedFileCount).toBe(5);
      expect(snapshot.coverage.totalUncoveredCount).toBe(35);
      return {
        captured: Array.from(snapshot.keys()).sort(),
        uncovered: snapshot
          .getUncoveredPaths()
          .map((p) => `${p}:${snapshot.getUncoveredReason(p)}`),
      };
    };
    const serial = await abstract(1);
    const parallel = await abstract(16);
    expect(parallel).toEqual(serial);
    expect(serial.captured).toEqual(
      Array.from({ length: 5 }, (_, i) => `pkgs/d0/f${i}.ts`)
    );
  });

  it("bounds estimated snapshot/path metadata with the separate maxMetadataBytes budget and reports budget_exceeded honestly (F6)", async () => {
    const root = await makeTempDir("pev-m12-4-meta-budget-");
    await mkdir(path.join(root, "src"), { recursive: true });
    for (let i = 0; i < 10; i += 1) {
      await writeFile(
        path.join(root, "src", `m-${String(i).padStart(2, "0")}.ts`),
        `export const m${i} = "${"y".repeat(20)}";\n`,
        "utf8"
      );
    }
    const store = new WorkspaceBaselineStore({
      projectRoot: root,
      fs: new NodeFileSystemPort(root),
      maxTotalBytes: 1_000_000,
      maxMetadataBytes: 1_000,
    });
    const snapshot = await store.captureSnapshot();
    const stats = store.getStats();
    // Content is abundant; the metadata budget is the binding constraint. Candidate-path
    // metadata is reserved before content is spent, so the accounted metadata never exceeds
    // maxMetadataBytes even while uncovered diagnostics accumulate.
    expect(stats.maxMetadataBytes).toBe(1_000);
    expect(stats.metadataEstimatedBytes).toBeLessThanOrEqual(1_000);
    expect(stats.accountedBytes).toBe(stats.retainedBytes + stats.metadataEstimatedBytes);
    expect(snapshot.coverage.metadataEstimatedBytes).toBe(stats.metadataEstimatedBytes);
    expect(snapshot.coverage.accountedMemoryBytes).toBe(stats.accountedBytes);
    expect(snapshot.coverage.globalMetadataBudgetBytes).toBe(1_000);
    expect(snapshot.coverage.complete).toBe(false);
    expect(snapshot.size).toBeGreaterThanOrEqual(1);
    expect(snapshot.size).toBeLessThan(10);
    expect(
      snapshot.coverage.uncoveredFiles.some(
        (entry) => entry.reason === "budget_exceeded"
      )
    ).toBe(true);
    expect(
      snapshot.coverage.capturedFileCount + snapshot.coverage.totalUncoveredCount
    ).toBe(10);
    store.clear();
    expect(store.getStats().metadataEstimatedBytes).toBe(0);
  });

  it("F5: fails closed with symlink_skipped when a previously budget_exceeded or binary_file path is swapped to a symlink/junction (never reuses uncachedMeta)", async () => {
    const root = await makeTempDir("pev-f5-uncached-symlink-");
    const outsideDir = await makeTempDir("pev-f5-uncached-outside-");
    await mkdir(path.join(root, "pkg"), { recursive: true });

    await writeFile(path.join(root, "pkg", "a-keep.ts"), "K".repeat(400), "utf8");
    await writeFile(path.join(root, "pkg", "b-overflow.ts"), "O".repeat(400), "utf8");
    await writeFile(
      path.join(root, "pkg", "c-binary.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03])
    );
    await writeFile(path.join(outsideDir, "a-keep.ts"), "OUTSIDE_A", "utf8");
    await writeFile(path.join(outsideDir, "b-overflow.ts"), "OUTSIDE_B", "utf8");
    await writeFile(path.join(outsideDir, "c-binary.bin"), "OUTSIDE_C", "utf8");

    const store = new WorkspaceBaselineStore({
      projectRoot: root,
      fs: new NodeFileSystemPort(root),
      maxTotalBytes: 500,
    });

    // Cold pinned capture populates pathIndex (a-keep) and uncachedMeta (b-overflow, c-binary)
    const s1 = await store.captureSnapshot({
      priorityFiles: ["pkg/a-keep.ts"],
      pinned: true,
      collectTiming: true,
    });
    expect(s1.getFile("pkg/a-keep.ts")).toBe("K".repeat(400));
    expect(s1.getUncoveredReason("pkg/b-overflow.ts")).toBe("budget_exceeded");
    expect(s1.getUncoveredReason("pkg/c-binary.bin")).toBe("binary_file");
    expect(store.getStats().uncachedMetaCount).toBe(2);
    expect(s1.coverage.diskReadAttempts).toBe(3);

    // Warm pinned capture hits pathIndex + uncachedMeta -> 0 disk reads
    const s2 = await store.captureSnapshot({
      priorityFiles: ["pkg/a-keep.ts"],
      pinned: true,
      collectTiming: true,
    });
    expect(s2.getUncoveredReason("pkg/b-overflow.ts")).toBe("budget_exceeded");
    expect(s2.getUncoveredReason("pkg/c-binary.bin")).toBe("binary_file");
    expect(s2.coverage.diskReadAttempts).toBe(0);
    const warmTiming = store.getLastCaptureTiming();
    expect(warmTiming?.counters.negativeCacheHits).toBe(2);
    expect(warmTiming?.counters.budgetExceededSkippedReads).toBe(1);
    expect(warmTiming?.coverageMs).toBeGreaterThanOrEqual(0);

    // Swap pkg/ to a directory junction/symlink pointing outside projectRoot -> MUST fail closed!
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await rm(path.join(root, "pkg"), { recursive: true, force: true });
    await symlink(outsideDir, path.join(root, "pkg"), linkType);

    const s3 = await store.captureSnapshot({
      priorityFiles: ["pkg/a-keep.ts", "pkg/b-overflow.ts", "pkg/c-binary.bin"],
      pinned: true,
    });
    expect(s3.hasFile("pkg/a-keep.ts")).toBe(false);
    expect(s3.getUncoveredReason("pkg/a-keep.ts")).toBe("symlink_skipped");
    expect(s3.getUncoveredReason("pkg/b-overflow.ts")).toBe("symlink_skipped");
    expect(s3.getUncoveredReason("pkg/c-binary.bin")).toBe("symlink_skipped");
    expect(s3.coverage.diskReadAttempts).toBe(0);
    // Stale uncachedMeta entries for swapped paths must be cleaned up
    expect(store.getStats().uncachedMetaCount).toBe(0);

    // Also verify parallel subdirectory walk rejects a nested symlinked dir escaping projectRoot
    const walkRoot = await makeTempDir("pev-f5-walk-dir-escape-");
    await mkdir(path.join(walkRoot, "src", "good-dir"), { recursive: true });
    await writeFile(path.join(walkRoot, "src", "good-dir", "ok.ts"), "export const ok = 1;\n", "utf8");
    await symlink(outsideDir, path.join(walkRoot, "src", "evil-dir"), linkType);
    const walkStore = new WorkspaceBaselineStore({
      projectRoot: walkRoot,
      fs: new NodeFileSystemPort(walkRoot),
    });
    const walkSnap = await walkStore.captureSnapshot({ collectTiming: true });
    expect(walkSnap.getFile("src/good-dir/ok.ts")).toBe("export const ok = 1;\n");
    expect(walkSnap.hasFile("src/evil-dir/a-keep.ts")).toBe(false);
    expect(walkSnap.getUncoveredReason("src/evil-dir")).toBe("symlink_skipped");
    expect(walkStore.getLastCaptureTiming()?.counters.dirsWalked).toBeGreaterThanOrEqual(3);
    walkSnap.release();
    walkStore.clear();

    s1.release();
    s2.release();
    s3.release();
    store.clear();
  });

  it("F5: invalidates uncachedMeta on disk modification, frees pinnedRetainedBytes on release, promotes watch-set tails when unpinned, and preserves dedup when full", async () => {
    const root = await makeTempDir("pev-f5-uncached-lifecycle-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "a.ts"), "A".repeat(400), "utf8");
    await writeFile(path.join(root, "src", "b.ts"), "B".repeat(400), "utf8");
    await writeFile(
      path.join(root, "src", "c.bin"),
      Buffer.from([0x01, 0x02, 0x00, 0x03])
    );

    const store = new WorkspaceBaselineStore({
      projectRoot: root,
      fs: new NodeFileSystemPort(root),
      maxTotalBytes: 600,
    });

    // 1. Cold pinned capture: a.ts captured (400B), b.ts budget_exceeded, c.bin binary_file
    const s1 = await store.captureSnapshot({
      priorityFiles: ["src/a.ts"],
      pinned: true,
    });
    expect(s1.getFile("src/a.ts")).toBe("A".repeat(400));
    expect(s1.getUncoveredReason("src/b.ts")).toBe("budget_exceeded");
    expect(s1.getUncoveredReason("src/c.bin")).toBe("binary_file");
    expect(store.getStats().pinnedRetainedBytes).toBe(400);
    expect(store.getStats().uncachedMetaCount).toBe(2);

    // 2. Warm pinned capture: 0 disk reads while pinned budget blocks b.ts and c.bin is unchanged
    const s2 = await store.captureSnapshot({
      priorityFiles: ["src/b.ts"],
      pinned: true,
    });
    expect(s2.getUncoveredReason("src/b.ts")).toBe("budget_exceeded");
    expect(s2.getUncoveredReason("src/c.bin")).toBe("binary_file");
    expect(s2.coverage.diskReadAttempts).toBe(0);

    // 3. Modifying b.ts (smaller) and c.bin (now UTF-8 text) invalidates stamp -> forces real readFile & captures both!
    await writeFile(path.join(root, "src", "b.ts"), "S".repeat(100), "utf8");
    await writeFile(path.join(root, "src", "c.bin"), "T".repeat(50), "utf8");
    const s3 = await store.captureSnapshot({
      priorityFiles: ["src/a.ts"],
      pinned: true,
    });
    expect(s3.coverage.diskReadAttempts).toBe(2);
    expect(s3.getFile("src/a.ts")).toBe("A".repeat(400));
    expect(s3.getFile("src/b.ts")).toBe("S".repeat(100));
    expect(s3.getFile("src/c.bin")).toBe("T".repeat(50));
    expect(s3.coverage.complete).toBe(true);
    expect(store.getStats().uncachedMetaCount).toBe(0);
    expect(store.getStats().pinnedRetainedBytes).toBe(550);

    s1.release();
    s2.release();
    s3.release();
    store.clear();

    // 4. Pinned release frees pinnedRetainedBytes so subsequent capture reads & promotes previously budget_exceeded tail
    const relRoot = await makeTempDir("pev-f5-release-promote-");
    await mkdir(path.join(relRoot, "src"), { recursive: true });
    await writeFile(path.join(relRoot, "src", "first.ts"), "1".repeat(400), "utf8");
    await writeFile(path.join(relRoot, "src", "tail.ts"), "2".repeat(400), "utf8");
    const relStore = new WorkspaceBaselineStore({
      projectRoot: relRoot,
      fs: new NodeFileSystemPort(relRoot),
      maxTotalBytes: 500,
    });

    const p1 = await relStore.captureSnapshot({
      priorityFiles: ["src/first.ts"],
      pinned: true,
    });
    expect(p1.getFile("src/first.ts")).toBe("1".repeat(400));
    expect(p1.getUncoveredReason("src/tail.ts")).toBe("budget_exceeded");
    expect(relStore.getStats().pinnedRetainedBytes).toBe(400);

    // While p1 is pinned, tail.ts cannot fit -> 0 disk reads
    const p2 = await relStore.captureSnapshot({
      priorityFiles: ["src/tail.ts"],
      pinned: true,
    });
    expect(p2.getUncoveredReason("src/tail.ts")).toBe("budget_exceeded");
    expect(p2.coverage.diskReadAttempts).toBe(0);

    // Release p1 & p2 -> pinnedRetainedBytes drops to 0 -> tail.ts MUST be read & captured!
    p1.release();
    p2.release();
    expect(relStore.getStats().pinnedRetainedBytes).toBe(0);
    const p3 = await relStore.captureSnapshot({
      priorityFiles: ["src/tail.ts"],
      pinned: true,
    });
    expect(p3.getFile("src/tail.ts")).toBe("2".repeat(400));
    expect(p3.getUncoveredReason("src/first.ts")).toBe("budget_exceeded");
    // tail.ts read + committed (evicting warm first.ts), then first.ts read + marked budget_exceeded
    expect(p3.coverage.diskReadAttempts).toBe(2);
    // Subsequent capture while p3 is pinned skips first.ts with 0 disk reads
    const p4 = await relStore.captureSnapshot({
      priorityFiles: ["src/tail.ts"],
      pinned: true,
    });
    expect(p4.getFile("src/tail.ts")).toBe("2".repeat(400));
    expect(p4.getUncoveredReason("src/first.ts")).toBe("budget_exceeded");
    expect(p4.coverage.diskReadAttempts).toBe(0);
    p3.release();
    p4.release();
    relStore.clear();

    // 5. Unpinned watch-set tail promotion: pinnedRetainedBytes is 0 so tail.ts is promoted by evicting unpinned u1
    const u1 = await relStore.captureSnapshot({
      priorityFiles: ["src/first.ts"],
      pinned: false,
    });
    expect(u1.getFile("src/first.ts")).toBe("1".repeat(400));
    expect(u1.getUncoveredReason("src/tail.ts")).toBe("budget_exceeded");
    expect(relStore.getStats().pinnedRetainedBytes).toBe(0);
    const u2 = await relStore.captureSnapshot({
      priorityFiles: ["src/tail.ts"],
      pinned: false,
    });
    expect(u2.getFile("src/tail.ts")).toBe("2".repeat(400));
    expect(u1.isEvicted).toBe(true);
    u1.release();
    u2.release();
    relStore.clear();

    // 6. Dedup identical content still captures with 0 extra bytes even when budget is 100% full,
    //    AND promotes an uncachedMeta entry to a 0-disk-read cache hit when its hash enters blobs!
    const dedupRoot = await makeTempDir("pev-f5-dedup-full-");
    await mkdir(path.join(dedupRoot, "src"), { recursive: true });
    await writeFile(path.join(dedupRoot, "src", "a.ts"), "A".repeat(400), "utf8");
    await writeFile(path.join(dedupRoot, "src", "b.ts"), "B".repeat(400), "utf8");
    const dedupStore = new WorkspaceBaselineStore({
      projectRoot: dedupRoot,
      fs: new NodeFileSystemPort(dedupRoot),
      maxTotalBytes: 400,
    });

    const d1 = await dedupStore.captureSnapshot({
      priorityFiles: ["src/a.ts"],
      pinned: true,
    });
    expect(d1.getFile("src/a.ts")).toBe("A".repeat(400));
    expect(d1.getUncoveredReason("src/b.ts")).toBe("budget_exceeded");
    expect(dedupStore.getStats().retainedBytes).toBe(400);

    // Add c.ts with identical content to a.ts while budget is 100% full -> dedups to 0 extra bytes!
    await writeFile(path.join(dedupRoot, "src", "c.ts"), "A".repeat(400), "utf8");
    const d2 = await dedupStore.captureSnapshot({
      priorityFiles: ["src/a.ts"],
      pinned: true,
    });
    expect(d2.getFile("src/a.ts")).toBe("A".repeat(400));
    expect(d2.getFile("src/c.ts")).toBe("A".repeat(400));
    expect(d2.getUncoveredReason("src/b.ts")).toBe("budget_exceeded");
    expect(dedupStore.getStats().retainedBytes).toBe(400);
    expect(dedupStore.getStats().blobCount).toBe(1);

    // Release d1/d2 and edit a.ts to match b.ts -> b.ts (still in uncachedMeta with sha256(B))
    // must be promoted to a 0-disk-read dedup cache hit once a.ts commits blob B!
    d1.release();
    d2.release();
    await rm(path.join(dedupRoot, "src", "c.ts"));
    await writeFile(path.join(dedupRoot, "src", "a.ts"), "B".repeat(400), "utf8");
    const d3 = await dedupStore.captureSnapshot({
      priorityFiles: ["src/a.ts"],
      pinned: true,
    });
    expect(d3.getFile("src/a.ts")).toBe("B".repeat(400));
    expect(d3.getFile("src/b.ts")).toBe("B".repeat(400));
    expect(d3.coverage.complete).toBe(true);
    expect(d3.coverage.diskReadAttempts).toBe(1); // Only a.ts read from disk; b.ts promoted via uncachedMeta + dedup!
    expect(dedupStore.getStats().retainedBytes).toBe(400);
    expect(dedupStore.getStats().blobCount).toBe(1);
    d3.release();
    dedupStore.clear();
  });

  it("F5: triggers fallback disk read when a pinned snapshot releases concurrently during an in-flight capture (priorityFiles and discoveredFiles)", async () => {
    const root = await makeTempDir("pev-f5-concurrent-release-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "a.ts"), "A".repeat(400), "utf8");
    await writeFile(path.join(root, "src", "b.ts"), "B".repeat(400), "utf8");

    const hashB = sha256("B".repeat(400));

    // Case 1: priorityFiles path (Step 3)
    const store1 = new WorkspaceBaselineStore({
      projectRoot: root,
      fs: new NodeFileSystemPort(root),
      maxTotalBytes: 500,
    });
    const pinned1 = await store1.captureSnapshot({
      priorityFiles: ["src/a.ts"],
      pinned: true,
    });
    expect(pinned1.getUncoveredReason("src/b.ts")).toBe("budget_exceeded");

    const blobs1 = (store1 as unknown as { blobs: Map<string, unknown> }).blobs;
    const origGet1 = blobs1.get.bind(blobs1);
    let armed1 = true;
    blobs1.get = ((key: string) => {
      if (armed1 && key === hashB) {
        armed1 = false;
        // Release pinned1 right after prepareSingleFile observes pinnedRetainedBytes=400
        // and returns deferred_budget_exceeded, BEFORE Step 3 resolves it!
        queueMicrotask(() => pinned1.release());
      }
      return origGet1(key);
    }) as typeof blobs1.get;

    const afterRace1 = await store1.captureSnapshot({
      priorityFiles: ["src/b.ts"],
      priorityOnly: true,
      pinned: true,
      collectTiming: true,
    });
    blobs1.get = origGet1;
    expect(afterRace1.getFile("src/b.ts")).toBe("B".repeat(400));
    expect(afterRace1.coverage.diskReadAttempts).toBe(1);
    expect(store1.getLastCaptureTiming()?.counters.deferredFallbackReads).toBe(1);
    afterRace1.release();
    store1.clear();

    // Case 2: discoveredFiles path (Step 4 drainCommitted async fallback)
    const root2 = await makeTempDir("pev-f5-concurrent-release-step4-");
    await mkdir(path.join(root2, "src"), { recursive: true });
    await writeFile(path.join(root2, "src", "0-target.ts"), "B".repeat(400), "utf8");
    await writeFile(path.join(root2, "src", "z-holder.ts"), "A".repeat(400), "utf8");
    const storeStep4 = new WorkspaceBaselineStore({
      projectRoot: root2,
      fs: new NodeFileSystemPort(root2),
      maxTotalBytes: 500,
      ioConcurrency: 2,
    });
    const pinnedHolder = await storeStep4.captureSnapshot({
      priorityFiles: ["src/z-holder.ts"],
      pinned: true,
    });
    expect(pinnedHolder.getUncoveredReason("src/0-target.ts")).toBe("budget_exceeded");

    const blobs4 = (storeStep4 as unknown as { blobs: Map<string, unknown> }).blobs;
    const origGet4 = blobs4.get.bind(blobs4);
    let armed4 = true;
    blobs4.get = ((key: string) => {
      if (armed4 && key === hashB) {
        armed4 = false;
        queueMicrotask(() => pinnedHolder.release());
      }
      return origGet4(key);
    }) as typeof blobs4.get;

    const afterRace4 = await storeStep4.captureSnapshot({
      pinned: true,
      collectTiming: true,
    });
    blobs4.get = origGet4;
    expect(afterRace4.getFile("src/0-target.ts")).toBe("B".repeat(400));
    expect(afterRace4.coverage.diskReadAttempts).toBe(1);
    expect(storeStep4.getLastCaptureTiming()?.counters.deferredFallbackReads).toBe(1);
    afterRace4.release();
    storeStep4.clear();
  });

  it("F5: evicts uncachedMeta BEFORE warm blobs or snapshots under tight maxMetadataBytes and leaks zero accounting across clear/prune", async () => {
    const root = await makeTempDir("pev-f5-meta-evict-");
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src", "a.ts"), "A".repeat(100), "utf8");
    await writeFile(path.join(root, "src", "b.ts"), "B".repeat(550), "utf8");
    await writeFile(path.join(root, "src", "c.ts"), "C".repeat(550), "utf8");
    await writeFile(path.join(root, "src", "w.ts"), "W".repeat(100), "utf8");

    const store = new WorkspaceBaselineStore({
      projectRoot: root,
      fs: new NodeFileSystemPort(root),
      maxTotalBytes: 500,
      maxMetadataBytes: 1_150,
    });

    // 1. Seed one warm unreferenced blob (w.ts: 128 B blob + 160 B pathIndex = 288 B metadata)
    const wSnap = await store.captureSnapshot({
      priorityFiles: ["src/w.ts"],
      priorityOnly: true,
      pinned: false,
    });
    wSnap.release();
    expect(store.getStats().warmUnreferencedBlobCount).toBe(1);
    expect(store.getStats().metadataEstimatedBytes).toBe(288);
    // Stage timing defaults to null when disabled
    expect(store.getLastCaptureTiming()).toBeNull();

    // 2. Capture unpinned s1 (3 tracked paths = 168 B, a.ts blob+pathIndex = 288 B,
    //    b.ts & c.ts > maxTotalBytes -> 2 uncachedMeta = 320 B -> total 1,064 B <= 1,150 B)
    const s1 = await store.captureSnapshot({
      priorityFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
      priorityOnly: true,
      pinned: false,
    });
    const st1 = store.getStats();
    expect(st1.warmUnreferencedBlobCount).toBe(1);
    expect(st1.uncachedMetaCount).toBe(2);
    expect(st1.metadataEstimatedBytes).toBe(1_064);

    // 3. Reserve 112 B for s2 (1,064 + 112 = 1,176 > 1,150): Step 0 MUST evict uncachedMeta
    //    FIRST (-160 B -> 1,016 <= 1,150) WITHOUT evicting warm blob w.ts or unpinned s1!
    const s2 = await store.captureSnapshot({
      priorityFiles: ["src/a.ts", "src/w.ts"],
      priorityOnly: true,
      pinned: false,
    });
    const st2 = store.getStats();
    expect(s1.isEvicted).toBe(false);
    expect(st2.totalEvictedSnapshots).toBe(0);
    expect(st2.totalEvictedBlobs).toBe(0);
    expect(st2.uncachedMetaCount).toBe(1);
    expect(st2.metadataEstimatedBytes).toBeLessThanOrEqual(1_150);

    s1.release();
    s2.release();
    store.pruneWarmBlobs();
    const afterPrune = store.getStats();
    expect(afterPrune.retainedBytes).toBe(0);
    expect(afterPrune.pinnedRetainedBytes).toBe(0);
    expect(afterPrune.uncachedMetaCount).toBe(0);
    expect(afterPrune.metadataEstimatedBytes).toBe(0);
    expect(afterPrune.accountedBytes).toBe(0);

    store.clear();
    const afterClear = store.getStats();
    expect(afterClear.metadataEstimatedBytes).toBe(0);
    expect(afterClear.uncachedMetaCount).toBe(0);
    expect(afterClear.pinnedRetainedBytes).toBe(0);
    expect(afterClear.accountedBytes).toBe(0);
  });
});
