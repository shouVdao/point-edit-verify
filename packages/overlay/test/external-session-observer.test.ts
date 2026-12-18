// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HmrBridgeEvent,
  PendingExternalVerificationSession,
  RuntimeBaseline,
  RuntimeObservation,
  SessionBootstrapResponse,
  TabHeartbeatResponse,
  VerificationEvidence,
} from "@pev/protocol";
import {
  PEV_CSRF_HEADER,
  PEV_HMR_EVENT_NAME,
  PEV_PENDING_RELOAD_STORAGE_KEY,
  PevOverlayApp,
  type FetchLike,
} from "../src/index.js";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

const SECRET_CSRF = "csrf-ext-browser-handshake-secret";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function flushMicrotasks(turns = 6): Promise<void> {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i += 1) {
    p = p.then(() => Promise.resolve());
  }
  return p;
}

function createExternalMockDaemon(options: {
  getPendingSessions: () => PendingExternalVerificationSession[];
  onBaselineUploaded?: (baseline: RuntimeBaseline) => void;
}) {
  const calls: RecordedCall[] = [];
  const fetchMock: FetchLike = vi.fn(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers && !(init.headers instanceof Headers)) {
      for (const [k, v] of Object.entries(
        init.headers as Record<string, string>
      )) {
        headers[k] = v;
      }
    }
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as unknown)
        : undefined;
    calls.push({ url, method, headers, body });

    if (url === "/__pev/api/session/bootstrap") {
      const payload: SessionBootstrapResponse = {
        ok: true,
        csrfToken: SECRET_CSRF,
        projectId: "proj_ext_test",
        viteOrigin: "http://127.0.0.1:5173",
      };
      return jsonResponse(payload);
    }

    if (url === "/__pev/api/tabs/heartbeat") {
      const req = body as { tabId: string };
      const pending = options.getPendingSessions();
      const payload: TabHeartbeatResponse = {
        ok: true,
        connectedTabIds: [req.tabId],
        ...(pending.length > 0 ? { pendingExternalSessions: pending } : {}),
      };
      return jsonResponse(payload);
    }

    if (url.startsWith("/__pev/api/tabs/") && method === "DELETE") {
      return jsonResponse({ ok: true, removed: true, connectedTabIds: [] });
    }

    if (url === "/__pev/api/journal") {
      return jsonResponse({ ok: true, entries: [] });
    }

    if (url === "/__pev/api/verify/baseline") {
      const baseline = body as RuntimeBaseline;
      options.onBaselineUploaded?.(baseline);
      const evidence: VerificationEvidence = {
        changeId: baseline.changeId,
        status: "waiting_for_runtime",
        tabId: baseline.tabId,
        documentId: baseline.documentId,
        crossedFullReload: false,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary: "Baseline captured by Overlay.",
        observedAt: new Date().toISOString(),
        browserBaseline: {
          status: "ready",
          ready: true,
          capturedAt: baseline.capturedAt,
          viewport: baseline.viewport,
          existingFingerprintCount: baseline.existingFingerprints.length,
        },
      };
      return jsonResponse({ ok: true, evidence });
    }

    if (url === "/__pev/api/verify/observe") {
      const req = body as { changeId: string; observation: RuntimeObservation };
      const evidence: VerificationEvidence = {
        changeId: req.changeId,
        status: "checks_passed",
        tabId: req.observation.tabId,
        documentId: req.observation.documentId,
        crossedFullReload: req.observation.crossedFullReload,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary: "Observed.",
        observedAt: new Date().toISOString(),
      };
      return jsonResponse({ ok: true, evidence });
    }

    return jsonResponse({ ok: false, message: `Unhandled ${url}` }, 404);
  });

  return { fetchMock, calls };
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
  window.localStorage?.clear();
});

describe("v0.3 M1.2-6: Overlay External Session Auto-Observation & Race Handling", () => {
  it("captures authentic viewport + pre-existing error fingerprints on heartbeat, filters unrelated HMR noise, and never triggers fast-path hmr_timeout", async () => {
    const origConsoleError = console.error;
    const origInnerWidth = window.innerWidth;
    const origInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", {
      value: 1366,
      configurable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      value: 768,
      configurable: true,
    });

    const pending: PendingExternalVerificationSession[] = [];
    const { fetchMock, calls } = createExternalMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) {
          hit.baselineStatus = "ready";
        }
      },
    });

    console.error = vi.fn();
    try {
      const app = new PevOverlayApp({
        win: window,
        doc: document,
        fetchImpl: fetchMock,
        heartbeatIntervalMs: 0,
        hmrTimeoutMs: 25,
      });
      cleanups.push(() => app.destroy());
      app.mount();
      await app.ready();

      // Emit pre-existing error before external verification session begins
      console.error("Pre-existing legacy warning");

      const createdAt = new Date().toISOString();
      pending.push({
        verificationId: "ext_normal_1",
        watchedFiles: ["src/features/checkout/PayButton.tsx"],
        tabId: app.tabId,
        baselineStatus: "pending_browser",
        createdAt,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      // Heartbeat pulls pending session -> automatically uploads real viewport + existingFingerprints
      await app.syncHeartbeatNow();
      await flushMicrotasks();

      const baselineCalls = calls.filter(
        (c) => c.url === "/__pev/api/verify/baseline"
      );
      expect(baselineCalls).toHaveLength(1);
      expect(baselineCalls[0]!.headers[PEV_CSRF_HEADER]).toBe(SECRET_CSRF);
      const uploadedBaseline = baselineCalls[0]!.body as RuntimeBaseline;
      expect(uploadedBaseline.changeId).toBe("ext_normal_1");
      expect(uploadedBaseline.tabId).toBe(app.tabId);
      expect(uploadedBaseline.viewport).toEqual({ width: 1366, height: 768 });
      expect(uploadedBaseline.existingFingerprints.length).toBeGreaterThanOrEqual(
        1
      );

      // Wait longer than fast-path hmrTimeoutMs (25ms) -> external session MUST NOT fire fast-path timeout!
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(
        calls.filter((c) => c.url === "/__pev/api/verify/observe")
      ).toHaveLength(0);

      // Unrelated HMR files (including same filename in other dir & nested suffix trap) MUST be ignored
      document.dispatchEvent(
        new CustomEvent(PEV_HMR_EVENT_NAME, {
          detail: {
            kind: "after_update",
            timestamp: new Date().toISOString(),
            files: [
              "/src/App.tsx?t=1",
              "/src/admin/PayButton.tsx?t=1",
              "/src/legacy/src/features/checkout/PayButton.tsx?t=1",
            ],
          } satisfies HmrBridgeEvent,
        })
      );
      await flushMicrotasks();
      expect(
        calls.filter((c) => c.url === "/__pev/api/verify/observe")
      ).toHaveLength(0);

      // Matching HMR update submits RuntimeObservation with exact appliedFiles
      document.dispatchEvent(
        new CustomEvent(PEV_HMR_EVENT_NAME, {
          detail: {
            kind: "after_update",
            timestamp: new Date().toISOString(),
            files: ["/src/features/checkout/PayButton.tsx?t=2"],
          } satisfies HmrBridgeEvent,
        })
      );
      await flushMicrotasks();

      const obsCalls = calls.filter(
        (c) => c.url === "/__pev/api/verify/observe"
      );
      expect(obsCalls).toHaveLength(1);
      const obsPayload = obsCalls[0]!.body as {
        changeId: string;
        observation: RuntimeObservation;
      };
      expect(obsPayload.changeId).toBe("ext_normal_1");
      expect(obsPayload.observation.updateApplied).toBe(true);
      expect(obsPayload.observation.appliedFiles).toEqual([
        "/src/features/checkout/PayButton.tsx?t=2",
      ]);
      // Fast-path activeChangeId was NEVER hijacked by ext_normal_1
      expect(app.runtimeObserver.activeChangeId).toBeNull();
    } finally {
      console.error = origConsoleError;
      Object.defineProperty(window, "innerWidth", {
        value: origInnerWidth,
        configurable: true,
      });
      Object.defineProperty(window, "innerHeight", {
        value: origInnerHeight,
        configurable: true,
      });
    }
  });

  it("handles HMR racing ahead of scheduled heartbeat: uploads pre-update baseline BEFORE observation and ignores pre-session HMR events", async () => {
    const origConsoleError = console.error;
    const pending: PendingExternalVerificationSession[] = [];
    const order: string[] = [];

    const { fetchMock, calls } = createExternalMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        order.push(`baseline:${baseline.changeId}`);
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) {
          hit.baselineStatus = "ready";
        }
      },
    });

    const wrappedFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/__pev/api/verify/observe" && typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { changeId: string };
        order.push(`observe:${parsed.changeId}`);
      }
      return fetchMock(input, init);
    };

    console.error = vi.fn();
    try {
      const app = new PevOverlayApp({
        win: window,
        doc: document,
        fetchImpl: wrappedFetch,
        heartbeatIntervalMs: 0,
      });
      cleanups.push(() => app.destroy());
      app.mount();
      await app.ready();

      // 1. Pre-session HMR event (happened BEFORE session creation)
      const oldEventTime = new Date(Date.now() - 5_000).toISOString();
      document.dispatchEvent(
        new CustomEvent(PEV_HMR_EVENT_NAME, {
          detail: {
            kind: "after_update",
            timestamp: oldEventTime,
            files: ["/src/features/checkout/PayButton.tsx?t=old"],
          } satisfies HmrBridgeEvent,
        })
      );
      await flushMicrotasks();

      // 2. External session opens AFTER oldEventTime, while NO heartbeat has run yet!
      const sessionCreatedAt = new Date().toISOString();
      pending.push({
        verificationId: "ext_race_1",
        watchedFiles: ["src/features/checkout/PayButton.tsx"],
        tabId: app.tabId,
        baselineStatus: "pending_browser",
        createdAt: sessionCreatedAt,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      // Confirm pre-session oldEventTime is NOT replayed when syncing without a post-creation HMR
      await app.syncHeartbeatNow();
      await flushMicrotasks();
      expect(
        calls.filter((c) => c.url === "/__pev/api/verify/observe")
      ).toHaveLength(0);

      // 3. Now open a second external session and IMMEDIATELY fire before_update -> after_update BEFORE any heartbeat!
      const race2CreatedAt = new Date().toISOString();
      pending.push({
        verificationId: "ext_race_2",
        watchedFiles: ["src/App.tsx"],
        tabId: app.tabId,
        baselineStatus: "pending_browser",
        createdAt: race2CreatedAt,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      console.error("Pre-race-2 error");
      document.dispatchEvent(
        new CustomEvent(PEV_HMR_EVENT_NAME, {
          detail: {
            kind: "before_update",
            timestamp: new Date().toISOString(),
            files: ["/src/App.tsx"],
          } satisfies HmrBridgeEvent,
        })
      );
      // Error introduced DURING update (after before_update) MUST NOT leak into pre-update baseline!
      console.error("Post-race-2 regression error");
      document.dispatchEvent(
        new CustomEvent(PEV_HMR_EVENT_NAME, {
          detail: {
            kind: "after_update",
            timestamp: new Date(Date.now() + 5).toISOString(),
            files: ["/src/App.tsx?t=race"],
          } satisfies HmrBridgeEvent,
        })
      );
      await flushMicrotasks(12);

      // Strictly serialized: baseline uploaded BEFORE observe for ext_race_2
      const baseIdx = order.indexOf("baseline:ext_race_2");
      const obsIdx = order.indexOf("observe:ext_race_2");
      expect(baseIdx).toBeGreaterThanOrEqual(0);
      expect(obsIdx).toBeGreaterThan(baseIdx);

      const race2Baseline = calls.find(
        (c) =>
          c.url === "/__pev/api/verify/baseline" &&
          (c.body as RuntimeBaseline).changeId === "ext_race_2"
      )!.body as RuntimeBaseline;
      const race2Obs = calls.find(
        (c) =>
          c.url === "/__pev/api/verify/observe" &&
          (c.body as { changeId: string }).changeId === "ext_race_2"
      )!.body as { observation: RuntimeObservation };

      // Pre-race error is in baseline, post-race error is NOT in baseline but IS in observation events!
      const postRaceEvent = race2Obs.observation.events.find((e) =>
        e.message.includes("Post-race-2 regression error")
      );
      expect(postRaceEvent).toBeDefined();
      expect(race2Baseline.existingFingerprints).not.toContain(
        postRaceEvent!.fingerprint
      );
    } finally {
      console.error = origConsoleError;
    }
  });

  it("clears resolved compile_error on clean after_update and reports debounced post-HMR runtime errors (e.g. React Fast Refresh)", async () => {
    const origConsoleError = console.error;
    const pending: PendingExternalVerificationSession[] = [];
    const { fetchMock, calls } = createExternalMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) {
          hit.baselineStatus = "ready";
        }
      },
    });

    console.error = vi.fn();
    try {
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
        verificationId: "ext_recover_1",
        watchedFiles: ["src/features/checkout/PayButton.tsx"],
        tabId: app.tabId,
        baselineStatus: "pending_browser",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
      await app.syncHeartbeatNow();
      await flushMicrotasks();

      // 1. Compile error arrives -> reported with updateApplied: false + compile_error event
      document.dispatchEvent(
        new CustomEvent(PEV_HMR_EVENT_NAME, {
          detail: {
            kind: "compile_error",
            timestamp: new Date().toISOString(),
            errorMessage: "Unexpected token in PayButton.tsx",
            files: ["src/features/checkout/PayButton.tsx"],
          } satisfies HmrBridgeEvent,
        })
      );
      await flushMicrotasks();

      const obsAfterCompileErr = calls.filter(
        (c) => c.url === "/__pev/api/verify/observe"
      );
      expect(obsAfterCompileErr).toHaveLength(1);
      const firstObs = (
        obsAfterCompileErr[0]!.body as { observation: RuntimeObservation }
      ).observation;
      expect(firstObs.updateApplied).toBe(false);
      expect(firstObs.events.some((e) => e.kind === "compile_error")).toBe(
        true
      );

      // 2. Fix compile error -> before_update + after_update excludes resolved compile_error
      document.dispatchEvent(
        new CustomEvent(PEV_HMR_EVENT_NAME, {
          detail: {
            kind: "before_update",
            timestamp: new Date().toISOString(),
            files: ["/src/features/checkout/PayButton.tsx"],
          } satisfies HmrBridgeEvent,
        })
      );
      document.dispatchEvent(
        new CustomEvent(PEV_HMR_EVENT_NAME, {
          detail: {
            kind: "after_update",
            timestamp: new Date().toISOString(),
            files: ["/src/features/checkout/PayButton.tsx?t=fixed"],
          } satisfies HmrBridgeEvent,
        })
      );
      await flushMicrotasks();

      const obsAfterFix = calls.filter(
        (c) => c.url === "/__pev/api/verify/observe"
      );
      expect(obsAfterFix).toHaveLength(2);
      const secondObs = (
        obsAfterFix[1]!.body as { observation: RuntimeObservation }
      ).observation;
      expect(secondObs.updateApplied).toBe(true);
      expect(secondObs.events.some((e) => e.kind === "compile_error")).toBe(
        false
      );

      // 3. Delayed runtime error after HMR (simulating React Fast Refresh 30ms render crash) triggers follow-up observe
      console.error("Delayed React render crash");
      await new Promise((resolve) => setTimeout(resolve, 60));
      await flushMicrotasks();

      const obsAfterAsyncErr = calls.filter(
        (c) => c.url === "/__pev/api/verify/observe"
      );
      expect(obsAfterAsyncErr).toHaveLength(3);
      const thirdObs = (
        obsAfterAsyncErr[2]!.body as { observation: RuntimeObservation }
      ).observation;
      expect(
        thirdObs.events.some((e) =>
          e.message.includes("Delayed React render crash")
        )
      ).toBe(true);
    } finally {
      console.error = origConsoleError;
    }
  });

  it("preserves tabId across full reload without firing DELETE /tabs on pagehide and submits crossedFullReload observation for external sessions", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    const { fetchMock, calls } = createExternalMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) {
          hit.baselineStatus = "ready";
        }
      },
    });

    const app1 = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app1.destroy());
    app1.mount();
    await app1.ready();

    const originalTabId = app1.tabId;
    pending.push({
      verificationId: "ext_reload_1",
      watchedFiles: ["src/main.tsx"],
      tabId: originalTabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await app1.syncHeartbeatNow();
    await flushMicrotasks();

    // Vite triggers before_full_reload followed by browser pagehide
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "before_full_reload",
          timestamp: new Date().toISOString(),
          files: ["*"],
        } satisfies HmrBridgeEvent,
      })
    );
    window.dispatchEvent(new Event("pagehide"));
    await flushMicrotasks();

    // pagehide during HMR full reload MUST NOT send DELETE /tabs/:tabId
    expect(
      calls.filter(
        (c) => c.url.startsWith("/__pev/api/tabs/") && c.method === "DELETE"
      )
    ).toHaveLength(0);

    const rawMarker = window.sessionStorage.getItem(
      PEV_PENDING_RELOAD_STORAGE_KEY
    );
    expect(rawMarker).not.toBeNull();
    expect(rawMarker).not.toContain(SECRET_CSRF);

    app1.destroy();

    // Fresh document after full reload restores same tabId + pageGeneration=2 and submits crossedFullReload: true
    const app2 = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app2.destroy());
    app2.mount();
    await app2.ready();
    await flushMicrotasks();

    expect(app2.tabId).toBe(originalTabId);
    expect(app2.runtimeObserver.pageGeneration).toBe(2);
    expect(
      window.sessionStorage.getItem(PEV_PENDING_RELOAD_STORAGE_KEY)
    ).toBeNull();

    const obsCalls = calls.filter(
      (c) =>
        c.url === "/__pev/api/verify/observe" &&
        (c.body as { changeId: string }).changeId === "ext_reload_1"
    );
    expect(obsCalls).toHaveLength(1);
    const obs = (obsCalls[0]!.body as { observation: RuntimeObservation })
      .observation;
    expect(obs.tabId).toBe(originalTabId);
    expect(obs.pageGeneration).toBe(2);
    expect(obs.crossedFullReload).toBe(true);
    expect(obs.updateApplied).toBe(true);
  });

  it("replays a full reload that races ahead of the first heartbeat using the pre-reload snapshot, baseline before observation", async () => {
    const origConsoleError = console.error;
    const pending: PendingExternalVerificationSession[] = [];
    const order: string[] = [];
    const { fetchMock, calls } = createExternalMockDaemon({
      getPendingSessions: () => pending.map((session) => ({ ...session })),
      onBaselineUploaded: (baseline) => {
        order.push(`baseline:${baseline.changeId}`);
        const hit = pending.find(
          (session) => session.verificationId === baseline.changeId
        );
        if (hit) hit.baselineStatus = "ready";
      },
    });
    const wrappedFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (
        url === "/__pev/api/verify/observe" &&
        typeof init?.body === "string"
      ) {
        const parsed = JSON.parse(init.body) as { changeId: string };
        order.push(`observe:${parsed.changeId}`);
      }
      return fetchMock(input, init);
    };

    console.error = vi.fn();
    try {
      const app1 = new PevOverlayApp({
        win: window,
        doc: document,
        fetchImpl: wrappedFetch,
        heartbeatIntervalMs: 0,
      });
      cleanups.push(() => app1.destroy());
      app1.mount();
      await app1.ready();

      const originalTabId = app1.tabId;
      const nativeViewport = {
        width: window.innerWidth,
        height: window.innerHeight,
      };
      // Pre-existing diagnostic must be captured in the pre-reload baseline.
      console.error("pre-existing full-reload-race error");

      // Session exists on the Daemon, but no heartbeat has delivered it to the tab.
      pending.push({
        verificationId: "ext_reload_race_1",
        watchedFiles: ["src/main.tsx"],
        tabId: originalTabId,
        baselineStatus: "pending_browser",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      document.dispatchEvent(
        new CustomEvent(PEV_HMR_EVENT_NAME, {
          detail: {
            kind: "before_full_reload",
            timestamp: new Date().toISOString(),
            files: ["/src/main.tsx"],
          } satisfies HmrBridgeEvent,
        })
      );
      window.dispatchEvent(new Event("pagehide"));
      await flushMicrotasks();
      expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
      app1.destroy();

      // Fresh document restores the tab via the non-sensitive reload marker,
      // discovers the session on its first heartbeat, and replays the reload.
      const app2 = new PevOverlayApp({
        win: window,
        doc: document,
        fetchImpl: wrappedFetch,
        heartbeatIntervalMs: 0,
      });
      cleanups.push(() => app2.destroy());
      app2.mount();
      await app2.ready();
      await flushMicrotasks(12);

      const baseline = calls.find(
        (call) =>
          call.url === "/__pev/api/verify/baseline" &&
          (call.body as RuntimeBaseline).changeId === "ext_reload_race_1"
      )?.body as RuntimeBaseline | undefined;
      const observationBody = calls.find(
        (call) =>
          call.url === "/__pev/api/verify/observe" &&
          (call.body as { changeId?: string }).changeId === "ext_reload_race_1"
      )?.body as { observation: RuntimeObservation } | undefined;
      expect(baseline).toBeDefined();
      expect(observationBody).toBeDefined();
      expect(baseline!.viewport).toEqual(nativeViewport);
      expect(baseline!.existingFingerprints.length).toBeGreaterThanOrEqual(1);
      expect(baseline!.documentId).not.toBe(app2.runtimeObserver.documentId);
      expect(observationBody!.observation.documentId).toBe(
        app2.runtimeObserver.documentId
      );
      expect(observationBody!.observation.pageGeneration).toBe(2);
      expect(observationBody!.observation.crossedFullReload).toBe(true);
      expect(observationBody!.observation.updateApplied).toBe(true);
      const baselineIndex = order.indexOf("baseline:ext_reload_race_1");
      const observationIndex = order.indexOf("observe:ext_reload_race_1");
      expect(baselineIndex).toBeGreaterThanOrEqual(0);
      expect(observationIndex).toBeGreaterThan(baselineIndex);
    } finally {
      console.error = origConsoleError;
    }
  });
});
