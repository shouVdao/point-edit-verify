// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { PEV_LOC_ATTR, encodePevLoc } from "@pev/core/loc";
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

function mountLocEl(file: string, hash: string): void {
  const el = document.createElement("div");
  el.setAttribute(
    PEV_LOC_ATTR,
    encodePevLoc({
      v: 1,
      id: `${file}:div:0:10`,
      fw: "react",
      f: file,
      h: hash,
      r: [0, 10],
      fp: "jsx=div|idx=0",
    })
  );
  document.body.appendChild(el);
}

describe("P0-A strict HMR file version binding (Overlay)", () => {
  it("does NOT fabricate DOM [data-pev-loc] hash H2 when after_update marks src/App.tsx in unverifiedFiles (timestamp miss or missing timestamp)", async () => {
    const H1 = "1".repeat(64);
    const H2 = "2".repeat(64);
    // Simulate browser DOM already rendered at H2 (from ts=200)
    mountLocEl("src/App.tsx", H2);

    const pending: PendingExternalVerificationSession[] = [];
    const observed: RuntimeObservation[] = [];

    const fetchMock: FetchLike = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string" && init.body.length > 0
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;

      if (url === "/__pev/api/session/bootstrap") {
        const res: SessionBootstrapResponse = {
          ok: true,
          csrfToken: "csrf-p0a",
          projectId: "proj-p0a",
          viteOrigin: TEST_ORIGIN,
        };
        return jsonResponse(res);
      }
      if (url === "/__pev/api/tabs/heartbeat") {
        const res: TabHeartbeatResponse = {
          ok: true,
          connectedTabIds: [String(body?.tabId ?? "")],
          pendingExternalSessions: pending.map((s) => ({ ...s })),
        };
        return jsonResponse(res);
      }
      if (url === "/__pev/api/journal") {
        return jsonResponse({ ok: true, entries: [] });
      }
      if (url.startsWith("/__pev/api/tabs/") && method === "DELETE") {
        return jsonResponse({ ok: true, removed: true, connectedTabIds: [] });
      }
      if (url === "/__pev/api/verify/baseline") {
        const baseline = body as RuntimeBaseline;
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
        observed.push(obs);
        return jsonResponse({
          ok: true,
          accepted: true,
          evidence: {
            changeId: String(body?.changeId ?? ""),
            status: "checks_passed",
            tabId: obs.tabId,
            documentId: obs.documentId,
            newErrors: [],
            suspectedLayoutAnomalies: [],
            crossedFullReload: obs.crossedFullReload,
            summary: "OK",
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

    pending.push({
      verificationId: "ext_p0a_overlay",
      watchedFiles: ["src/App.tsx"],
      tabId: app.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await app.syncHeartbeatNow();
    await flushMicrotasks();

    // 1. Unmatched timestamp update (e.g. ts=100 after ts=200/H2 broadcast) marks unverifiedFiles
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: ["/src/App.tsx"],
          unverifiedFiles: ["src/App.tsx"],
        } as HmrBridgeEvent,
      })
    );
    await flushMicrotasks();

    expect(observed).toHaveLength(1);
    expect(observed[0]?.appliedFileHashes).toBeUndefined();

    // 2. Runtime error flush following an unverified round must also NOT fabricate H2 from DOM
    window.dispatchEvent(
      new ErrorEvent("error", { message: "boom after unverified update" })
    );
    await new Promise((r) => setTimeout(r, 60));
    await flushMicrotasks();
    expect(observed.length).toBeGreaterThanOrEqual(2);
    expect(observed[1]?.appliedFileHashes).toBeUndefined();

    // 3. Exact timestamp match carrying H1 still passes H1 through verbatim
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: ["/src/App.tsx"],
          fileHashes: { "src/App.tsx": H1 },
        } satisfies HmrBridgeEvent,
      })
    );
    await flushMicrotasks();

    const exactObs = observed[observed.length - 1];
    expect(exactObs?.appliedFileHashes).toEqual({ "src/App.tsx": H1 });
  });
});
