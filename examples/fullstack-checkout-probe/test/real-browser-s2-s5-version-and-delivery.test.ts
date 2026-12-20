import { readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { sha256 } from "@pev/core";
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

describe("v0.3 Review Follow-ups Real Chromium E2E (S2 Version Binding & S5 Agent/Overlay Visibility)", () => {
  it(
    "S2: real Overlay freezes round-1 appliedFileHashes so a delayed v1 observation arriving after v2 is saved becomes inconclusive/superseded, then recovers on round-2 v2",
    async () => {
      const { root, daemon, page, mcp } = await startRealBrowserEnv();

      // Open external verification session for PayButton.tsx and wait for real browser baseline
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

      const payButtonPath = path.join(root, PAY_BUTTON_REL);
      const originalSrc = await readFile(payButtonPath, "utf8");
      const v1Src = originalSrc.replace(
        "px-4 py-2 bg-indigo-600",
        "px-7 py-2 bg-indigo-600"
      );
      const v2Src = originalSrc.replace(
        "px-4 py-2 bg-indigo-600",
        "px-9 py-2 bg-indigo-600"
      );
      const v1Hash = sha256(v1Src);
      const v2Hash = sha256(v2Src);

      let releaseRound1!: () => void;
      const round1Gate = new Promise<void>((resolve) => {
        releaseRound1 = resolve;
      });
      let releaseRound2!: () => void;
      const round2Gate = new Promise<void>((resolve) => {
        releaseRound2 = resolve;
      });

      const observedPayloads: Array<{
        changeId: string;
        observation: RuntimeObservation;
      }> = [];

      await page.route("**/__pev/api/verify/observe", async (route) => {
        const body = route.request().postDataJSON() as {
          changeId: string;
          observation: RuntimeObservation;
        };
        observedPayloads.push(body);
        const callIndex = observedPayloads.length;
        if (callIndex === 1) {
          await round1Gate;
        } else if (callIndex === 2) {
          await round2Gate;
        }
        await route.continue();
      });

      // 1. Save v1 -> real Vite HMR updates browser DOM to px-7; round-1 observe POST is held in flight!
      await writeFile(payButtonPath, v1Src, "utf8");
      await expect
        .poll(() => page.locator("#checkout-pay-btn").getAttribute("class"), {
          timeout: 15_000,
          interval: 50,
        })
        .toContain("px-7");
      await expect
        .poll(() => observedPayloads.length, { timeout: 10_000, interval: 50 })
        .toBeGreaterThanOrEqual(1);

      // Verify the held round-1 observation froze v1's exact SHA-256 hash
      expect(
        observedPayloads[0]?.observation.appliedFileHashes?.[PAY_BUTTON_REL]
      ).toBe(v1Hash);

      // 2. While round-1 observe POST is STILL in flight, save v2 to disk!
      await writeFile(payButtonPath, v2Src, "utf8");
      await expect
        .poll(() => page.locator("#checkout-pay-btn").getAttribute("class"), {
          timeout: 15_000,
          interval: 50,
        })
        .toContain("px-9");

      // 3. Release ONLY round-1's delayed POST (round-2 stays held so we inspect exact post-v1 state).
      //    Daemon MUST NOT falsely pass v1 against live disk v2!
      releaseRound1();

      await expect
        .poll(
          () => {
            const ev = daemon.getVerificationEvidence(session.verificationId);
            return {
              status: ev.status,
              verdict: ev.summaryDimensions?.overallVerdict,
              lifecycle: ev.summaryDimensions?.evidenceLifecycle,
              drifted: ev.summaryDimensions?.driftedFiles ?? [],
            };
          },
          { timeout: 15_000, interval: 80 }
        )
        .toEqual({
          status: "inconclusive",
          verdict: "inconclusive",
          lifecycle: "superseded",
          drifted: [PAY_BUTTON_REL],
        });

      const mcpAfterDelayedV1 = parseToolPayload<VerificationEvidence>(
        await mcp.callTool(
          "pev_get_verification",
          { changeId: session.verificationId },
          2
        )
      );
      expect(mcpAfterDelayedV1.status).toBe("inconclusive");
      expect(mcpAfterDelayedV1.summaryDimensions?.overallVerdict).toBe(
        "inconclusive"
      );

      // 4. Release round-2 POST (carrying v2's exact SHA-256 hash) -> recovers cleanly to checks_passed!
      await expect
        .poll(() => observedPayloads.length, { timeout: 10_000, interval: 50 })
        .toBeGreaterThanOrEqual(2);
      expect(
        observedPayloads[1]?.observation.appliedFileHashes?.[PAY_BUTTON_REL]
      ).toBe(v2Hash);

      releaseRound2();

      await expect
        .poll(
          () => {
            const ev = daemon.getVerificationEvidence(session.verificationId);
            return {
              status: ev.status,
              frontendRuntime:
                ev.summaryDimensions?.dimensions.find(
                  (d) => d.dimension === "frontend_runtime"
                )?.state ?? null,
              lifecycle: ev.summaryDimensions?.evidenceLifecycle ?? "active",
              drifted: ev.summaryDimensions?.driftedFiles ?? [],
              verdict: ev.summaryDimensions?.overallVerdict ?? null,
            };
          },
          { timeout: 15_000, interval: 80 }
        )
        .toEqual({
          status: "checks_passed",
          frontendRuntime: "passed",
          lifecycle: "active",
          drifted: [],
          // PayButton.tsx is linked to required invariant payment.idempotency.deduct-once in feature-map.json,
          // so overallVerdict honestly stays "incomplete" (not "inconclusive"/"superseded") until tests run.
          verdict: "incomplete",
        });
    },
    90_000
  );

  it(
    "S5: real Overlay exhausts observe retries on 503, surfaces permanent deliveryFailure to MCP pev_get_verification and Overlay drawer, and clears on subsequent HMR recovery",
    async () => {
      const { root, daemon, page, mcp } = await startRealBrowserEnv();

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

      // Force /api/verify/observe to return HTTP 503 while /api/tabs/heartbeat remains healthy
      let failObserve = true;
      let observeFailureCount = 0;
      await page.route("**/__pev/api/verify/observe", async (route) => {
        if (failObserve) {
          observeFailureCount += 1;
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ ok: false, error: "Injected 503 outage" }),
          });
          return;
        }
        await route.continue();
      });

      const payButtonPath = path.join(root, PAY_BUTTON_REL);
      const originalSrc = await readFile(payButtonPath, "utf8");
      const edit1 = originalSrc.replace(
        "px-4 py-2 bg-indigo-600",
        "px-6 py-2 bg-indigo-600"
      );
      await writeFile(payButtonPath, edit1, "utf8");

      // Wait until Overlay exhausts 4 retries (initial attempt + 3 heartbeat retries) and
      // reports the permanent failure back over /api/tabs/heartbeat -> visible in MCP!
      await expect
        .poll(
          () => {
            const ev = daemon.getVerificationEvidence(session.verificationId);
            return {
              status: ev.status,
              kind: ev.deliveryFailure?.kind ?? null,
              attempts: ev.deliveryFailure?.attempts ?? 0,
              verdict: ev.summaryDimensions?.overallVerdict ?? null,
            };
          },
          { timeout: 25_000, interval: 150 }
        )
        .toEqual({
          status: "inconclusive",
          kind: "retries_exhausted",
          attempts: 4,
          verdict: "inconclusive",
        });

      expect(observeFailureCount).toBeGreaterThanOrEqual(4);

      const mcpFailedEv = parseToolPayload<VerificationEvidence>(
        await mcp.callTool(
          "pev_get_verification",
          { changeId: session.verificationId },
          2
        )
      );
      expect(mcpFailedEv.status).toBe("inconclusive");
      expect(mcpFailedEv.deliveryFailure?.kind).toBe("retries_exhausted");
      expect(mcpFailedEv.deliveryFailure?.attempts).toBe(4);
      expect(mcpFailedEv.summaryDimensions?.overallVerdict).toBe("inconclusive");
      expect(mcpFailedEv.summaryDimensions?.deliveryFailure?.kind).toBe(
        "retries_exhausted"
      );

      // Verify Overlay Shadow DOM drawer also renders the visible delivery-failure alert
      const alertText = await page.evaluate(() => {
        const host = document.querySelector("pev-overlay-root");
        const shadow = host?.shadowRoot;
        if (!shadow) return null;
        const alert = shadow.querySelector('[data-pev-alert="delivery-failure"]');
        return alert?.textContent ?? null;
      });
      expect(alertText).toBeTruthy();
      expect(alertText).toContain("retries_exhausted");
      expect(alertText).toContain(session.verificationId);

      // Restore /api/verify/observe and make a new edit -> real HMR round 2 clears deliveryFailure & passes!
      failObserve = false;
      const edit2 = originalSrc.replace(
        "px-4 py-2 bg-indigo-600",
        "px-10 py-2 bg-indigo-600"
      );
      await writeFile(payButtonPath, edit2, "utf8");

      await expect
        .poll(
          () => {
            const ev = daemon.getVerificationEvidence(session.verificationId);
            return {
              status: ev.status,
              frontendRuntime:
                ev.summaryDimensions?.dimensions.find(
                  (d) => d.dimension === "frontend_runtime"
                )?.state ?? null,
              verdict: ev.summaryDimensions?.overallVerdict ?? null,
              hasDeliveryFailure: ev.deliveryFailure !== undefined,
            };
          },
          { timeout: 15_000, interval: 100 }
        )
        .toEqual({
          status: "checks_passed",
          frontendRuntime: "passed",
          verdict: "incomplete",
          hasDeliveryFailure: false,
        });

      // Overlay drawer alert disappears cleanly after recovery
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const shadow = document.querySelector("pev-overlay-root")?.shadowRoot;
              return (
                shadow?.querySelector('[data-pev-alert="delivery-failure"]') ?? null
              );
            }),
          { timeout: 5_000, interval: 100 }
        )
        .toBeNull();
    },
    90_000
  );
});
