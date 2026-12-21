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
  RuntimeObservation,
  VerificationEvidence,
} from "@pev/protocol";
import { pevVitePlugin } from "@pev/vite";
import {
  cloneFullstackWorkspace,
  resolveBrowserExecutable,
} from "./fixtures/real-browser-workspace.js";

const PAY_BUTTON_REL = "src/features/checkout/PayButton.tsx";
const LOOPBACK_HOST = "127.0.0.1";

const tempDirs: string[] = [];
const daemons: PevDaemon[] = [];
const viteServers: ViteDevServer[] = [];
const browsers: Browser[] = [];
const contexts: BrowserContext[] = [];

function parseToolPayload<T>(rpcResponse: { result?: unknown; error?: unknown }): T {
  expect(rpcResponse.error).toBeUndefined();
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

describe("P1-B Real Chromium E2E: stale observation rejected with accepted:false", () => {
  it(
    "does NOT display a real browser stale observation (accepted:false, stale_sequence) as confirmed, surfaces rejection consistently across Overlay/Daemon/MCP, and recovers on next HMR round",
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

      const session = parseToolPayload<ExternalVerificationSession>(
        await mcp.callTool(
          "pev_begin_external_verify",
          { watchedFiles: [PAY_BUTTON_REL] },
          1
        )
      );
      await expect
        .poll(
          () => daemon.getVerificationEvidence(session.verificationId).browserBaseline?.ready,
          { timeout: 15_000, interval: 80 }
        )
        .toBe(true);

      let releaseRound1!: () => void;
      const round1Gate = new Promise<void>((resolve) => {
        releaseRound1 = resolve;
      });
      const capturedRound1: Array<{
        changeId: string;
        observation: RuntimeObservation;
      }> = [];

      await page.route("**/__pev/api/verify/observe", async (route) => {
        const body = route.request().postDataJSON() as {
          changeId: string;
          observation: RuntimeObservation;
        };
        capturedRound1.push(body);
        if (capturedRound1.length === 1) {
          await round1Gate;
        }
        await route.continue();
      });

      const payButtonPath = path.join(root, PAY_BUTTON_REL);
      const originalSrc = await readFile(payButtonPath, "utf8");
      const v1Src = originalSrc.replace(
        "px-4 py-2 bg-indigo-600",
        "px-7 py-2 bg-indigo-600"
      );
      await writeFile(payButtonPath, v1Src, "utf8");

      await expect
        .poll(() => capturedRound1.length, { timeout: 15_000, interval: 50 })
        .toBeGreaterThanOrEqual(1);

      const heldObs = capturedRound1[0]!.observation;
      expect(heldObs.sequence).toEqual({
        documentGeneration: 1,
        updateRound: 1,
        eventSeq: 0,
      });

      // Advance Daemon sequence watermark to (1, 1, 5) without appliedFileHashes (so Daemon
      // stays inconclusive, NOT checks_passed) before releasing the browser's stale (1, 1, 0).
      const newerResult = daemon.observeVerificationWithResult(
        session.verificationId,
        {
          tabId: heldObs.tabId,
          documentId: heldObs.documentId,
          pageGeneration: heldObs.pageGeneration,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: [`/${PAY_BUTTON_REL}`],
          crossedFullReload: false,
          sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 5 },
          events: [],
        }
      );
      expect(newerResult.accepted).toBe(true);
      expect(newerResult.evidence.status).toBe("inconclusive");

      // Release browser's held (1, 1, 0) -> REAL Daemon returns HTTP 200 accepted:false stale_sequence!
      releaseRound1();

      // Overlay Shadow DOM MUST surface the rejection alert and MUST NOT display checks_passed
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const shadow = document.querySelector("pev-overlay-root")?.shadowRoot;
              const alert = shadow?.querySelector(
                '[data-pev-alert="observation-rejected"]'
              );
              const passedBadge = shadow?.querySelector(
                '[data-pev-verification-status="checks_passed"]'
              );
              return {
                alertText: alert?.textContent ?? null,
                hasPassedBadge: passedBadge !== null,
              };
            }),
          { timeout: 15_000, interval: 100 }
        )
        .toMatchObject({
          alertText: expect.stringContaining("stale_sequence"),
          hasPassedBadge: false,
        });

      const daemonAfterStale = daemon.getVerificationEvidence(
        session.verificationId
      ) as VerificationEvidence & {
        lastObservationRejection?: { reason: string };
      };
      expect(daemonAfterStale.status).toBe("inconclusive");
      expect(daemonAfterStale.lastObservationRejection?.reason).toBe(
        "stale_sequence"
      );

      const mcpAfterStale = parseToolPayload<
        VerificationEvidence & { lastObservationRejection?: { reason: string } }
      >(
        await mcp.callTool(
          "pev_get_verification",
          { changeId: session.verificationId },
          2
        )
      );
      expect(mcpAfterStale.status).toBe("inconclusive");
      expect(mcpAfterStale.lastObservationRejection?.reason).toBe(
        "stale_sequence"
      );

      // Next real HMR edit (round 2 -> sequence (1, 2, 0) > (1, 1, 5)) recovers cleanly!
      const v2Src = originalSrc.replace(
        "px-4 py-2 bg-indigo-600",
        "px-9 py-2 bg-indigo-600"
      );
      await writeFile(payButtonPath, v2Src, "utf8");

      await expect
        .poll(
          () => {
            const ev = daemon.getVerificationEvidence(
              session.verificationId
            ) as VerificationEvidence & {
              lastObservationRejection?: { reason: string };
            };
            return {
              status: ev.status,
              rejection: ev.lastObservationRejection ?? null,
            };
          },
          { timeout: 15_000, interval: 100 }
        )
        .toEqual({
          status: "checks_passed",
          rejection: null,
        });

      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const shadow = document.querySelector("pev-overlay-root")?.shadowRoot;
              return (
                shadow?.querySelector('[data-pev-alert="observation-rejected"]') ??
                null
              );
            }),
          { timeout: 10_000, interval: 100 }
        )
        .toBeNull();
    },
    90_000
  );
});
