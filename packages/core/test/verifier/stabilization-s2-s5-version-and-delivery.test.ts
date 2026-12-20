import { describe, expect, it } from "vitest";
import type {
  FrontendFileStateIssue,
  ObservationDeliveryFailure,
  RuntimeBaseline,
  RuntimeObservation,
} from "@pev/protocol";
import { ChangeVerifier, createVerificationPlan } from "../../src/index.js";

function createBaseline(changeId: string, expectedFiles: string[]): RuntimeBaseline {
  return {
    changeId,
    tabId: "tab-1",
    documentId: "doc-1",
    pageGeneration: 1,
    capturedAt: "2026-12-20T09:00:00.000Z",
    expectedFiles,
    viewport: { width: 1280, height: 800 },
    existingFingerprints: [],
  };
}

function createCleanObs(appliedFiles: string[]): RuntimeObservation {
  return {
    tabId: "tab-1",
    documentId: "doc-1",
    pageGeneration: 1,
    observedAt: "2026-12-20T09:00:01.000Z",
    updateApplied: true,
    appliedFiles,
    crossedFullReload: false,
    sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
    events: [],
  };
}

describe("v0.3 S2/S5 Core Verifier: version binding, file-state anomalies, and delivery failures", () => {
  it("returns inconclusive with missing_version_binding / file issues rather than checks_passed", () => {
    const verifier = new ChangeVerifier();
    const changeId = "ext_s2_issues";
    verifier.captureBaseline(createBaseline(changeId, ["src/CompA.tsx", "src/CompB.tsx"]));
    verifier.setVerificationPlan(
      createVerificationPlan({
        changeId,
        watchedFiles: ["src/CompA.tsx", "src/CompB.tsx"],
        origin: "external_agent",
        hasConnectedBrowser: true,
      })
    );

    const missingVerIssue: FrontendFileStateIssue[] = [
      {
        file: "src/CompA.tsx",
        kind: "missing_version_binding",
        reason: "Observation omitted appliedFileHashes for src/CompA.tsx.",
      },
    ];
    const missingVerEv = verifier.evaluate({
      changeId,
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      origin: "external_agent",
      observation: createCleanObs(["/src/CompA.tsx"]),
      frontendFileStateIssues: missingVerIssue,
    });
    expect(missingVerEv.status).toBe("inconclusive");
    expect(missingVerEv.fileAttribution).toBe("missing_version_binding");
    expect(missingVerEv.frontendFileStateIssues).toEqual(missingVerIssue);
    expect(missingVerEv.summaryDimensions?.overallVerdict).toBe("inconclusive");

    const deletedIssue: FrontendFileStateIssue[] = [
      {
        file: "src/CompB.tsx",
        kind: "deleted",
        reason: "Watched frontend file src/CompB.tsx was deleted or renamed on disk.",
      },
    ];
    const deletedEv = verifier.evaluate({
      changeId,
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      origin: "external_agent",
      observation: createCleanObs(["/src/CompA.tsx"]),
      frontendFileStateIssues: deletedIssue,
    });
    expect(deletedEv.status).toBe("inconclusive");
    expect(deletedEv.frontendFileStateIssues).toEqual(deletedIssue);
    expect(deletedEv.summaryDimensions?.overallVerdict).toBe("inconclusive");

    const staleEv = verifier.evaluate({
      changeId,
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      origin: "external_agent",
      observation: createCleanObs(["/src/CompA.tsx"]),
      staleObservedFiles: ["src/CompA.tsx"],
      driftedFiles: ["src/CompA.tsx"],
      activeBaselineVersion: "superseded:v0:modified(src/CompA.tsx)",
    });
    expect(staleEv.status).toBe("inconclusive");
    expect(staleEv.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(staleEv.summaryDimensions?.evidenceLifecycle).toBe("superseded");
  });

  it("surfaces permanent S5 observation delivery failure on VerificationEvidence and summaryDimensions without masking regressions", () => {
    const verifier = new ChangeVerifier();
    const changeId = "ext_s5_delivery";
    verifier.captureBaseline(createBaseline(changeId, ["src/CompA.tsx"]));
    verifier.setVerificationPlan(
      createVerificationPlan({
        changeId,
        watchedFiles: ["src/CompA.tsx"],
        origin: "external_agent",
        hasConnectedBrowser: true,
      })
    );

    const failure: ObservationDeliveryFailure = {
      verificationId: changeId,
      kind: "retries_exhausted",
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      attempts: 4,
      reason: "HTTP 503 Daemon busy",
      failedAt: "2026-12-20T09:00:05.000Z",
    };

    // 1. Before any observation succeeds: must surface inconclusive (NOT waiting_for_runtime / passed)
    const preObsEv = verifier.evaluate({
      changeId,
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      origin: "external_agent",
      deliveryFailure: failure,
    });
    expect(preObsEv.status).toBe("inconclusive");
    expect(preObsEv.deliveryFailure).toEqual(failure);
    expect(preObsEv.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(preObsEv.summaryDimensions?.deliveryFailure).toEqual(failure);
    expect(
      preObsEv.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "frontend_runtime"
      )?.state
    ).toBe("inconclusive");

    // 2. When a prior clean observation exists but a subsequent round permanently failed delivery -> inconclusive
    const postPassEv = verifier.evaluate({
      changeId,
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      origin: "external_agent",
      observation: createCleanObs(["/src/CompA.tsx"]),
      deliveryFailure: {
        ...failure,
        sequence: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
      },
    });
    expect(postPassEv.status).toBe("inconclusive");
    expect(postPassEv.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(postPassEv.deliveryFailure?.kind).toBe("retries_exhausted");

    // 3. Real regression_detected MUST remain failed (never downgraded to inconclusive by deliveryFailure)
    const regressionEv = verifier.evaluate({
      changeId,
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      origin: "external_agent",
      observation: {
        ...createCleanObs(["/src/CompA.tsx"]),
        events: [
          {
            kind: "uncaught_exception",
            fingerprint: "uncaught:boom",
            message: "Boom",
            timestamp: "2026-12-20T09:00:02.000Z",
          },
        ],
      },
      deliveryFailure: failure,
    });
    expect(regressionEv.status).toBe("regression_detected");
    expect(regressionEv.summaryDimensions?.overallVerdict).toBe("failed");
    expect(regressionEv.deliveryFailure).toEqual(failure);
  });
});
