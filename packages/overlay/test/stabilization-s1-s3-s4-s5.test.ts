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
  ExternalSessionObserver,
  PEV_HMR_EVENT_NAME,
  PevApiClient,
  PevOverlayApp,
  RuntimeObserver,
  type FetchLike,
} from "../src/index.js";

const TEST_ORIGIN = ["http:", "", "127.0.0.1:5173"].join("/");

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function flushMicrotasks(turns = 10): Promise<void> {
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
  window.localStorage?.clear();
});

function createControllableMockDaemon(options: {
  getPendingSessions: () => PendingExternalVerificationSession[];
  onObserve?: (
    changeId: string,
    observation: RuntimeObservation,
    attempt: number
  ) => Response | Promise<Response> | void;
  onBaselineUploaded?: (baseline: RuntimeBaseline) => void;
}) {
  const calls: RecordedCall[] = [];
  let observeAttempt = 0;

  const fetchMock: FetchLike = vi.fn(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as unknown)
        : undefined;
    calls.push({ url, method, body });

    if (url === "/__pev/api/session/bootstrap") {
      return jsonResponse({
        ok: true,
        csrfToken: "csrf-stab-secret",
        projectId: "proj-stab",
        viteOrigin: TEST_ORIGIN,
      } satisfies SessionBootstrapResponse);
    }

    if (url === "/__pev/api/tabs/heartbeat") {
      const req = body as { tabId: string };
      const pending = options.getPendingSessions();
      return jsonResponse({
        ok: true,
        connectedTabIds: [req.tabId],
        ...(pending.length > 0 ? { pendingExternalSessions: pending } : {}),
      } satisfies TabHeartbeatResponse);
    }

    if (url === "/__pev/api/journal") {
      return jsonResponse({ ok: true, entries: [] });
    }

    if (url.startsWith("/__pev/api/tabs/") && method === "DELETE") {
      return jsonResponse({ ok: true, removed: true, connectedTabIds: [] });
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
        summary: "Baseline captured.",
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
      observeAttempt += 1;
      const req = body as { changeId: string; observation: RuntimeObservation };
      if (options.onObserve) {
        const custom = await options.onObserve(
          req.changeId,
          req.observation,
          observeAttempt
        );
        if (custom instanceof Response) {
          return custom;
        }
      }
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

describe("v0.3 Stabilization S1, S3, S4, S5 (Overlay ExternalSessionObserver)", () => {
  it("S3: targeted full reload for A must only submit post-reload observation for session A and NOT unrelated ready session B", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    const { fetchMock, calls } = createControllableMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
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

    const nowIso = new Date().toISOString();
    pending.push(
      {
        verificationId: "ext_a",
        watchedFiles: ["src/A.tsx"],
        tabId: app1.tabId,
        baselineStatus: "pending_browser",
        createdAt: nowIso,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        verificationId: "ext_b",
        watchedFiles: ["src/B.tsx"],
        tabId: app1.tabId,
        baselineStatus: "pending_browser",
        createdAt: nowIso,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }
    );

    await app1.syncHeartbeatNow();
    await flushMicrotasks();

    // Targeted full reload pointing ONLY to src/A.tsx
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "before_full_reload",
          timestamp: new Date().toISOString(),
          files: ["/src/A.tsx"],
        } satisfies HmrBridgeEvent,
      })
    );
    window.dispatchEvent(new Event("pagehide"));
    await flushMicrotasks();
    app1.destroy();

    const app2 = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app2.destroy());
    app2.mount();
    await app2.ready();
    await flushMicrotasks(12);

    const obsForA = calls.filter(
      (c) =>
        c.url === "/__pev/api/verify/observe" &&
        (c.body as { changeId: string }).changeId === "ext_a"
    );
    const obsForB = calls.filter(
      (c) =>
        c.url === "/__pev/api/verify/observe" &&
        (c.body as { changeId: string }).changeId === "ext_b"
    );

    expect(obsForA).toHaveLength(1);
    const payloadA = (obsForA[0]!.body as { observation: RuntimeObservation })
      .observation;
    expect(payloadA.crossedFullReload).toBe(true);
    expect(payloadA.appliedFiles).toEqual(["/src/A.tsx"]);
    expect(payloadA.sequence).toBeDefined();

    // Unrelated session B MUST NOT receive a matching observation from A's targeted reload!
    expect(obsForB).toHaveLength(0);
  });

  it("S4: compile_error with explicit file attributes only to matching session across both bound and heartbeat-race paths and preserves sourceFile", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    const { fetchMock, calls } = createControllableMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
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

    const nowIso = new Date().toISOString();
    // 1. Bound path: both A and B are already tracked
    pending.push(
      {
        verificationId: "ext_bound_a",
        watchedFiles: ["src/A.tsx"],
        tabId: app.tabId,
        baselineStatus: "pending_browser",
        createdAt: nowIso,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        verificationId: "ext_bound_b",
        watchedFiles: ["src/B.tsx"],
        tabId: app.tabId,
        baselineStatus: "pending_browser",
        createdAt: nowIso,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }
    );
    await app.syncHeartbeatNow();
    await flushMicrotasks();

    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "compile_error",
          timestamp: new Date().toISOString(),
          id: "/src/A.tsx",
          files: ["/src/A.tsx"],
          errorMessage: "Syntax error in A.tsx",
        } satisfies HmrBridgeEvent,
      })
    );
    await flushMicrotasks();

    const boundObsA = calls.filter(
      (c) =>
        c.url === "/__pev/api/verify/observe" &&
        (c.body as { changeId: string }).changeId === "ext_bound_a"
    );
    const boundObsB = calls.filter(
      (c) =>
        c.url === "/__pev/api/verify/observe" &&
        (c.body as { changeId: string }).changeId === "ext_bound_b"
    );
    expect(boundObsA).toHaveLength(1);
    expect(boundObsB).toHaveLength(0);
    const compileEvA = (
      boundObsA[0]!.body as { observation: RuntimeObservation }
    ).observation.events.find((e) => e.kind === "compile_error");
    expect(compileEvA?.sourceFile).toBe("/src/A.tsx");

    // 2. Heartbeat-race path: new sessions C (src/C.tsx) and D (src/D.tsx) created before heartbeat discovers them
    const raceCreatedAt = new Date().toISOString();
    pending.push(
      {
        verificationId: "ext_race_c",
        watchedFiles: ["src/C.tsx"],
        tabId: app.tabId,
        baselineStatus: "pending_browser",
        createdAt: raceCreatedAt,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        verificationId: "ext_race_d",
        watchedFiles: ["src/D.tsx"],
        tabId: app.tabId,
        baselineStatus: "pending_browser",
        createdAt: raceCreatedAt,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }
    );

    // Compile error in C arrives BEFORE heartbeat sync discovers C and D
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "compile_error",
          timestamp: new Date(Date.now() + 10).toISOString(),
          id: "/src/C.tsx",
          files: ["/src/C.tsx"],
          errorMessage: "Syntax error in C.tsx",
        } satisfies HmrBridgeEvent,
      })
    );
    await flushMicrotasks();
    await app.syncHeartbeatNow();
    await flushMicrotasks();

    const raceObsC = calls.filter(
      (c) =>
        c.url === "/__pev/api/verify/observe" &&
        (c.body as { changeId: string }).changeId === "ext_race_c"
    );
    const raceObsD = calls.filter(
      (c) =>
        c.url === "/__pev/api/verify/observe" &&
        (c.body as { changeId: string }).changeId === "ext_race_d"
    );
    expect(raceObsC).toHaveLength(1);
    expect(raceObsD).toHaveLength(0);
  });

  it("S5 + S1: retries failed initial observation with the same frozen snapshot & monotonic sequence without re-capturing baseline, and marks permanent failure after retry cap", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    let shouldFailObserve = true;
    const submittedObservations: RuntimeObservation[] = [];
    const submittedBaselines: RuntimeBaseline[] = [];

    const { fetchMock } = createControllableMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        submittedBaselines.push(baseline);
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: (_changeId, observation) => {
        submittedObservations.push(observation);
        if (shouldFailObserve) {
          return jsonResponse({ ok: false, error: "Temporary 503" }, 503);
        }
        return undefined;
      },
    });

    const apiClient = new PevApiClient({ fetchImpl: fetchMock });
    await apiClient.bootstrap();
    const runtimeObserver = new RuntimeObserver({ win: window, doc: document });
    runtimeObserver.start();
    cleanups.push(() => runtimeObserver.destroy());

    const observer = new ExternalSessionObserver({
      apiClient,
      runtimeObserver,
      runtimeErrorDebounceMs: 0,
      maxDeliveryRetries: 3,
    });
    cleanups.push(() => observer.dispose());

    const createdAt = new Date().toISOString();
    pending.push({
      verificationId: "ext_s5_retry",
      watchedFiles: ["src/Widget.tsx"],
      tabId: runtimeObserver.tabId,
      baselineStatus: "pending_browser",
      createdAt,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await observer.syncFromHeartbeat(pending);
    expect(submittedBaselines).toHaveLength(1);

    // Matching after_update arrives, first delivery attempt fails with 503
    const snap = runtimeObserver.captureSnapshot(["/src/Widget.tsx"]);
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Widget.tsx?t=1"],
      },
      snap
    );
    await flushMicrotasks();

    expect(submittedObservations).toHaveLength(1);
    const firstSent = submittedObservations[0]!;
    expect(firstSent.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 1,
      eventSeq: 0,
    });

    // Transport recovers -> next heartbeat MUST retry the exact same frozen snapshot & sequence
    shouldFailObserve = false;
    await observer.syncFromHeartbeat(pending);
    await flushMicrotasks();

    expect(submittedObservations).toHaveLength(2);
    expect(submittedObservations[1]).toEqual(firstSent);
    expect(submittedBaselines).toHaveLength(1); // Did NOT recapture baseline!

    // Now test permanent failure after retry cap (maxDeliveryRetries = 3)
    shouldFailObserve = true;
    const snap2 = runtimeObserver.captureSnapshot(["/src/Widget.tsx"]);
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Widget.tsx?t=2"],
      },
      snap2
    );
    await flushMicrotasks(); // attempt 1
    await observer.syncFromHeartbeat(pending); // attempt 2
    await flushMicrotasks();
    await observer.syncFromHeartbeat(pending); // attempt 3 -> hits cap -> permanent failure
    await flushMicrotasks();
    await observer.syncFromHeartbeat(pending); // attempt 4 MUST NOT happen
    await flushMicrotasks();

    // 2 from first delivery + 3 from second delivery = 5 total
    expect(submittedObservations).toHaveLength(5);
    const state = observer.getSessionDeliveryState("ext_s5_retry");
    expect(state?.pendingCount).toBe(0);
    expect(state?.permanentFailure).toBeDefined();
    expect(state?.permanentFailure?.attempts).toBe(3);
  });
});
