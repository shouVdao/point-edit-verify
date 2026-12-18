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
    // Global budget = 1,000 bytes (fits ~2 distinct 400B blobs = 800B, NOT 3 distinct 400B blobs = 1,200B!)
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
});
