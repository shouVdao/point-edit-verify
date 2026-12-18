import { readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { PevDaemon } from "@pev/daemon";
import { DaemonMcpHttpClient } from "@pev/mcp";
import type {
  ExternalVerificationSession,
  RuntimeBaseline,
  RuntimeObservation,
} from "@pev/protocol";
import { pevVitePlugin } from "@pev/vite";
import {
  cloneFullstackWorkspace,
  resolveBrowserExecutable,
} from "./fixtures/real-browser-workspace.js";

const PAY_BUTTON_REL = "src/features/checkout/PayButton.tsx";
const PREEXISTING_ERROR = "PEV_M12_6_RACE_PREEXISTING: legacy warning";
const REGRESSION_ERROR = "PEV_M12_6_RACE_REGRESSION: error introduced by raced HMR";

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

describe("v0.3 M1.2-6: Real browser HMR-before-heartbeat race", () => {
  it(
    "buffers a real Vite HMR update received before the Overlay learns its external session, then uploads the pre-update baseline first and reports the introduced error",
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
        viewport: { width: 1180, height: 720 },
      });
      contexts.push(context);
      const page = await context.newPage();

      const browserVerifyRequests: Array<{
        pathname: string;
        body: unknown;
      }> = [];
      page.on("request", (request) => {
        if (request.method() !== "POST") return;
        const pathname = new URL(request.url()).pathname;
        if (
          pathname === "/__pev/api/verify/baseline" ||
          pathname === "/__pev/api/verify/observe"
        ) {
          browserVerifyRequests.push({
            pathname,
            body: request.postDataJSON() as unknown,
          });
        }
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
      const nativeViewport = await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      }));
      await page.evaluate(
        (message) => console.error(message),
        PREEXISTING_ERROR
      );

      // Hold the Overlay's next periodic heartbeat inside Playwright's route layer.
      // The browser will keep that heartbeat single flight and set a follow-up flag
      // when a real HMR event races ahead of the session discovery response.
      let releaseHeartbeat!: () => void;
      const heartbeatGate = new Promise<void>((resolve) => {
        releaseHeartbeat = resolve;
      });
      let heldHeartbeats = 0;
      await page.route("**/__pev/api/tabs/heartbeat", async (route) => {
        heldHeartbeats += 1;
        await heartbeatGate;
        await route.continue();
      });
      await expect
        .poll(() => heldHeartbeats, { timeout: 5_000, interval: 25 })
        .toBeGreaterThanOrEqual(1);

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
      const verificationId = session.verificationId;

      // The Overlay has NOT received this session yet (heartbeat is held), so the
      // imminent Vite HMR after_update is truly a race. The edit introduces a render
      // error; a baseline captured after this update would wrongly launder it.
      const payButtonPath = path.join(root, PAY_BUTTON_REL);
      const original = await readFile(payButtonPath, "utf8");
      const racedEdit = original
        .replace("px-4 py-2 bg-indigo-600", "px-12 py-2 bg-indigo-600")
        .replace(
          "  const handlePay = async () => {",
          `  console.error(${JSON.stringify(REGRESSION_ERROR)});\n  const handlePay = async () => {`
        );
      expect(racedEdit).not.toBe(original);
      await writeFile(payButtonPath, racedEdit, "utf8");

      // Wait for the real React Fast Refresh result in the DOM, proving the HMR
      // update reached the browser while heartbeat discovery was still held.
      await expect
        .poll(() => page.locator("#checkout-pay-btn").getAttribute("class"), {
          timeout: 15_000,
          interval: 50,
        })
        .toContain("px-12");
      expect(browserVerifyRequests).toEqual([]);
      expect(
        daemon.getVerificationEvidence(verificationId).browserBaseline?.ready
      ).toBe(false);

      // Release the held heartbeat. The buffered after_update must now be replayed
      // with the pre-update snapshot: real baseline first, then observation.
      releaseHeartbeat();
      await expect
        .poll(
          () => daemon.getVerificationEvidence(verificationId).status,
          { timeout: 15_000, interval: 100 }
        )
        .toBe("regression_detected");

      const evidence = daemon.getVerificationEvidence(verificationId);
      expect(evidence.browserBaseline).toMatchObject({
        status: "ready",
        ready: true,
        viewport: nativeViewport,
      });
      expect(evidence.newErrors[0]?.message).toContain(REGRESSION_ERROR);

      const baselineIndex = browserVerifyRequests.findIndex(
        (entry) => entry.pathname === "/__pev/api/verify/baseline"
      );
      const observationIndex = browserVerifyRequests.findIndex(
        (entry) =>
          entry.pathname === "/__pev/api/verify/observe" &&
          (entry.body as { changeId?: string }).changeId === verificationId
      );
      expect(baselineIndex).toBeGreaterThanOrEqual(0);
      expect(observationIndex).toBeGreaterThan(baselineIndex);

      const baseline = browserVerifyRequests[baselineIndex]!
        .body as RuntimeBaseline;
      const observation = (
        browserVerifyRequests[observationIndex]!.body as {
          observation: RuntimeObservation;
        }
      ).observation;
      expect(baseline.viewport).toEqual(nativeViewport);
      expect(baseline.existingFingerprints.length).toBeGreaterThanOrEqual(1);
      expect(baseline.existingFingerprints).not.toContain(
        evidence.newErrors[0]!.fingerprint
      );
      expect(observation.updateApplied).toBe(true);
      expect(
        observation.events.some((event) =>
          event.message.includes(REGRESSION_ERROR)
        )
      ).toBe(true);
      expect(
        observation.appliedFiles?.some((file) => file.includes("PayButton.tsx"))
      ).toBe(true);
      expect(daemon.getConnectedTabIds()).toEqual([session.tabId]);
    },
    90_000
  );
});
