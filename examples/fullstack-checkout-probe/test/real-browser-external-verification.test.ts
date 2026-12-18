import { readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { PevDaemon } from "@pev/daemon";
import { DaemonMcpHttpClient } from "@pev/mcp";
import type {
  ExternalVerificationSession,
  RuntimeBaseline,
  RuntimeObservation,
  VerificationEvidence,
} from "@pev/protocol";
import { pevVitePlugin } from "@pev/vite";
import {
  cloneFullstackWorkspace,
  resolveBrowserExecutable,
} from "./fixtures/real-browser-workspace.js";

const PAY_BUTTON_REL = "src/features/checkout/PayButton.tsx";
const PREEXISTING_ERROR = "PEV_M12_6_PREEXISTING: checkout legacy warning";
const REGRESSION_ERROR = "PEV_M12_6_REGRESSION: real-browser regression";

interface BrowserVerifyRequest {
  pathname: string;
  headers: Record<string, string>;
  body: unknown;
}

const tempDirs: string[] = [];
const daemons: PevDaemon[] = [];
const viteServers: ViteDevServer[] = [];
const browsers: Browser[] = [];
const contexts: BrowserContext[] = [];

function parseToolPayload<T>(rpcResponse: { result?: unknown }): T {
  const result = rpcResponse.result as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0]!.text) as T;
}

afterEach(async () => {
  while (contexts.length > 0) {
    await contexts.pop()!.close().catch(() => undefined);
  }
  while (browsers.length > 0) {
    await browsers.pop()!.close().catch(() => undefined);
  }
  while (viteServers.length > 0) {
    await viteServers.pop()!.close().catch(() => undefined);
  }
  while (daemons.length > 0) {
    await daemons.pop()!.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 80,
    });
  }
});

describe("v0.3 M1.2-6: Real browser external verification closed loop", () => {
  it(
    "uses a real Chromium browser + real Vite HMR to capture the native viewport/fingerprints, observe an edit, detect a regression, recover, and cross a full reload without forged observations",
    async () => {
      const root = await cloneFullstackWorkspace();
      tempDirs.push(root);

      const daemon = new PevDaemon({
        projectRoot: root,
        modes: { headlessContext: true, contractAndTestEvidence: true },
      });
      daemons.push(daemon);
      const reg = await daemon.start();

      const viteServer = await createServer({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [
          pevVitePlugin({
            daemonPort: reg.port,
            proxySecret: daemon.proxySecret,
          }),
          react(),
          tailwindcss(),
        ],
        server: { host: "127.0.0.1", port: 0, strictPort: false },
      });
      viteServers.push(viteServer);
      await viteServer.listen();
      const vitePort = (viteServer.httpServer!.address() as AddressInfo).port;
      daemon.setVitePort(vitePort);
      const viteOrigin = `http://127.0.0.1:${vitePort}`;

      const browser = await chromium.launch({
        executablePath: resolveBrowserExecutable(),
        headless: true,
      });
      browsers.push(browser);
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      contexts.push(context);
      const page: Page = await context.newPage();

      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));

      const browserVerifyRequests: BrowserVerifyRequest[] = [];
      page.on("request", (request) => {
        if (request.method() !== "POST") return;
        const pathname = new URL(request.url()).pathname;
        if (
          pathname !== "/__pev/api/verify/baseline" &&
          pathname !== "/__pev/api/verify/observe"
        ) {
          return;
        }
        browserVerifyRequests.push({
          pathname,
          headers: request.headers(),
          body: request.postDataJSON() as unknown,
        });
      });

      await page.goto(viteOrigin, { waitUntil: "load" });
      await expect
        .poll(() => page.evaluate(() => document.querySelector("pev-overlay-root") !== null), {
          timeout: 15_000,
        })
        .toBe(true);
      await expect
        .poll(() => daemon.getConnectedTabIds().length, { timeout: 15_000 })
        .toBe(1);
      const tabId = daemon.getConnectedTabIds()[0]!;
      const nativeViewport = await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      }));
      expect(nativeViewport.width).toBeGreaterThan(0);
      expect(nativeViewport.height).toBeGreaterThan(0);

      // A pre-existing diagnostic emitted by the real page must become part of the
      // browser-captured baseline (never the placeholder empty array).
      await page.evaluate(
        (message) => console.error(message),
        PREEXISTING_ERROR
      );

      const mcp = new DaemonMcpHttpClient({
        port: daemon.port!,
        mcpToken: daemon.mcpToken,
      });
      const session = parseToolPayload<ExternalVerificationSession>(
        await mcp.callTool(
          "pev_begin_external_verify",
          { watchedFiles: [PAY_BUTTON_REL] },
          1
        )
      );
      expect(session.tabId).toBe(tabId);
      expect(session.browserBaselineStatus).toBe("pending_browser");
      expect(session.browserBaselineReady).toBe(false);
      const verificationId = session.verificationId;

      await expect
        .poll(
          () => daemon.getVerificationEvidence(verificationId).browserBaseline?.ready,
          { timeout: 15_000, interval: 50 }
        )
        .toBe(true);

      const readyEvidence = daemon.getVerificationEvidence(verificationId);
      expect(readyEvidence.status).toBe("waiting_for_runtime");
      expect(readyEvidence.browserBaseline).toMatchObject({
        status: "ready",
        ready: true,
        viewport: nativeViewport,
      });
      expect(
        readyEvidence.browserBaseline?.existingFingerprintCount
      ).toBeGreaterThanOrEqual(1);

      const baselineRequest = browserVerifyRequests.find(
        (entry) => entry.pathname === "/__pev/api/verify/baseline"
      );
      expect(baselineRequest).toBeDefined();
      expect(baselineRequest!.headers["x-pev-csrf"]).toBeTruthy();
      const baselinePayload = baselineRequest!.body as RuntimeBaseline;
      expect(baselinePayload.tabId).toBe(tabId);
      expect(baselinePayload.viewport).toEqual(nativeViewport);
      expect(baselinePayload.existingFingerprints.length).toBeGreaterThanOrEqual(1);

      const payButtonPath = path.join(root, PAY_BUTTON_REL);
      const originalPayButton = await readFile(payButtonPath, "utf8");
      const editedPayButton = originalPayButton.replace(
        "px-4 py-2 bg-indigo-600",
        "px-8 py-2 bg-indigo-600"
      );
      expect(editedPayButton).not.toBe(originalPayButton);

      // First real edit: only Vite HMR + the browser's own Overlay can report this.
      await writeFile(payButtonPath, editedPayButton, "utf8");
      await expect
        .poll(
          () => daemon.getVerificationEvidence(verificationId).status,
          { timeout: 15_000, interval: 100 }
        )
        .toBe("checks_passed");

      const passedEvidence: VerificationEvidence =
        daemon.getVerificationEvidence(verificationId);
      expect(passedEvidence.crossedFullReload).toBe(false);
      expect(passedEvidence.fileAttribution).toBe("matched");
      expect(passedEvidence.newErrors).toEqual([]);
      expect(passedEvidence.suspectedLayoutAnomalies).toEqual([]);
      expect(passedEvidence.browserBaseline?.viewport).toEqual(nativeViewport);
      expect(await page.locator("#checkout-pay-btn").getAttribute("class")).toContain(
        "px-8"
      );

      const firstObservationRequest = browserVerifyRequests.find(
        (entry) =>
          entry.pathname === "/__pev/api/verify/observe" &&
          (entry.body as { changeId?: string }).changeId === verificationId
      );
      expect(firstObservationRequest).toBeDefined();
      const firstObservation = (
        firstObservationRequest!.body as {
          observation: RuntimeObservation;
        }
      ).observation;
      expect(firstObservation.updateApplied).toBe(true);
      expect(
        firstObservation.appliedFiles?.some((file) => file.includes("PayButton.tsx"))
      ).toBe(true);
      expect(firstObservation.tabId).toBe(tabId);

      // Second real edit: introduce a render-time console.error. React Fast Refresh
      // reports it asynchronously after HMR, so this exercises the debounced follow-up.
      const regressedPayButton = editedPayButton.replace(
        "  const handlePay = async () => {",
        `  console.error(${JSON.stringify(REGRESSION_ERROR)});\n  const handlePay = async () => {`
      );
      expect(regressedPayButton).not.toBe(editedPayButton);
      await writeFile(payButtonPath, regressedPayButton, "utf8");
      await expect
        .poll(
          () =>
            daemon
              .getVerificationEvidence(verificationId)
              .newErrors.some((event) => event.message.includes(REGRESSION_ERROR)),
          { timeout: 15_000, interval: 100 }
        )
        .toBe(true);

      const regressedEvidence = daemon.getVerificationEvidence(verificationId);
      expect(regressedEvidence.status).toBe("regression_detected");
      expect(regressedEvidence.newErrors[0]?.message).toContain(REGRESSION_ERROR);

      // Third real edit: remove the error and change the class again. The same
      // external session must recover to checks_passed without stale-round errors.
      const recoveredPayButton = regressedPayButton
        .replace(`  console.error(${JSON.stringify(REGRESSION_ERROR)});\n`, "")
        .replace("px-8 py-2 bg-indigo-600", "px-10 py-2 bg-indigo-600");
      expect(recoveredPayButton).not.toBe(regressedPayButton);
      await writeFile(payButtonPath, recoveredPayButton, "utf8");
      await expect
        .poll(
          () => {
            const evidence = daemon.getVerificationEvidence(verificationId);
            return (
              evidence.status === "checks_passed" &&
              evidence.newErrors.length === 0 &&
              evidence.crossedFullReload === false
            );
          },
          { timeout: 15_000, interval: 100 }
        )
        .toBe(true);
      expect(await page.locator("#checkout-pay-btn").getAttribute("class")).toContain(
        "px-10"
      );

      // Fourth real edit: touching index.html forces Vite to emit a full-reload.
      // The freshly booted Overlay must keep the same tabId and report crossedFullReload.
      const indexHtmlPath = path.join(root, "index.html");
      const originalHtml = await readFile(indexHtmlPath, "utf8");
      const observeBeforeReload = browserVerifyRequests.filter(
        (entry) => entry.pathname === "/__pev/api/verify/observe"
      ).length;
      const reloaded = page.waitForEvent("load", { timeout: 15_000 });
      await writeFile(
        indexHtmlPath,
        originalHtml.replace("</body>", "<!-- PEV M1.2-6 full reload --></body>"),
        "utf8"
      );
      await reloaded;
      await expect
        .poll(
          () => {
            const evidence = daemon.getVerificationEvidence(verificationId);
            return evidence.crossedFullReload === true && evidence.status === "checks_passed";
          },
          { timeout: 15_000, interval: 100 }
        )
        .toBe(true);

      const reloadEvidence = daemon.getVerificationEvidence(verificationId);
      expect(reloadEvidence.fileAttribution).toBe("full_reload");
      expect(reloadEvidence.newErrors).toEqual([]);
      expect(reloadEvidence.tabId).toBe(tabId);
      expect(reloadEvidence.browserBaseline?.viewport).toEqual(nativeViewport);
      expect(daemon.getConnectedTabIds()).toEqual([tabId]);
      expect(
        browserVerifyRequests.filter(
          (entry) => entry.pathname === "/__pev/api/verify/observe"
        ).length
      ).toBeGreaterThan(observeBeforeReload);

      // Confirm the post-reload observation really came from the new document's
      // browser Overlay (window.__PEV... is never injected; the request carries the
      // authentic cookie+CSRF-authenticated tabId and crossedFullReload flag).
      const reloadObservation = browserVerifyRequests
        .filter(
          (entry) =>
            entry.pathname === "/__pev/api/verify/observe" &&
            (entry.body as { changeId?: string }).changeId === verificationId
        )
        .map(
          (entry) =>
            (entry.body as { observation: RuntimeObservation }).observation
        )
        .find((observation) => observation.crossedFullReload === true);
      expect(reloadObservation).toBeDefined();
      expect(reloadObservation!.pageGeneration).toBeGreaterThan(1);
      expect(reloadObservation!.tabId).toBe(tabId);
      expect(pageErrors).toEqual([]);
    },
    90_000
  );
});
