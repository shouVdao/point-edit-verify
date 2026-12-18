import { describe, expect, it } from "vitest";
import type {
  VerifiableInvariantRef,
} from "@pev/protocol";
import {
  ChangeVerifier,
  InMemoryFileSystemPort,
  computeEvidenceBundleDigest,
  evaluateExternalEvidenceDimensions,
  ingestExternalCheckReport,
  packEvidenceBundle,
  parseEvidenceBundle,
  parseVitestJsonReport,
  sha256,
} from "../../src/index.js";

describe("Read-Only External Test & OpenAPI Contract Evidence Ingestion", () => {
  const sampleInvariant: VerifiableInvariantRef = {
    id: "inventory-deduct-once",
    description: "Same order can only deduct inventory once",
    severity: "critical",
    verification: {
      type: "test_id",
      testId: "payment.idempotency.deduct-once",
      testFile: "test/payment-idempotency.test.ts",
      executableByPev: false,
    },
  };

  it("forces overallVerdict='failed' when browser checks_passed but critical idempotency test fails", async () => {
    const projectRoot = "/repo/checkout-app";
    const svc = "export const buggyPay = () => {};\n";
    const fs = new InMemoryFileSystemPort(projectRoot, {
      "server/checkout-service.ts": svc,
      "src/PayButton.tsx": "export const PayButton = () => <button>Pay</button>;\n",
    });

    const verifier = new ChangeVerifier();
    verifier.captureBaseline({
      changeId: "chg-checkout-1",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-18T00:00:00.000Z",
      expectedFiles: ["src/PayButton.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });
    verifier.registerInvariants("chg-checkout-1", [sampleInvariant]);

    const failedEvidence = await ingestExternalCheckReport(
      {
        changeId: "chg-checkout-1",
        provenance: {
          source: "vitest_json",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": sha256(svc) },
          reportedAt: "2026-12-18T00:00:05.000Z",
        },
        tests: [
          {
            testId: "payment.idempotency.deduct-once",
            name: "deducts inventory once",
            status: "failed",
            errorMessage: "Duplicate stock deduction observed",
            invariantIds: ["inventory-deduct-once"],
          },
        ],
      },
      { projectRoot, fs }
    );
    verifier.recordExternalEvidence(failedEvidence);

    const evaluated = verifier.evaluate({
      changeId: "chg-checkout-1",
      connectedTabIds: ["tab-1"],
      projectRoot,
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-18T00:00:06.000Z",
        updateApplied: true,
        appliedFiles: ["/src/PayButton.tsx?t=1"],
        crossedFullReload: false,
        events: [],
      },
    });

    // Browser runtime alone passed, BUT overall multi-dimensional verdict MUST be failed!
    expect(evaluated.status).toBe("checks_passed");
    expect(evaluated.summaryDimensions?.overallVerdict).toBe("failed");
    expect(
      evaluated.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "frontend_runtime"
      )?.state
    ).toBe("passed");
    expect(
      evaluated.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "external_tests"
      )?.state
    ).toBe("failed");
    expect(
      evaluated.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "invariants"
      )?.state
    ).toBe("failed");
    expect(evaluated.summaryDimensions?.blockingReasons.length).toBeGreaterThanOrEqual(2);
  });

  it("M1 atomic packer & adversarial mtime anti-forgery: blocks post-edit hash splicing onto old vitestJson, mid-run edits, tampered mtimes, and tampered bundleDigest", async () => {
    const projectRoot = "/repo/checkout-app";
    let clockMs = Date.parse("2026-12-18T10:00:00.000Z");
    const serviceV1 = "export function pay() { return 'v1'; }\n";
    const serviceV2 = "export function pay() { return 'v2-buggy'; }\n";
    const fs = new InMemoryFileSystemPort(
      projectRoot,
      { "server/checkout-service.ts": serviceV1 },
      { nowMs: () => clockMs }
    );

    // Tests run at T+5s while file mtime is T+0s
    clockMs += 5_000;
    const vitestStartMs = clockMs;
    const oldVitestJson = {
      success: true,
      startTime: vitestStartMs,
      testResults: [
        {
          name: `${projectRoot}/test/payment-idempotency.test.ts`,
          startTime: vitestStartMs + 50,
          endTime: vitestStartMs + 200,
          assertionResults: [
            {
              fullName: "payment.idempotency.deduct-once passes",
              title: "payment.idempotency.deduct-once passes",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    };

    // 1. Legitimate pack at T+6s -> succeeds and verifies cleanly
    clockMs += 1_000;
    const packed = await packEvidenceBundle({
      projectRoot,
      fs,
      files: ["server/checkout-service.ts"],
      vitestJson: oldVitestJson,
      now: () => new Date(clockMs).toISOString(),
    });
    expect(packed.ok).toBe(true);
    if (!packed.ok) return;

    expect(packed.bundle.format).toBe("pev.evidence.bundle");
    expect(packed.bundle.version).toBe(1);
    expect(packed.bundle.reportStartTimeMs).toBe(vitestStartMs);
    expect(packed.bundle.startedAt).toBe(new Date(vitestStartMs).toISOString());

    const reparsed = parseEvidenceBundle(JSON.stringify(packed.bundle));
    expect(reparsed.ok).toBe(true);

    const parsedVitest = parseVitestJsonReport(packed.bundle.vitestJson, {
      projectRoot,
      invariants: [sampleInvariant],
    });
    expect(parsedVitest.ok).toBe(true);
    if (!parsedVitest.ok) return;
    expect(parsedVitest.reportStartTimeMs).toBe(vitestStartMs);

    const legitIngest = await ingestExternalCheckReport(
      {
        changeId: "chg-m1",
        provenance: {
          source: packed.bundle.source,
          worktreeRoot: packed.bundle.worktreeRoot,
          fileHashes: packed.bundle.fileHashes,
          reportedAt: packed.bundle.reportedAt,
          startedAt: packed.bundle.startedAt,
          reportStartTimeMs: packed.bundle.reportStartTimeMs,
          fileMtimesMs: packed.bundle.fileMtimesMs,
        },
        tests: parsedVitest.tests,
      },
      {
        projectRoot,
        fs,
        reportStartTimeMs: parsedVitest.reportStartTimeMs,
        now: () => new Date(clockMs).toISOString(),
      }
    );
    expect(legitIngest.attributionStatus).toBe("verified_match");

    // 2. Tampering any field in bundle without updating digest -> parseEvidenceBundle rejects
    const tamperedBundle = {
      ...packed.bundle,
      startedAt: new Date(vitestStartMs + 50_000).toISOString(),
    };
    const tamperedParse = parseEvidenceBundle(tamperedBundle);
    expect(tamperedParse.ok).toBe(false);
    if (!tamperedParse.ok) {
      expect(tamperedParse.error).toContain("bundleDigest");
    }

    // 3. ADVERSARIAL ATTACK: edit source at T+10s, recompute FRESH hash, splice OLD vitestJson!
    clockMs += 4_000;
    await fs.writeFileAtomic("server/checkout-service.ts", serviceV2);
    const freshHashAfterEdit = sha256(serviceV2);

    // 3a. Packer refuses to pack stale vitestJson after source edit
    clockMs += 1_000;
    const stalePack = await packEvidenceBundle({
      projectRoot,
      fs,
      files: ["server/checkout-service.ts"],
      vitestJson: oldVitestJson,
      now: () => new Date(clockMs).toISOString(),
    });
    expect(stalePack.ok).toBe(false);
    if (!stalePack.ok) {
      expect(stalePack.code).toBe("STALE_REPORT_TIMESTAMP");
      expect(stalePack.flaggedFiles).toEqual(["server/checkout-service.ts"]);
    }

    // 3b. Direct ingestion bypassing packer (fresh hash + old vitestJson.startTime) MUST be blocked!
    const splicedIngest = await ingestExternalCheckReport(
      {
        changeId: "chg-m1",
        provenance: {
          source: "vitest_json",
          worktreeRoot: projectRoot,
          fileHashes: { "server/checkout-service.ts": freshHashAfterEdit },
          reportedAt: new Date(clockMs).toISOString(),
        },
        tests: parsedVitest.tests,
      },
      {
        projectRoot,
        fs,
        reportStartTimeMs: parsedVitest.reportStartTimeMs,
        now: () => new Date(clockMs).toISOString(),
      }
    );
    expect(splicedIngest.attributionStatus).toBe("stale_report_timestamp");
    expect(splicedIngest.mismatchedFiles).toEqual(["server/checkout-service.ts"]);
    const splicedDims = evaluateExternalEvidenceDimensions(
      [splicedIngest],
      [sampleInvariant]
    );
    expect(
      splicedDims.find((d) => d.dimension === "external_tests")?.state
    ).toBe("inconclusive");
    expect(
      splicedDims.find((d) => d.dimension === "invariants")?.state
    ).toBe("inconclusive");

    // 3c. Forged bundle with recomputed digest claiming startedAt AFTER vitestJson.startTime -> blocked!
    const forgedUnsigned = {
      ...packed.bundle,
      startedAt: new Date(clockMs).toISOString(),
      reportedAt: new Date(clockMs).toISOString(),
      reportStartTimeMs: clockMs,
      fileHashes: { "server/checkout-service.ts": freshHashAfterEdit },
      fileMtimesMs: { "server/checkout-service.ts": clockMs - 1_000 },
    };
    const { bundleDigest: _ignored, ...unsignedOnly } = forgedUnsigned;
    const forgedBundle = {
      ...unsignedOnly,
      bundleDigest: computeEvidenceBundleDigest(unsignedOnly),
    };
    expect(parseEvidenceBundle(forgedBundle).ok).toBe(true);
    const forgedIngest = await ingestExternalCheckReport(
      {
        changeId: "chg-m1",
        provenance: {
          source: forgedBundle.source,
          worktreeRoot: forgedBundle.worktreeRoot,
          fileHashes: forgedBundle.fileHashes,
          reportedAt: forgedBundle.reportedAt,
          startedAt: forgedBundle.startedAt,
          reportStartTimeMs: forgedBundle.reportStartTimeMs,
          fileMtimesMs: forgedBundle.fileMtimesMs,
        },
        tests: parsedVitest.tests,
      },
      {
        projectRoot,
        fs,
        reportStartTimeMs: parsedVitest.reportStartTimeMs,
        now: () => new Date(clockMs).toISOString(),
      }
    );
    expect(forgedIngest.attributionStatus).toBe("stale_report_timestamp");

    // 4. Mid-run file modification detection via preRunFileHashes
    const midRunPack = await packEvidenceBundle({
      projectRoot,
      fs,
      files: ["server/checkout-service.ts"],
      preRunFileHashes: { "server/checkout-service.ts": sha256(serviceV1) },
      enforceFreshMtime: false,
      now: () => new Date(clockMs).toISOString(),
    });
    expect(midRunPack.ok).toBe(false);
    if (!midRunPack.ok) {
      expect(midRunPack.code).toBe("MID_RUN_FILE_MODIFIED");
      expect(midRunPack.flaggedFiles).toEqual(["server/checkout-service.ts"]);
    }

    // 5. Post-pack disk mtime tampering (backdated via utimes) -> diverged from bundle fileMtimesMs!
    clockMs += 5_000;
    const freshVitestStart = clockMs;
    const freshVitest = {
      ...oldVitestJson,
      startTime: freshVitestStart,
      testResults: [
        {
          ...oldVitestJson.testResults[0]!,
          startTime: freshVitestStart + 10,
          endTime: freshVitestStart + 50,
        },
      ],
    };
    clockMs += 500;
    const freshPack = await packEvidenceBundle({
      projectRoot,
      fs,
      files: ["server/checkout-service.ts"],
      vitestJson: freshVitest,
      now: () => new Date(clockMs).toISOString(),
    });
    expect(freshPack.ok).toBe(true);
    if (!freshPack.ok) return;

    // Tamper disk mtime backward by 2s without changing content hash
    fs.setFileMtimeMs(
      "server/checkout-service.ts",
      freshPack.bundle.fileMtimesMs["server/checkout-service.ts"]! - 2_000
    );
    const backdatedMtimeIngest = await ingestExternalCheckReport(
      {
        changeId: "chg-m1",
        provenance: {
          source: freshPack.bundle.source,
          worktreeRoot: freshPack.bundle.worktreeRoot,
          fileHashes: freshPack.bundle.fileHashes,
          reportedAt: freshPack.bundle.reportedAt,
          startedAt: freshPack.bundle.startedAt,
          reportStartTimeMs: freshPack.bundle.reportStartTimeMs,
          fileMtimesMs: freshPack.bundle.fileMtimesMs,
        },
        tests: parsedVitest.tests,
      },
      {
        projectRoot,
        fs,
        reportStartTimeMs: freshVitestStart,
        now: () => new Date(clockMs).toISOString(),
      }
    );
    expect(backdatedMtimeIngest.attributionStatus).toBe("stale_report_timestamp");
    expect(backdatedMtimeIngest.attributionReason).toContain("diverged");
  });
});
