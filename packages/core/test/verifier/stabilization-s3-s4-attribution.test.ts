import { describe, expect, it } from "vitest";
import { ChangeVerifier } from "../../src/index.js";

describe("v0.3 Stabilization S3 & S4: Full-reload attribution and compile_error ownership", () => {
  it("S3: targeted full reload for file A must NOT mark session B as checks_passed, while matching targeted reload passes", () => {
    const verifier = new ChangeVerifier();

    verifier.captureBaseline({
      changeId: "ext-s3-a",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-19T10:00:00.000Z",
      expectedFiles: ["src/A.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });
    verifier.captureBaseline({
      changeId: "ext-s3-b",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-19T10:00:00.000Z",
      expectedFiles: ["src/B.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });

    const reloadObsForA = {
      tabId: "tab-1",
      documentId: "doc-2",
      pageGeneration: 2,
      observedAt: "2026-12-19T10:00:02.000Z",
      updateApplied: true,
      appliedFiles: ["/src/A.tsx"],
      crossedFullReload: true,
      events: [],
    };

    const resA = verifier.evaluate({
      changeId: "ext-s3-a",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      projectRoot: "C:\\repo\\app",
      observation: reloadObsForA,
    });
    expect(resA.status).toBe("checks_passed");
    expect(resA.crossedFullReload).toBe(true);
    expect(resA.fileAttribution).toBe("full_reload");

    const resB = verifier.evaluate({
      changeId: "ext-s3-b",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      projectRoot: "C:\\repo\\app",
      observation: reloadObsForA,
    });
    expect(resB.status).toBe("waiting_for_runtime");
    expect(resB.fileAttribution).toBe("mismatched");
    expect(resB.summaryDimensions?.overallVerdict).not.toBe("passed");
  });

  it("S3: wildcard full reload preserves page observation (and catches runtime errors) but cannot alone prove an unconfirmed target file took effect", () => {
    const verifier = new ChangeVerifier();

    verifier.captureBaseline({
      changeId: "ext-s3-wildcard",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-19T10:00:00.000Z",
      expectedFiles: ["src/B.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });

    // Clean wildcard reload without version evidence cannot prove src/B.tsx took effect
    const cleanWildcard = verifier.evaluate({
      changeId: "ext-s3-wildcard",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      observation: {
        tabId: "tab-1",
        documentId: "doc-2",
        pageGeneration: 2,
        observedAt: "2026-12-19T10:00:02.000Z",
        updateApplied: true,
        appliedFiles: ["*"],
        crossedFullReload: true,
        events: [],
      },
    });
    expect(cleanWildcard.crossedFullReload).toBe(true);
    expect(cleanWildcard.status).toBe("inconclusive");
    expect(cleanWildcard.fileAttribution).toBe("full_reload_unattributed");
    expect(cleanWildcard.summaryDimensions?.overallVerdict).toBe("inconclusive");

    // Wildcard reload that DOES encounter a new runtime error still preserves page error detection
    const brokenWildcard = verifier.evaluate({
      changeId: "ext-s3-wildcard",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      observation: {
        tabId: "tab-1",
        documentId: "doc-2",
        pageGeneration: 2,
        observedAt: "2026-12-19T10:00:03.000Z",
        updateApplied: true,
        appliedFiles: ["*"],
        crossedFullReload: true,
        events: [
          {
            kind: "uncaught_exception",
            fingerprint: "uncaught:boot-crash",
            message: "Boot crash after reload",
            timestamp: "2026-12-19T10:00:03.000Z",
          },
        ],
      },
    });
    expect(brokenWildcard.crossedFullReload).toBe(true);
    expect(brokenWildcard.status).toBe("regression_detected");
    expect(brokenWildcard.newErrors).toHaveLength(1);
  });

  it("S4: explicit compile_error file attributes regression only to matching session and distinguishes unattributable page-blocking compile error", () => {
    const verifier = new ChangeVerifier();

    verifier.captureBaseline({
      changeId: "ext-s4-a",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-19T10:00:00.000Z",
      expectedFiles: ["src/A.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });
    verifier.captureBaseline({
      changeId: "ext-s4-b",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-19T10:00:00.000Z",
      expectedFiles: ["src/B.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });

    const compileErrInA = {
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      observedAt: "2026-12-19T10:00:02.000Z",
      updateApplied: false,
      appliedFiles: ["/@fs/C:/repo/app/src/A.tsx"],
      crossedFullReload: false,
      events: [
        {
          kind: "compile_error" as const,
          fingerprint: "compile:syntax-a",
          message: "Unexpected token in A.tsx",
          sourceFile: "C:/repo/app/src/A.tsx",
          timestamp: "2026-12-19T10:00:02.000Z",
        },
      ],
    };

    const evalA = verifier.evaluate({
      changeId: "ext-s4-a",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      projectRoot: "C:\\repo\\app",
      observation: compileErrInA,
    });
    expect(evalA.status).toBe("regression_detected");
    expect(evalA.compileErrorAttribution).toBe("attributed_regression");
    expect(evalA.newErrors).toHaveLength(1);
    expect(evalA.summaryDimensions?.overallVerdict).toBe("failed");

    const evalB = verifier.evaluate({
      changeId: "ext-s4-b",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      projectRoot: "C:\\repo\\app",
      observation: compileErrInA,
    });
    expect(evalB.status).toBe("waiting_for_runtime");
    expect(evalB.fileAttribution).toBe("mismatched");
    expect(evalB.compileErrorAttribution).toBe("unrelated_file");
    expect(evalB.newErrors).toEqual([]);
    expect(evalB.summaryDimensions?.overallVerdict).not.toBe("failed");

    // Unattributable compile error (no sourceFile / no appliedFiles) for external session
    // distinguishes "page blocked" from "regression introduced by this change"
    const unattributable = verifier.evaluate({
      changeId: "ext-s4-b",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      projectRoot: "C:\\repo\\app",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-19T10:00:03.000Z",
        updateApplied: false,
        crossedFullReload: false,
        events: [
          {
            kind: "compile_error",
            fingerprint: "compile:unknown-file",
            message: "Internal bundler error without file path",
            timestamp: "2026-12-19T10:00:03.000Z",
          },
        ],
      },
    });
    expect(unattributable.status).toBe("inconclusive");
    expect(unattributable.compileErrorAttribution).toBe(
      "page_blocked_unattributable"
    );
    expect(unattributable.summaryDimensions?.overallVerdict).toBe("inconclusive");
    expect(unattributable.summary.toLowerCase()).toContain("blocked");
  });
});
