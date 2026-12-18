import { describe, expect, it } from "vitest";
import { ChangeVerifier } from "../src/index.js";

describe("ChangeVerifier (Per-changeId Baseline Diffing & Explicit Evidence States)", () => {
  it("reports no_browser_connected and multiple_tabs truthfully instead of 0 errors", () => {
    const verifier = new ChangeVerifier();

    const noTab = verifier.evaluate({
      changeId: "chg-1",
      connectedTabIds: [],
    });
    expect(noTab.status).toBe("no_browser_connected");

    const multiTab = verifier.evaluate({
      changeId: "chg-1",
      connectedTabIds: ["tab-a", "tab-b"],
    });
    expect(multiTab.status).toBe("multiple_tabs");
    expect(multiTab.availableTabs).toEqual(["tab-a", "tab-b"]);
  });

  it("filters out pre-existing baseline errors and distinguishes hard errors from suspected layout anomalies", () => {
    const verifier = new ChangeVerifier();

    verifier.captureBaseline({
      changeId: "chg-2",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-17T10:00:00.000Z",
      expectedFiles: ["src/Card.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: ["console:legacy-deprecation", "layout:carousel-scroll"],
    });

    // Only pre-existing noise present -> checks_passed (with explicit manual visual note)
    const passed = verifier.evaluate({
      changeId: "chg-2",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:01.000Z",
        updateApplied: true,
        crossedFullReload: false,
        events: [
          {
            kind: "console_error",
            fingerprint: "console:legacy-deprecation",
            message: "Old deprecation warning",
            timestamp: "2026-12-17T10:00:01.000Z",
          },
          {
            kind: "suspected_layout_anomaly",
            fingerprint: "layout:carousel-scroll",
            message: "Horizontal scroll container",
            timestamp: "2026-12-17T10:00:01.000Z",
          },
        ],
      },
    });
    expect(passed.status).toBe("checks_passed");
    expect(passed.newErrors).toHaveLength(0);
    expect(passed.suspectedLayoutAnomalies).toHaveLength(0);

    // New error + new suspected layout anomaly across full reload -> regression_detected
    const regressed = verifier.evaluate({
      changeId: "chg-2",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-2",
        pageGeneration: 2,
        observedAt: "2026-12-17T10:00:02.000Z",
        updateApplied: true,
        crossedFullReload: false, // verifier detects documentId/pageGeneration shift automatically!
        events: [
          {
            kind: "console_error",
            fingerprint: "console:legacy-deprecation",
            message: "Old deprecation warning",
            timestamp: "2026-12-17T10:00:02.000Z",
          },
          {
            kind: "uncaught_exception",
            fingerprint: "uncaught:TypeError:props.item",
            message: "Cannot read properties of undefined",
            timestamp: "2026-12-17T10:00:02.000Z",
          },
          {
            kind: "suspected_layout_anomaly",
            fingerprint: "layout:overflow:card-header",
            message: "scrollWidth > clientWidth by 42px",
            timestamp: "2026-12-17T10:00:02.000Z",
          },
        ],
      },
    });

    expect(regressed.status).toBe("regression_detected");
    expect(regressed.crossedFullReload).toBe(true);
    expect(regressed.newErrors).toHaveLength(1);
    expect(regressed.newErrors[0]?.fingerprint).toBe(
      "uncaught:TypeError:props.item"
    );
    expect(regressed.suspectedLayoutAnomalies).toHaveLength(1);
    expect(regressed.suspectedLayoutAnomalies[0]?.fingerprint).toBe(
      "layout:overflow:card-header"
    );
  });

  it("reports hmr_timeout, inconclusive, and applied_unverified accurately", () => {
    const verifier = new ChangeVerifier();

    // No baseline captured -> applied_unverified
    const unverified = verifier.evaluate({
      changeId: "chg-no-baseline",
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:00.000Z",
        updateApplied: true,
        crossedFullReload: false,
        events: [],
      },
    });
    expect(unverified.status).toBe("applied_unverified");

    // Timeout
    const timedOut = verifier.evaluate({
      changeId: "chg-timeout",
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:03.000Z",
        updateApplied: false,
        crossedFullReload: false,
        timedOut: true,
        events: [],
      },
    });
    expect(timedOut.status).toBe("hmr_timeout");

    // Page unstable (navigation race)
    const unstable = verifier.evaluate({
      changeId: "chg-unstable",
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:03.000Z",
        updateApplied: true,
        crossedFullReload: false,
        pageUnstable: true,
        events: [],
      },
    });
    expect(unstable.status).toBe("inconclusive");

    // Waiting for runtime (no observation yet, or updateApplied: false)
    const waitingNoObs = verifier.evaluate({
      changeId: "chg-wait-1",
      connectedTabIds: ["tab-1"],
    });
    expect(waitingNoObs.status).toBe("waiting_for_runtime");
    expect(waitingNoObs.tabId).toBe("tab-1");

    const waitingNotApplied = verifier.evaluate({
      changeId: "chg-wait-2",
      connectedTabIds: ["tab-1"],
      targetTabId: "tab-1",
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:04.000Z",
        updateApplied: false,
        crossedFullReload: false,
        events: [],
      },
    });
    expect(waitingNotApplied.status).toBe("waiting_for_runtime");

    // Bound tab disconnected with no observation -> inconclusive
    const disconnectedTab = verifier.evaluate({
      changeId: "chg-disconnected",
      connectedTabIds: ["tab-other"],
      targetTabId: "tab-1",
    });
    expect(disconnectedTab.status).toBe("inconclusive");
  });

  it("returns inconclusive when observation originates from a different tab than resolvedTabId", () => {
    const verifier = new ChangeVerifier();

    verifier.captureBaseline({
      changeId: "chg-tab-mismatch",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-17T10:00:00.000Z",
      expectedFiles: ["src/App.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: [],
    });

    expect(verifier.getBaseline("chg-tab-mismatch")?.tabId).toBe("tab-1");

    // Even if tab-2 reports errors, they must NEVER be attributed to chg-tab-mismatch bound to tab-1
    const mismatched = verifier.evaluate({
      changeId: "chg-tab-mismatch",
      connectedTabIds: ["tab-1", "tab-2"],
      observation: {
        tabId: "tab-2",
        documentId: "doc-9",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:01.000Z",
        updateApplied: true,
        crossedFullReload: false,
        events: [
          {
            kind: "uncaught_exception",
            fingerprint: "uncaught:Tab2Boom",
            message: "Boom in tab-2",
            timestamp: "2026-12-17T10:00:01.000Z",
          },
        ],
      },
    });

    expect(mismatched.status).toBe("inconclusive");
    expect(mismatched.tabId).toBe("tab-1");
    expect(mismatched.newErrors).toHaveLength(0);
    expect(mismatched.suspectedLayoutAnomalies).toHaveLength(0);

    // Also applies when resolvedTabId comes from explicit targetTabId
    const explicitMismatch = verifier.evaluate({
      changeId: "chg-explicit-tab",
      connectedTabIds: ["tab-a", "tab-b"],
      targetTabId: "tab-a",
      observation: {
        tabId: "tab-b",
        documentId: "doc-b",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:02.000Z",
        updateApplied: false,
        crossedFullReload: false,
        timedOut: true,
        events: [],
      },
    });
    expect(explicitMismatch.status).toBe("inconclusive");
    expect(explicitMismatch.tabId).toBe("tab-a");
  });

  it("deduplicates repeated event fingerprints in newErrors and suspectedLayoutAnomalies preserving first occurrence", () => {
    const verifier = new ChangeVerifier();

    verifier.captureBaseline({
      changeId: "chg-dedup",
      tabId: "tab-1",
      documentId: "doc-1",
      pageGeneration: 1,
      capturedAt: "2026-12-17T10:00:00.000Z",
      expectedFiles: ["src/Card.tsx"],
      viewport: { width: 1280, height: 800 },
      existingFingerprints: ["console:baseline"],
    });

    const result = verifier.evaluate({
      changeId: "chg-dedup",
      connectedTabIds: ["tab-1"],
      observation: {
        tabId: "tab-1",
        documentId: "doc-1",
        pageGeneration: 1,
        observedAt: "2026-12-17T10:00:02.000Z",
        updateApplied: true,
        crossedFullReload: false,
        events: [
          {
            kind: "console_error",
            fingerprint: "console:baseline",
            message: "Ignored pre-existing",
            timestamp: "2026-12-17T10:00:01.000Z",
          },
          {
            kind: "uncaught_exception",
            fingerprint: "err:dup",
            message: "First error occurrence",
            timestamp: "2026-12-17T10:00:01.100Z",
          },
          {
            kind: "console_error",
            fingerprint: "err:dup",
            message: "Second duplicate error occurrence",
            timestamp: "2026-12-17T10:00:01.200Z",
          },
          {
            kind: "compile_error",
            fingerprint: "err:unique",
            message: "Second distinct error",
            timestamp: "2026-12-17T10:00:01.300Z",
          },
          {
            kind: "suspected_layout_anomaly",
            fingerprint: "layout:overflow",
            message: "First overflow",
            timestamp: "2026-12-17T10:00:01.400Z",
          },
          {
            kind: "suspected_layout_anomaly",
            fingerprint: "layout:overflow",
            message: "Duplicate overflow",
            timestamp: "2026-12-17T10:00:01.500Z",
          },
        ],
      },
    });

    expect(result.status).toBe("regression_detected");
    expect(result.newErrors).toHaveLength(2);
    expect(result.newErrors[0]?.message).toBe("First error occurrence");
    expect(result.newErrors[1]?.fingerprint).toBe("err:unique");
    expect(result.suspectedLayoutAnomalies).toHaveLength(1);
    expect(result.suspectedLayoutAnomalies[0]?.message).toBe("First overflow");
  });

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
});
