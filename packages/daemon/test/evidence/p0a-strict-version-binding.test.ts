import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256 } from "@pev/core";
import { PevDaemon } from "../../src/index.js";
import {
  captureTestBrowserBaseline,
  createM1TestHarness,
} from "../fixtures/m1-checkout-harness.js";

const TEST_URL = ["http:", "", "127.0.0.1:5173"].join("/") + "/";

const { activeDaemons, makeTempDir, cleanup } = createM1TestHarness();
afterEach(cleanup);

describe("P0-A strict HMR file version binding (Daemon verdict)", () => {
  it("marks observation without proven version hash as inconclusive (missing_version_binding), never checks_passed, and accepts exact H1 hash", async () => {
    const root = await makeTempDir("pev-p0a-daemon-");
    const srcDir = path.join(root, "src");
    await mkdir(srcDir, { recursive: true });
    const appPath = path.join(srcDir, "App.tsx");
    const v1Src = "export function App() { return <h1>v1</h1>; }\n";
    await writeFile(appPath, v1Src, "utf8");
    const h1 = sha256(v1Src);

    const daemon = new PevDaemon({
      projectRoot: root,
      externalVerifyTtlMs: 60_000,
      modes: { headlessContext: true, contractAndTestEvidence: true },
      bootScriptLoader: async () => "// boot",
    });
    activeDaemons.push(daemon);
    await daemon.start();

    daemon.heartbeatTab({
      tabId: "tab-p0a",
      documentId: "doc-p0a",
      pageGeneration: 1,
      url: TEST_URL,
    });

    // 1. Timestamp miss / untimestamped / evicted cache -> observation carries NO appliedFileHashes
    const sUnverified = await daemon.beginExternalVerification({
      watchedFiles: ["src/App.tsx"],
    });
    captureTestBrowserBaseline(daemon, sUnverified, {
      tabId: "tab-p0a",
      documentId: "doc-p0a",
      pageGeneration: 1,
    });
    const resUnverified = daemon.observeVerification(sUnverified.verificationId, {
      tabId: "tab-p0a",
      documentId: "doc-p0a",
      pageGeneration: 1,
      observedAt: new Date().toISOString(),
      updateApplied: true,
      appliedFiles: ["/src/App.tsx"],
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 1 },
      events: [],
    });
    expect(resUnverified.status).not.toBe("checks_passed");
    expect(resUnverified.status).toBe("inconclusive");
    expect(resUnverified.fileAttribution).toBe("missing_version_binding");

    // 2. Exact timestamp match carrying H1 (matching disk v1) passes checks_passed
    const sExact = await daemon.beginExternalVerification({
      watchedFiles: ["src/App.tsx"],
    });
    captureTestBrowserBaseline(daemon, sExact, {
      tabId: "tab-p0a",
      documentId: "doc-p0a",
      pageGeneration: 1,
    });
    const resExact = daemon.observeVerification(sExact.verificationId, {
      tabId: "tab-p0a",
      documentId: "doc-p0a",
      pageGeneration: 1,
      observedAt: new Date().toISOString(),
      updateApplied: true,
      appliedFiles: ["/src/App.tsx"],
      appliedFileHashes: { "src/App.tsx": h1 },
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 1 },
      events: [],
    });
    expect(resExact.status).toBe("checks_passed");

    // 3. Re-confirming session with H2 (stale mismatch vs disk v1) stays inconclusive/superseded
    const h2 = sha256("export function App() { return <h1>v2</h1>; }\n");
    const sMismatch = await daemon.beginExternalVerification({
      watchedFiles: ["src/App.tsx"],
    });
    captureTestBrowserBaseline(daemon, sMismatch, {
      tabId: "tab-p0a",
      documentId: "doc-p0a",
      pageGeneration: 1,
    });
    const resMismatch = daemon.observeVerification(sMismatch.verificationId, {
      tabId: "tab-p0a",
      documentId: "doc-p0a",
      pageGeneration: 1,
      observedAt: new Date().toISOString(),
      updateApplied: true,
      appliedFiles: ["/src/App.tsx"],
      appliedFileHashes: { "src/App.tsx": h2 },
      crossedFullReload: false,
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 1 },
      events: [],
    });
    expect(resMismatch.status).toBe("inconclusive");
    expect(resMismatch.summaryDimensions?.evidenceLifecycle).toBe("superseded");
  });
});
