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
import type { ExternalVerificationSession } from "@pev/protocol";
import { pevVitePlugin } from "@pev/vite";
import {
  cloneFullstackWorkspace,
  resolveBrowserExecutable,
} from "./fixtures/real-browser-workspace.js";

const PAY_BUTTON_REL = "src/features/checkout/PayButton.tsx";
const APP_REL = "src/App.tsx";
const LOOPBACK_HOST = "127.0.0.1";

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

async function startRealBrowserEnv() {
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
    server: { host: LOOPBACK_HOST, port: 0, strictPort: false },
  });
  viteServers.push(viteServer);
  await viteServer.listen();
  const vitePort = (viteServer.httpServer!.address() as AddressInfo).port;
  daemon.setVitePort(vitePort);
  const viteOrigin = `http://${LOOPBACK_HOST}:${vitePort}`;

  const browser = await chromium.launch({
    executablePath: resolveBrowserExecutable(),
    headless: true,
  });
  browsers.push(browser);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  contexts.push(context);
  const page = await context.newPage();

  await page.goto(viteOrigin, { waitUntil: "load" });
  await expect
    .poll(
      () => page.evaluate(() => document.querySelector("pev-overlay-root") !== null),
      { timeout: 15_000 }
    )
    .toBe(true);
  await expect
    .poll(() => daemon.getConnectedTabIds().length, { timeout: 15_000 })
    .toBe(1);

  const mcp = new DaemonMcpHttpClient({
    port: daemon.port!,
    mcpToken: daemon.mcpToken,
  });

  return { root, daemon, viteOrigin, page, mcp };
}

describe("v0.3 Stabilization (S1–S5): Real Chromium dual-session isolation", () => {
  it(
    "isolates bound dual sessions across HMR, compile errors (S4), and wildcard full reloads (S3)",
    async () => {
      const { root, daemon, page, mcp } = await startRealBrowserEnv();

      const sessionA = parseToolPayload<ExternalVerificationSession>(
        await mcp.callTool(
          "pev_begin_external_verify",
          { watchedFiles: [PAY_BUTTON_REL] },
          1
        )
      );
      const sessionB = parseToolPayload<ExternalVerificationSession>(
        await mcp.callTool(
          "pev_begin_external_verify",
          { watchedFiles: [APP_REL] },
          2
        )
      );

      await expect
        .poll(
          () =>
            daemon.getVerificationEvidence(sessionA.verificationId)
              .browserBaseline?.ready === true &&
            daemon.getVerificationEvidence(sessionB.verificationId)
              .browserBaseline?.ready === true,
          { timeout: 15_000, interval: 50 }
        )
        .toBe(true);

      // 1. Edit ONLY PayButton.tsx -> Session A passes; Session B stays waiting_for_runtime
      const payButtonPath = path.join(root, PAY_BUTTON_REL);
      const originalPayButton = await readFile(payButtonPath, "utf8");
      const editedPayButton = originalPayButton.replace(
        "px-4 py-2 bg-indigo-600",
        "px-9 py-2 bg-indigo-600"
      );
      expect(editedPayButton).not.toBe(originalPayButton);
      await writeFile(payButtonPath, editedPayButton, "utf8");

      await expect
        .poll(
          () => daemon.getVerificationEvidence(sessionA.verificationId).status,
          { timeout: 15_000, interval: 80 }
        )
        .toBe("checks_passed");
      expect(
        daemon.getVerificationEvidence(sessionA.verificationId).fileAttribution
      ).toBe("matched");
      expect(
        daemon.getVerificationEvidence(sessionB.verificationId).status
      ).toBe("waiting_for_runtime");

      // 2. S4: Real Vite compile error in PayButton.tsx -> Session A detects regression;
      //    Session B (watching App.tsx) is NOT falsely blamed.
      const brokenPayButton = `${editedPayButton}\nexport const brokenSyntax = (`;
      await writeFile(payButtonPath, brokenPayButton, "utf8");

      // Under heavy CPU load, Vite's client console.error may flush slightly before
      // the structured vite:error compile_error event arrives; wait for both fields.
      await expect
        .poll(
          () => {
            const ev = daemon.getVerificationEvidence(sessionA.verificationId);
            return {
              status: ev.status,
              compileErrorAttribution: ev.compileErrorAttribution,
            };
          },
          { timeout: 15_000, interval: 80 }
        )
        .toEqual({
          status: "regression_detected",
          compileErrorAttribution: "attributed_regression",
        });
      expect(
        daemon.getVerificationEvidence(sessionB.verificationId).status
      ).toBe("waiting_for_runtime");

      // 3. Fix PayButton.tsx -> Session A recovers cleanly to checks_passed; Session B still waits
      const recoveredPayButton = editedPayButton.replace(
        "px-9 py-2 bg-indigo-600",
        "px-11 py-2 bg-indigo-600"
      );
      await writeFile(payButtonPath, recoveredPayButton, "utf8");

      await expect
        .poll(
          () => {
            const ev = daemon.getVerificationEvidence(sessionA.verificationId);
            return ev.status === "checks_passed" && ev.newErrors.length === 0;
          },
          { timeout: 15_000, interval: 80 }
        )
        .toBe(true);
      expect(
        daemon.getVerificationEvidence(sessionB.verificationId).status
      ).toBe("waiting_for_runtime");

      // 4. S3: Wildcard full reload via index.html ->
      //    Session A (already has confirmed version evidence for PayButton.tsx) stays checks_passed;
      //    Session B (never confirmed App.tsx) becomes inconclusive (full_reload_unattributed), NOT checks_passed!
      const indexHtmlPath = path.join(root, "index.html");
      const originalHtml = await readFile(indexHtmlPath, "utf8");
      const reloaded = page.waitForEvent("load", { timeout: 15_000 });
      await writeFile(
        indexHtmlPath,
        originalHtml.replace("</body>", "<!-- dual-session wildcard reload --></body>"),
        "utf8"
      );
      await reloaded;

      await expect
        .poll(
          () => {
            const evA = daemon.getVerificationEvidence(sessionA.verificationId);
            const evB = daemon.getVerificationEvidence(sessionB.verificationId);
            return (
              evA.crossedFullReload === true &&
              evA.status === "checks_passed" &&
              evB.crossedFullReload === true &&
              evB.status === "inconclusive"
            );
          },
          { timeout: 15_000, interval: 100 }
        )
        .toBe(true);

      expect(
        daemon.getVerificationEvidence(sessionA.verificationId).fileAttribution
      ).toBe("full_reload");
      expect(
        daemon.getVerificationEvidence(sessionB.verificationId).fileAttribution
      ).toBe("full_reload_unattributed");
    },
    90_000
  );

  it(
    "isolates dual sessions during HMR-before-heartbeat race and handles real browser page navigation honestly",
    async () => {
      const { root, daemon, viteOrigin, page, mcp } =
        await startRealBrowserEnv();
      const initialTabId = daemon.getConnectedTabIds()[0]!;

      // Hold Overlay heartbeats so the imminent HMR races ahead of session discovery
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

      const sessionA = parseToolPayload<ExternalVerificationSession>(
        await mcp.callTool(
          "pev_begin_external_verify",
          { watchedFiles: [PAY_BUTTON_REL] },
          1
        )
      );
      const sessionB = parseToolPayload<ExternalVerificationSession>(
        await mcp.callTool(
          "pev_begin_external_verify",
          { watchedFiles: [APP_REL] },
          2
        )
      );

      // Edit ONLY PayButton.tsx while heartbeat is held
      const payButtonPath = path.join(root, PAY_BUTTON_REL);
      const originalPayButton = await readFile(payButtonPath, "utf8");
      const racedPayButton = originalPayButton.replace(
        "px-4 py-2 bg-indigo-600",
        "px-12 py-2 bg-indigo-600"
      );
      await writeFile(payButtonPath, racedPayButton, "utf8");

      await expect
        .poll(() => page.locator("#checkout-pay-btn").getAttribute("class"), {
          timeout: 15_000,
          interval: 50,
        })
        .toContain("px-12");

      // Release heartbeat: Session A replays raced HMR -> checks_passed;
      // Session B finishes baseline handshake -> waiting_for_runtime (NOT falsely passed)
      releaseHeartbeat();

      await expect
        .poll(
          () =>
            daemon.getVerificationEvidence(sessionA.verificationId).status ===
              "checks_passed" &&
            daemon.getVerificationEvidence(sessionB.verificationId)
              .browserBaseline?.ready === true,
          { timeout: 15_000, interval: 80 }
        )
        .toBe(true);

      expect(
        daemon.getVerificationEvidence(sessionA.verificationId).fileAttribution
      ).toBe("matched");
      expect(
        daemon.getVerificationEvidence(sessionB.verificationId).status
      ).toBe("waiting_for_runtime");

      // Real browser page navigation (NOT a Vite HMR full reload):
      // Old tab unregisters on pagehide and new document boots with a fresh tabId.
      await page.goto(`${viteOrigin}/?navigated=1`, { waitUntil: "load" });
      await expect
        .poll(
          () => {
            const tabs = daemon.getConnectedTabIds();
            return tabs.length > 0 && !tabs.includes(initialTabId);
          },
          { timeout: 15_000, interval: 80 }
        )
        .toBe(true);

      // Session A keeps its confirmed terminal observation; Session B (bound to the
      // navigated-away tab before App.tsx was ever confirmed) transitions honestly to inconclusive.
      expect(
        daemon.getVerificationEvidence(sessionA.verificationId).status
      ).toBe("checks_passed");
      expect(
        daemon.getVerificationEvidence(sessionB.verificationId).status
      ).toBe("inconclusive");
    },
    90_000
  );
});
