import { describe, expect, it } from "vitest";
import {
  ChangeVerifier,
} from "../../src/index.js";

describe("ChangeVerifier (Per-changeId Baseline Diffing & Explicit Evidence States)", () => {
  it("detects new compile_error as regression_detected even when updateApplied is false without false-triggering on baseline compile errors", () => {
    const verifier = new ChangeVerifier();

    verifier.captureBaseline({
      changeId: "chg-compile-err",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-17T10:00:00.000Z",
      expectedFiles: ["src/Broken.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: ["compile:preexisting-error"],
    });

    // Pre-existing baseline compile_error with updateApplied: false must NOT falsely trigger
    const baselineOnly = verifier.evaluate({
      changeId: "chg-compile-err",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:01.000Z",
        updateApplied: false,
        crossedFullReload: false,
        events: [
          {
            kind: "compile_error",
            fingerprint: "compile:preexisting-error",
            message: "Pre-existing compile warning/error in another file",
            timestamp: "2026-12-17T10:00:01.000Z",
          },
        ],
      },
    });
    expect(baselineOnly.status).toBe("waiting_for_runtime");
    expect(baselineOnly.newErrors).toHaveLength(0);

    // Non-compile error while updateApplied: false still waits for runtime update
    const nonCompileOnly = verifier.evaluate({
      changeId: "chg-compile-err",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:01.200Z",
        updateApplied: false,
        crossedFullReload: false,
        events: [
          {
            kind: "console_error",
            fingerprint: "console:unrelated-before-hmr",
            message: "Unrelated console error before update applied",
            timestamp: "2026-12-17T10:00:01.200Z",
          },
        ],
      },
    });
    expect(nonCompileOnly.status).toBe("waiting_for_runtime");

    // New compile_error with updateApplied: false immediately returns regression_detected (deduplicated)
    const compileFailed = verifier.evaluate({
      changeId: "chg-compile-err",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:02.000Z",
        updateApplied: false,
        crossedFullReload: false,
        events: [
          {
            kind: "compile_error",
            fingerprint: "compile:preexisting-error",
            message: "Pre-existing compile error",
            timestamp: "2026-12-17T10:00:01.500Z",
          },
          {
            kind: "compile_error",
            fingerprint: "compile:jsx-syntax",
            message: "Unexpected token in src/Broken.tsx:12:4",
            timestamp: "2026-12-17T10:00:01.800Z",
          },
          {
            kind: "compile_error",
            fingerprint: "compile:jsx-syntax",
            message: "Duplicate syntax error",
            timestamp: "2026-12-17T10:00:01.900Z",
          },
        ],
      },
    });
    expect(compileFailed.status).toBe("regression_detected");
    expect(compileFailed.newErrors).toHaveLength(1);
    expect(compileFailed.newErrors[0]?.kind).toBe("compile_error");
    expect(compileFailed.newErrors[0]?.fingerprint).toBe("compile:jsx-syntax");
    expect(compileFailed.newErrors[0]?.message).toBe(
      "Unexpected token in src/Broken.tsx:12:4"
    );

    // Even if timedOut is true because compile error prevented HMR update, surface regression_detected
    const compileTimedOut = verifier.evaluate({
      changeId: "chg-compile-err",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:05.000Z",
        updateApplied: false,
        crossedFullReload: false,
        timedOut: true,
        events: [
          {
            kind: "compile_error",
            fingerprint: "compile:jsx-syntax",
            message: "Unexpected token in src/Broken.tsx:12:4",
            timestamp: "2026-12-17T10:00:01.800Z",
          },
        ],
      },
    });
    expect(compileTimedOut.status).toBe("regression_detected");
    expect(compileTimedOut.newErrors).toHaveLength(1);

    // Also works when no baseline was captured yet
    const noBaselineCompile = verifier.evaluate({
      changeId: "chg-compile-no-baseline",
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:06.000Z",
        updateApplied: false,
        crossedFullReload: false,
        events: [
          {
            kind: "compile_error",
            fingerprint: "compile:missing-import",
            message: "Failed to resolve import ./Missing",
            timestamp: "2026-12-17T10:00:06.000Z",
          },
        ],
      },
    });
    expect(noBaselineCompile.status).toBe("regression_detected");
    expect(noBaselineCompile.newErrors).toHaveLength(1);
  });

  it("refuses to mark checks_passed or attribute errors when appliedFiles does not overlap baseline.expectedFiles, and normalizes Vite HMR paths", () => {
    const verifier = new ChangeVerifier();

    verifier.captureBaseline({
      changeId: "chg-hmr-attr",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-17T10:00:00.000Z",
      expectedFiles: ["src/components/HeroCard.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });

    // Unrelated file HMR update must stay waiting_for_runtime and must NOT falsely pass or attribute unrelated errors
    const unrelated = verifier.evaluate({
      changeId: "chg-hmr-attr",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:01.000Z",
        updateApplied: true,
        appliedFiles: ["/src/components/UnrelatedSidebar.tsx?t=1700000"],
        crossedFullReload: false,
        events: [
          {
            kind: "console_error",
            fingerprint: "console:unrelated-sidebar",
            message: "Sidebar warning",
            timestamp: "2026-12-17T10:00:01.000Z",
          },
        ],
      },
    });
    expect(unrelated.status).toBe("waiting_for_runtime");
    expect(unrelated.newErrors).toHaveLength(0);
    expect(unrelated.summary).toContain("UnrelatedSidebar.tsx");

    // Matching Vite HMR path with leading slash + query timestamp + companion CSS passes attribution check
    const matchedLeadingSlash = verifier.evaluate({
      changeId: "chg-hmr-attr",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:02.000Z",
        updateApplied: true,
        appliedFiles: [
          "/src/index.css?t=1700001",
          "/src/components/HeroCard.tsx?t=1700001",
        ],
        crossedFullReload: false,
        events: [],
      },
    });
    expect(matchedLeadingSlash.status).toBe("checks_passed");

    // Matching Vite `/@fs/...` absolute path passes ONLY when projectRoot proves containment
    const unprovableFsWithoutRoot = verifier.evaluate({
      changeId: "chg-hmr-attr",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:02.500Z",
        updateApplied: true,
        appliedFiles: ["/@fs/C:/repo/app/src/components/HeroCard.tsx"],
        crossedFullReload: false,
        events: [],
      },
    });
    expect(unprovableFsWithoutRoot.status).toBe("inconclusive");
    expect(unprovableFsWithoutRoot.fileAttribution).toBe("unprovable_absolute_path");

    // Different project root with identical trailing path MUST NOT match!
    const otherProjectFs = verifier.evaluate({
      changeId: "chg-hmr-attr",
      connectedTabIds: ["tab-1"],
      projectRoot: "C:\\repo\\app",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:02.600Z",
        updateApplied: true,
        appliedFiles: ["/@fs/C:/repo/other-app/src/components/HeroCard.tsx"],
        crossedFullReload: false,
        events: [],
      },
    });
    expect(otherProjectFs.status).toBe("waiting_for_runtime");
    expect(otherProjectFs.fileAttribution).toBe("mismatched");

    // Same filename in different directory or nested suffix trap MUST NOT match!
    const sameFilenameDiffDir = verifier.evaluate({
      changeId: "chg-hmr-attr",
      connectedTabIds: ["tab-1"],
      projectRoot: "C:\\repo\\app",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:02.700Z",
        updateApplied: true,
        appliedFiles: [
          "/src/admin/HeroCard.tsx",
          "/src/legacy/src/components/HeroCard.tsx",
        ],
        crossedFullReload: false,
        events: [],
      },
    });
    expect(sameFilenameDiffDir.status).toBe("waiting_for_runtime");
    expect(sameFilenameDiffDir.fileAttribution).toBe("mismatched");

    // Matching `/@fs/...` strictly inside projectRoot passes with fileAttribution: "matched"
    const matchedFsPrefix = verifier.evaluate({
      changeId: "chg-hmr-attr",
      connectedTabIds: ["tab-1"],
      projectRoot: "C:\\repo\\app",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:03.000Z",
        updateApplied: true,
        appliedFiles: ["/@fs/C:/repo/app/src/components/HeroCard.tsx"],
        crossedFullReload: false,
        events: [],
      },
    });
    expect(matchedFsPrefix.status).toBe("checks_passed");
    expect(matchedFsPrefix.fileAttribution).toBe("matched");
    expect(matchedFsPrefix.summaryDimensions).toBeDefined();
    expect(matchedFsPrefix.summaryDimensions?.legacyStatus).toBe("checks_passed");
    expect(matchedFsPrefix.summaryDimensions?.overallVerdict).toBe("passed");
    expect(matchedFsPrefix.summaryDimensions?.manualReviewRequired).toBe(true);
    expect(
      matchedFsPrefix.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "frontend_runtime"
      )?.state
    ).toBe("passed");
    expect(
      matchedFsPrefix.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "external_tests"
      )?.state
    ).toBe("not_run");

    // Empty expectedFiles CANNOT prove attribution -> inconclusive (never checks_passed!)
    verifier.captureBaseline({
      changeId: "chg-empty-expected",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-17T10:00:00.000Z",
      expectedFiles: [],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });
    const emptyExpected = verifier.evaluate({
      changeId: "chg-empty-expected",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:04.000Z",
        updateApplied: true,
        appliedFiles: ["/src/Anything.tsx"],
        crossedFullReload: false,
        events: [],
      },
    });
    expect(emptyExpected.status).toBe("inconclusive");
    expect(emptyExpected.fileAttribution).toBe("no_expected_files");
    expect(emptyExpected.summaryDimensions?.overallVerdict).toBe("inconclusive");

    // External agent verification missing appliedFiles -> inconclusive (strict attribution)
    const extMissingFiles = verifier.evaluate({
      changeId: "chg-hmr-attr",
      connectedTabIds: ["tab-1"],
      origin: "external_agent",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:05.000Z",
        updateApplied: true,
        crossedFullReload: false,
        events: [],
      },
    });
    expect(extMissingFiles.status).toBe("inconclusive");
    expect(extMissingFiles.fileAttribution).toBe("unverified_missing_files");
  });

  it("preserves already-recorded terminal checks_passed and regression_detected evidence after tab heartbeat TTL expires", () => {
    const verifier = new ChangeVerifier();
    verifier.captureBaseline({
      changeId: "chg-ttl-pass",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-18T07:00:00.000Z",
      expectedFiles: ["src/features/checkout/PayButton.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });

    // Tab heartbeat expired (>30s TTL -> connectedTabIds is now []), yet observation was already recorded!
    const preservedPass = verifier.evaluate({
      changeId: "chg-ttl-pass",
      connectedTabIds: [],
      targetTabId: "tab-1",
      origin: "external_agent",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-18T07:00:02.000Z",
        updateApplied: true,
        appliedFiles: ["/src/features/checkout/PayButton.tsx?t=1"],
        crossedFullReload: false,
        events: [],
      },
    });
    expect(preservedPass.status).toBe("checks_passed");
    expect(preservedPass.fileAttribution).toBe("matched");
    expect(
      preservedPass.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "frontend_runtime"
      )?.state
    ).toBe("passed");

    // Same preservation holds for regression_detected (closing tab or TTL expiry must never hide a regression!)
    const preservedFail = verifier.evaluate({
      changeId: "chg-ttl-pass",
      connectedTabIds: [],
      targetTabId: "tab-1",
      origin: "external_agent",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-18T07:00:03.000Z",
        updateApplied: true,
        appliedFiles: ["/src/features/checkout/PayButton.tsx?t=2"],
        crossedFullReload: false,
        events: [
          {
            kind: "uncaught_exception",
            fingerprint: "uncaught:ReferenceError:foo",
            message: "foo is not defined",
            timestamp: "2026-12-18T07:00:03.000Z",
          },
        ],
      },
    });
    expect(preservedFail.status).toBe("regression_detected");
    expect(preservedFail.summaryDimensions?.overallVerdict).toBe("failed");
  });
});
