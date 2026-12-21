// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HmrBridgeEvent,
  PendingExternalVerificationSession,
  RuntimeBaseline,
  RuntimeObservation,
  SessionBootstrapResponse,
  TabHeartbeatResponse,
} from "@pev/protocol";
import {
  PEV_HMR_EVENT_NAME,
  PevOverlayApp,
  type FetchLike,
} from "../src/index.js";

const TEST_ORIGIN = ["http:", "", "127.0.0.1:5173"].join("/");

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function flushMicrotasks(turns = 12): Promise<void> {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i += 1) {
    p = p.then(() => Promise.resolve());
  }
  return p;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
  document.body.innerHTML = "";
  const leftovers = document.documentElement.querySelectorAll(
    "pev-crash-rescue, pev-overlay-root"
  );
  for (let i = 0; i < leftovers.length; i += 1) {
    leftovers[i]!.remove();
  }
  window.sessionStorage?.clear();
});

describe("S4 POSIX absolute compile_error sourceFile routing (Linux/macOS CI)", () => {
  it("forwards POSIX absolute compile_error paths (/tmp/.../PayButton.tsx) to matching session A while isolating unrelated session B", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    const observedBySession: Array<{
      changeId: string;
      observation: RuntimeObservation;
    }> = [];

    const fetchMock: FetchLike = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string" && init.body.length > 0
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;

      if (url === "/__pev/api/session/bootstrap") {
        return jsonResponse({
          ok: true,
          csrfToken: "csrf-posix",
          projectId: "proj-posix",
          viteOrigin: TEST_ORIGIN,
        } satisfies SessionBootstrapResponse);
      }
      if (url === "/__pev/api/tabs/heartbeat") {
        return jsonResponse({
          ok: true,
          connectedTabIds: [String(body?.tabId ?? "")],
          pendingExternalSessions: pending.map((s) => ({ ...s })),
        } satisfies TabHeartbeatResponse);
      }
      if (url === "/__pev/api/journal") {
        return jsonResponse({ ok: true, entries: [] });
      }
      if (url.startsWith("/__pev/api/tabs/") && method === "DELETE") {
        return jsonResponse({ ok: true, removed: true, connectedTabIds: [] });
      }
      if (url === "/__pev/api/verify/baseline") {
        const baseline = body as unknown as RuntimeBaseline;
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
        return jsonResponse({
          ok: true,
          evidence: {
            changeId: baseline.changeId,
            status: "waiting_for_runtime",
            tabId: baseline.tabId,
            documentId: baseline.documentId,
            crossedFullReload: false,
            newErrors: [],
            suspectedLayoutAnomalies: [],
            summary: "Baseline captured.",
            observedAt: new Date().toISOString(),
            browserBaseline: {
              status: "ready",
              ready: true,
              capturedAt: baseline.capturedAt,
              viewport: baseline.viewport,
              existingFingerprintCount: baseline.existingFingerprints.length,
            },
          },
        });
      }
      if (url === "/__pev/api/verify/observe") {
        const obs = body?.observation as RuntimeObservation;
        const changeId = String(body?.changeId ?? "");
        observedBySession.push({ changeId, observation: obs });
        return jsonResponse({
          ok: true,
          accepted: true,
          evidence: {
            changeId,
            status: "regression_detected",
            tabId: obs.tabId,
            documentId: obs.documentId,
            crossedFullReload: false,
            newErrors: obs.events,
            suspectedLayoutAnomalies: [],
            summary: "Compile error",
            observedAt: new Date().toISOString(),
          },
        });
      }
      return jsonResponse({ ok: true });
    });

    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();

    pending.push(
      {
        verificationId: "ext_posix_a",
        watchedFiles: ["src/features/checkout/PayButton.tsx"],
        tabId: app.tabId,
        baselineStatus: "pending_browser",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        verificationId: "ext_posix_b",
        watchedFiles: ["src/App.tsx"],
        tabId: app.tabId,
        baselineStatus: "pending_browser",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }
    );
    await app.syncHeartbeatNow();
    await flushMicrotasks();

    // Real Vite `vite:error` on Ubuntu/macOS emits a POSIX OS absolute path
    const posixAbsPath =
      "/tmp/pev-real-browser-abc123/src/features/checkout/PayButton.tsx";
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "compile_error",
          timestamp: new Date().toISOString(),
          id: posixAbsPath,
          files: [posixAbsPath],
          errorMessage: "Unexpected token",
        } satisfies HmrBridgeEvent,
      })
    );
    await flushMicrotasks();

    const obsA = observedBySession.filter((o) => o.changeId === "ext_posix_a");
    const obsB = observedBySession.filter((o) => o.changeId === "ext_posix_b");
    expect(obsA).toHaveLength(1);
    expect(obsB).toHaveLength(0);
    expect(
      obsA[0]!.observation.events.find((e) => e.kind === "compile_error")
        ?.sourceFile
    ).toBe(posixAbsPath);
  });
});
