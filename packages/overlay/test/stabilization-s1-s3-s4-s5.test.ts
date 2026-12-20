// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangeVerifier } from "@pev/core";
import { PEV_LOC_ATTR, encodePevLoc } from "@pev/core/loc";
import type {
  HmrBridgeEvent,
  ObservationDeliveryFailure,
  ObservationSequence,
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
  collectDomLocFileHashes,
  type FetchLike,
  type TabHeartbeatRequest,
} from "../src/index.js";
import { renderVerificationSection } from "../src/overlay-drawer-sections.js";
import { OverlayState } from "../src/overlay-state.js";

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
  vi.useRealTimers();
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
    expect(state?.permanentFailure?.verificationId).toBe("ext_s5_retry");
    expect(state?.permanentFailure?.kind).toBe("retries_exhausted");
    expect(state?.permanentFailure?.attempts).toBe(3);

    const unreported = observer.getUnreportedDeliveryFailures();
    expect(unreported).toHaveLength(1);
    expect(unreported[0]?.kind).toBe("retries_exhausted");
    expect(unreported[0]?.verificationId).toBe("ext_s5_retry");
    observer.markDeliveryFailuresReported(unreported);
    expect(observer.getUnreportedDeliveryFailures()).toHaveLength(0);
    expect(observer.getActiveDeliveryFailures()).toHaveLength(1);
  });

  it("S5: prunes expired queued observations after pendingDeliveryTtlMs, marks permanentFailure, and accepts subsequent fresh rounds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T10:00:00.000Z"));

    const pending: PendingExternalVerificationSession[] = [];
    let shouldFailObserve = true;
    const submittedObservations: RuntimeObservation[] = [];

    const { fetchMock } = createControllableMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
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
      maxDeliveryRetries: 5,
      pendingDeliveryTtlMs: 1_000,
    });
    cleanups.push(() => observer.dispose());

    pending.push({
      verificationId: "ext_s5_ttl",
      watchedFiles: ["src/Widget.tsx"],
      tabId: runtimeObserver.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await observer.syncFromHeartbeat(pending);

    // Round 1 fails transiently and stays queued awaiting retry
    const snap1 = runtimeObserver.captureSnapshot(["/src/Widget.tsx"]);
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Widget.tsx?t=1"],
      },
      snap1
    );
    await flushMicrotasks();

    expect(submittedObservations).toHaveLength(1);
    expect(observer.getSessionDeliveryState("ext_s5_ttl")?.pendingCount).toBe(1);
    expect(
      observer.getSessionDeliveryState("ext_s5_ttl")?.permanentFailure
    ).toBeUndefined();

    // Advance past pendingDeliveryTtlMs (1_000ms) and recover transport
    vi.advanceTimersByTime(1_500);
    shouldFailObserve = false;
    await observer.syncFromHeartbeat(pending);
    await flushMicrotasks();

    // Expired observation MUST be pruned before drain and NEVER resent
    expect(submittedObservations).toHaveLength(1);
    const expiredState = observer.getSessionDeliveryState("ext_s5_ttl");
    expect(expiredState?.pendingCount).toBe(0);
    expect(expiredState?.permanentFailure).toBeDefined();
    expect(expiredState?.permanentFailure?.verificationId).toBe("ext_s5_ttl");
    expect(expiredState?.permanentFailure?.kind).toBe("ttl_expired");
    expect(expiredState?.permanentFailure?.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 1,
      eventSeq: 0,
    });
    expect(expiredState?.permanentFailure?.attempts).toBe(1);
    expect(observer.getUnreportedDeliveryFailures()).toHaveLength(1);

    // Fresh round 2 still delivers normally with monotonic sequence (1, 2, 0) and clears permanentFailure
    const snap2 = runtimeObserver.captureSnapshot(["/src/Widget.tsx"]);
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Widget.tsx?t=2"],
      },
      snap2
    );
    await flushMicrotasks();

    expect(submittedObservations).toHaveLength(2);
    expect(submittedObservations[1]!.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 2,
      eventSeq: 0,
    });
    expect(
      observer.getSessionDeliveryState("ext_s5_ttl")?.lastConfirmedSequence
    ).toEqual({
      documentGeneration: 1,
      updateRound: 2,
      eventSeq: 0,
    });
    expect(
      observer.getSessionDeliveryState("ext_s5_ttl")?.permanentFailure
    ).toBeUndefined();
    expect(observer.getActiveDeliveryFailures()).toHaveLength(0);
  });

  it("S5: evicts the oldest unconfirmed snapshot when maxPendingDeliveriesPerSession is exceeded and drains remaining rounds in monotonic order", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    let shouldFailObserve = true;
    const acceptedSequences: ObservationSequence[] = [];

    const { fetchMock } = createControllableMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: (_changeId, observation) => {
        if (shouldFailObserve) {
          return jsonResponse({ ok: false, error: "Temporary 503" }, 503);
        }
        if (observation.sequence) {
          acceptedSequences.push(observation.sequence);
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
      maxDeliveryRetries: 5,
      maxPendingDeliveriesPerSession: 2,
    });
    cleanups.push(() => observer.dispose());

    pending.push({
      verificationId: "ext_s5_cap",
      watchedFiles: ["src/Widget.tsx"],
      tabId: runtimeObserver.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await observer.syncFromHeartbeat(pending);

    // Enqueue 3 rounds while transport returns 503 -> queue cap=2 evicts oldest (1, 1, 0)
    for (let round = 1; round <= 3; round += 1) {
      const snap = runtimeObserver.captureSnapshot(["/src/Widget.tsx"]);
      observer.handleHmrEvent(
        {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: [`/src/Widget.tsx?t=${round}`],
        },
        snap
      );
      await flushMicrotasks();
    }

    const evictedState = observer.getSessionDeliveryState("ext_s5_cap");
    expect(evictedState?.pendingCount).toBe(2);
    expect(evictedState?.permanentFailure).toBeDefined();
    expect(evictedState?.permanentFailure?.verificationId).toBe("ext_s5_cap");
    expect(evictedState?.permanentFailure?.kind).toBe("queue_capacity_evicted");
    expect(evictedState?.permanentFailure?.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 1,
      eventSeq: 0,
    });
    expect(evictedState?.permanentFailure?.reason).toMatch(/capacity exceeded/i);
    expect(observer.getUnreportedDeliveryFailures()).toHaveLength(1);

    // Recover transport -> only (1, 2, 0) and (1, 3, 0) drain in strict monotonic order
    shouldFailObserve = false;
    await observer.syncFromHeartbeat(pending);
    await flushMicrotasks();

    expect(acceptedSequences).toEqual([
      { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
      { documentGeneration: 1, updateRound: 3, eventSeq: 0 },
    ]);
    const finalState = observer.getSessionDeliveryState("ext_s5_cap");
    expect(finalState?.pendingCount).toBe(0);
    expect(finalState?.lastConfirmedSequence).toEqual({
      documentGeneration: 1,
      updateRound: 3,
      eventSeq: 0,
    });
    expect(finalState?.permanentFailure).toBeUndefined();
    expect(observer.getActiveDeliveryFailures()).toHaveLength(0);
  });

  it("S5 + S1 combined: serializes in-flight retry behind single-flight drain and prevents late/out-of-order retried snapshots from overwriting newer regression or recovery", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    const verifier = new ChangeVerifier();

    // Stateful S1 monotonic receiver mirroring VerificationSessionStore.trySetObservation
    let highestSeq: ObservationSequence | null = null;
    let latestAcceptedObs: RuntimeObservation | null = null;
    const compareSeq = (a: ObservationSequence, b: ObservationSequence): number =>
      a.documentGeneration !== b.documentGeneration
        ? a.documentGeneration - b.documentGeneration
        : a.updateRound !== b.updateRound
          ? a.updateRound - b.updateRound
          : a.eventSeq - b.eventSeq;

    const deliverToMonotonicReceiver = (
      changeId: string,
      obs: RuntimeObservation
    ): { accepted: boolean; evidence: VerificationEvidence } => {
      if (obs.sequence && highestSeq && compareSeq(obs.sequence, highestSeq) <= 0) {
        const evidence = verifier.evaluate({
          changeId,
          connectedTabIds: [obs.tabId],
          targetTabId: obs.tabId,
          origin: "external_agent",
          observation: latestAcceptedObs!,
        });
        return { accepted: false, evidence };
      }
      if (obs.sequence) {
        highestSeq = { ...obs.sequence };
      }
      latestAcceptedObs = structuredClone(obs);
      const evidence = verifier.evaluate({
        changeId,
        connectedTabIds: [obs.tabId],
        targetTabId: obs.tabId,
        origin: "external_agent",
        observation: latestAcceptedObs,
      });
      return { accepted: true, evidence };
    };

    let releaseFirstAttempt!: (res: Response) => void;
    const firstAttemptPromise = new Promise<Response>((resolve) => {
      releaseFirstAttempt = resolve;
    });

    const wireAttempts: RuntimeObservation[] = [];
    const acceptedEvaluations: Array<{
      seq: ObservationSequence;
      status: VerificationEvidence["status"];
    }> = [];

    const { fetchMock } = createControllableMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        verifier.captureBaseline(baseline);
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: async (changeId, observation, attempt) => {
        wireAttempts.push(structuredClone(observation));
        if (attempt === 1) {
          // Hold attempt 1 in flight so an async runtime error queues while attempt 1 is pending
          return firstAttemptPromise;
        }
        const { evidence } = deliverToMonotonicReceiver(changeId, observation);
        if (observation.sequence) {
          acceptedEvaluations.push({
            seq: { ...observation.sequence },
            status: evidence.status,
          });
        }
        return jsonResponse({ ok: true, evidence });
      },
    });

    const apiClient = new PevApiClient({ fetchImpl: fetchMock });
    await apiClient.bootstrap();

    let observer!: ExternalSessionObserver;
    const runtimeObserver = new RuntimeObserver({
      win: window,
      doc: document,
      callbacks: {
        onRuntimeError: (ev) => observer.handleRuntimeError(ev),
      },
    });
    runtimeObserver.start();
    cleanups.push(() => runtimeObserver.destroy());

    observer = new ExternalSessionObserver({
      apiClient,
      runtimeObserver,
      runtimeErrorDebounceMs: 0,
      maxDeliveryRetries: 4,
    });
    cleanups.push(() => observer.dispose());

    pending.push({
      verificationId: "ext_s5_s1_combo",
      watchedFiles: ["src/Widget.tsx"],
      tabId: runtimeObserver.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await observer.syncFromHeartbeat(pending);

    // 1. Round 1 clean after_update (1, 1, 0) starts in flight and is held by network
    const snap1 = runtimeObserver.captureSnapshot(["/src/Widget.tsx"]);
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Widget.tsx?t=1"],
      },
      snap1
    );
    await flushMicrotasks();
    expect(wireAttempts).toHaveLength(1);
    expect(wireAttempts[0]!.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 1,
      eventSeq: 0,
    });

    // 2. While (1, 1, 0) is still in flight, async uncaught_exception triggers (1, 1, 1).
    //    Single-flight serialization MUST keep (1, 1, 1) queued without firing a concurrent POST!
    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "Async render boom in Widget.tsx",
        filename: "/src/Widget.tsx",
        lineno: 19,
      })
    );
    await flushMicrotasks();
    expect(wireAttempts).toHaveLength(1);
    expect(
      observer.getSessionDeliveryState("ext_s5_s1_combo")?.pendingCount
    ).toBe(2);

    // 3. Attempt 1 fails with transient 503 -> both frozen snapshots remain queued
    releaseFirstAttempt(jsonResponse({ ok: false, error: "Temporary 503" }, 503));
    await flushMicrotasks();
    expect(
      observer.getSessionDeliveryState("ext_s5_s1_combo")?.pendingCount
    ).toBe(2);

    // 4. Transport recovers -> heartbeat retries exact frozen (1, 1, 0) then drains (1, 1, 1)
    await observer.syncFromHeartbeat(pending);
    await flushMicrotasks();

    expect(wireAttempts).toHaveLength(3);
    expect(wireAttempts[1]).toEqual(wireAttempts[0]); // Frozen snapshot preserved across retry
    expect(wireAttempts[2]!.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 1,
      eventSeq: 1,
    });
    expect(acceptedEvaluations).toEqual([
      {
        seq: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
        status: "checks_passed",
      },
      {
        seq: { documentGeneration: 1, updateRound: 1, eventSeq: 1 },
        status: "regression_detected",
      },
    ]);

    // 5. Out-of-order delayed network duplicate of clean (1, 1, 0) arrives AFTER (1, 1, 1):
    //    S1 monotonic guard MUST reject it so regression_detected is NOT overwritten!
    const delayedStaleClean = deliverToMonotonicReceiver(
      "ext_s5_s1_combo",
      wireAttempts[0]!
    );
    expect(delayedStaleClean.accepted).toBe(false);
    expect(delayedStaleClean.evidence.status).toBe("regression_detected");

    // 6. Round 2 genuine fix (1, 2, 0) recovers cleanly, and a late retry of (1, 1, 1)
    //    arriving AFTER recovery MUST NOT overwrite checks_passed!
    const snap2 = runtimeObserver.captureSnapshot(["/src/Widget.tsx"]);
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Widget.tsx?t=2"],
      },
      snap2
    );
    await flushMicrotasks();

    expect(acceptedEvaluations[acceptedEvaluations.length - 1]).toEqual({
      seq: { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
      status: "checks_passed",
    });

    const lateOldError = deliverToMonotonicReceiver(
      "ext_s5_s1_combo",
      wireAttempts[2]!
    );
    expect(lateOldError.accepted).toBe(false);
    expect(lateOldError.evidence.status).toBe("checks_passed");
  });

  it("S2: keeps round-1 appliedFileHashes frozen at H1 across retry even after round-2 arrives with H2, and preserves round hashes on async error follow-ups", async () => {
    const H1 = "a".repeat(64);
    const H2 = "b".repeat(64);
    const pending: PendingExternalVerificationSession[] = [];
    let shouldFailObserve = true;
    const delivered: RuntimeObservation[] = [];

    const { fetchMock } = createControllableMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: (_changeId, observation) => {
        if (shouldFailObserve) {
          return jsonResponse({ ok: false, error: "Temporary 503" }, 503);
        }
        delivered.push(structuredClone(observation));
        return undefined;
      },
    });

    const apiClient = new PevApiClient({ fetchImpl: fetchMock });
    await apiClient.bootstrap();

    let observer!: ExternalSessionObserver;
    const runtimeObserver = new RuntimeObserver({
      win: window,
      doc: document,
      callbacks: {
        onRuntimeError: (ev) => observer.handleRuntimeError(ev),
      },
    });
    runtimeObserver.start();
    cleanups.push(() => runtimeObserver.destroy());

    observer = new ExternalSessionObserver({
      apiClient,
      runtimeObserver,
      runtimeErrorDebounceMs: 0,
      maxDeliveryRetries: 5,
    });
    cleanups.push(() => observer.dispose());

    pending.push({
      verificationId: "ext_s2_frozen",
      watchedFiles: ["src/Widget.tsx"],
      tabId: runtimeObserver.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await observer.syncFromHeartbeat(pending);

    // Render DOM at H1 and fire round 1 (transiently fails with 503)
    const widgetEl = document.createElement("button");
    widgetEl.setAttribute(
      PEV_LOC_ATTR,
      encodePevLoc({
        v: 1,
        id: "src/Widget.tsx:button:0:20",
        fw: "react",
        f: "src/Widget.tsx",
        h: H1,
        r: [0, 20],
        fp: "jsx=button|idx=0",
      })
    );
    document.body.appendChild(widgetEl);

    const mutableRound1Hashes: Record<string, string> = {
      "src/Widget.tsx": H1.toUpperCase(),
    };
    const snap1 = runtimeObserver.captureSnapshot(["/src/Widget.tsx"]);
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Widget.tsx?t=1"],
        fileHashes: mutableRound1Hashes,
      },
      snap1
    );
    await flushMicrotasks();

    // Mutate caller object AND update DOM to H2 AND enqueue round 2 with H2 while round 1 is queued
    mutableRound1Hashes["src/Widget.tsx"] = H2;
    widgetEl.setAttribute(
      PEV_LOC_ATTR,
      encodePevLoc({
        v: 1,
        id: "src/Widget.tsx:button:0:20",
        fw: "react",
        f: "src/Widget.tsx",
        h: H2,
        r: [0, 20],
        fp: "jsx=button|idx=0",
      })
    );
    const snap2 = runtimeObserver.captureSnapshot(["/src/Widget.tsx"]);
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Widget.tsx?t=2"],
        fileHashes: { "src/Widget.tsx": H2 },
      },
      snap2
    );
    await flushMicrotasks();

    // Recover transport -> round 1 MUST still carry frozen H1, round 2 carries H2
    shouldFailObserve = false;
    await observer.syncFromHeartbeat(pending);
    await flushMicrotasks();

    expect(delivered).toHaveLength(2);
    expect(delivered[0]!.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 1,
      eventSeq: 0,
    });
    expect(delivered[0]!.appliedFileHashes).toEqual({
      "src/Widget.tsx": H1,
    });
    expect(delivered[1]!.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 2,
      eventSeq: 0,
    });
    expect(delivered[1]!.appliedFileHashes).toEqual({
      "src/Widget.tsx": H2,
    });

    // Async runtime error follow-up in round 2 MUST preserve H2 even if DOM disappears
    document.body.innerHTML = "";
    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "Post-round-2 async error",
        filename: "/src/Widget.tsx",
        lineno: 42,
      })
    );
    await flushMicrotasks();

    expect(delivered).toHaveLength(3);
    expect(delivered[2]!.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 2,
      eventSeq: 1,
    });
    expect(delivered[2]!.appliedFileHashes).toEqual({
      "src/Widget.tsx": H2,
    });
  });

  it("S2 + S3: pure-browser [data-pev-loc] fallback populates only exact matched files, rejects mixed hashes, takes post-reload precedence on targeted reloads, and NEVER populates arbitrary hashes on wildcard '*' reloads", async () => {
    const H_A_PRE = "1".repeat(64);
    const H_A_POST = "2".repeat(64);
    const H_B = "3".repeat(64);
    const H_SUFFIX_TRAP = "4".repeat(64);
    const H_MIXED_1 = "5".repeat(64);
    const H_MIXED_2 = "6".repeat(64);

    const mountLocEl = (file: string, hash: string, idx = 0): HTMLElement => {
      const el = document.createElement("div");
      el.setAttribute(
        PEV_LOC_ATTR,
        encodePevLoc({
          v: 1,
          id: `${file}:div:${idx}:${idx + 10}`,
          fw: "react",
          f: file,
          h: hash,
          r: [idx, idx + 10],
          fp: `jsx=div|idx=${idx}`,
        })
      );
      document.body.appendChild(el);
      return el;
    };

    // 1. Direct unit checks on collectDomLocFileHashes
    mountLocEl("src/A.tsx", H_A_POST, 0);
    mountLocEl("src/nested/src/A.tsx", H_SUFFIX_TRAP, 1);
    mountLocEl("src/B.tsx", H_B, 2);
    mountLocEl("src/Mixed.tsx", H_MIXED_1, 3);
    mountLocEl("src/Mixed.tsx", H_MIXED_2, 4);

    // Exact match only: includes src/A.tsx, excludes unrelated src/B.tsx and suffix trap
    expect(collectDomLocFileHashes(document, ["/src/A.tsx?t=99"])).toEqual({
      "src/A.tsx": H_A_POST,
    });
    // Conflicting hashes for src/Mixed.tsx MUST be omitted rather than lying
    expect(collectDomLocFileHashes(document, ["src/Mixed.tsx"])).toEqual({});
    // Wildcard "*" and empty list MUST return empty map
    expect(collectDomLocFileHashes(document, ["*"])).toEqual({});
    expect(collectDomLocFileHashes(document, ["/src/A.tsx", "*"])).toEqual({});
    expect(collectDomLocFileHashes(document, [])).toEqual({});

    // 1b. buildExternalObservation DOM fallback runs ONLY on appliedFiles when updateApplied=true (never compile_error)
    const directObserver = new RuntimeObserver({ win: window, doc: document });
    const afterUpdateObs = directObserver.buildExternalObservation({
      changeId: "ext_dom_fallback",
      updateApplied: true,
      appliedFiles: ["/src/A.tsx?t=5"],
    });
    expect(afterUpdateObs.appliedFileHashes).toEqual({
      "src/A.tsx": H_A_POST,
    });
    const compileErrObs = directObserver.buildExternalObservation({
      changeId: "ext_dom_fallback",
      updateApplied: false,
      appliedFiles: ["/src/A.tsx"],
    });
    expect(compileErrObs.appliedFileHashes).toBeUndefined();

    // 2. Targeted full reload: post-reload DOM hash takes precedence over pre-reload marker hash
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

    pending.push({
      verificationId: "ext_s2_reload",
      watchedFiles: ["src/A.tsx"],
      tabId: app1.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await app1.syncHeartbeatNow();
    await flushMicrotasks();

    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "before_full_reload",
          timestamp: new Date().toISOString(),
          files: ["/src/A.tsx"],
          fileHashes: { "src/A.tsx": H_A_PRE },
        } satisfies HmrBridgeEvent,
      })
    );
    window.dispatchEvent(new Event("pagehide"));
    await flushMicrotasks();
    app1.destroy();

    // New document has fresh DOM for src/A.tsx (H_A_POST) + unrelated src/B.tsx (H_B)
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

    const targetedObsCalls = calls.filter(
      (c) =>
        c.url === "/__pev/api/verify/observe" &&
        (c.body as { changeId: string }).changeId === "ext_s2_reload"
    );
    expect(targetedObsCalls).toHaveLength(1);
    const targetedObs = (
      targetedObsCalls[0]!.body as { observation: RuntimeObservation }
    ).observation;
    expect(targetedObs.crossedFullReload).toBe(true);
    expect(targetedObs.appliedFileHashes).toEqual({
      "src/A.tsx": H_A_POST,
    });

    // 3. Wildcard "*" full reload MUST NOT attach any arbitrary DOM hashes (preserves S3 full_reload_unattributed)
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
    app2.destroy();

    pending.length = 0;
    pending.push({
      verificationId: "ext_s3_wildcard_reload",
      watchedFiles: ["src/A.tsx"],
      tabId: app2.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date(Date.now() - 5_000).toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const app3 = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app3.destroy());
    app3.mount();
    await app3.ready();
    await flushMicrotasks(12);

    const wildcardObsCalls = calls.filter(
      (c) =>
        c.url === "/__pev/api/verify/observe" &&
        (c.body as { changeId: string }).changeId === "ext_s3_wildcard_reload"
    );
    expect(wildcardObsCalls).toHaveLength(1);
    const wildcardObs = (
      wildcardObsCalls[0]!.body as { observation: RuntimeObservation }
    ).observation;
    expect(wildcardObs.crossedFullReload).toBe(true);
    expect(wildcardObs.appliedFiles).toEqual(["*"]);
    expect(wildcardObs.appliedFileHashes).toBeUndefined();
  });

  it("S5 end-to-end: OverlaySessionSync piggybacks permanent deliveryFailures onto heartbeatTab, marks reported on success, renders [data-pev-alert='delivery-failure'] even when verification is null, and clears on recovery", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    let shouldFailObserve = true;
    const { fetchMock, calls } = createControllableMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: () => {
        if (shouldFailObserve) {
          return jsonResponse({ ok: false, message: "Daemon busy 503" }, 503);
        }
        return undefined;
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

    pending.push({
      verificationId: "ext_s5_ui_sync",
      watchedFiles: ["src/Widget.tsx"],
      tabId: app.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await app.syncHeartbeatNow();
    await flushMicrotasks();

    // Attempt 1 via after_update, then 3 retries via heartbeat -> hits default cap (4)
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: ["/src/Widget.tsx?t=1"],
        } satisfies HmrBridgeEvent,
      })
    );
    await flushMicrotasks();
    await app.syncHeartbeatNow(); // attempt 2
    await flushMicrotasks();
    await app.syncHeartbeatNow(); // attempt 3
    await flushMicrotasks();
    await app.syncHeartbeatNow(); // attempt 4 -> permanentFailure -> follow-up heartbeat reports it
    await flushMicrotasks(16);

    // 1. Daemon received deliveryFailures on the Cookie+CSRF heartbeat channel
    const heartbeatsWithFailures = calls.filter(
      (c) =>
        c.url === "/__pev/api/tabs/heartbeat" &&
        Array.isArray((c.body as TabHeartbeatRequest).deliveryFailures)
    );
    expect(heartbeatsWithFailures).toHaveLength(1);
    const reportedFailures = (
      heartbeatsWithFailures[0]!.body as TabHeartbeatRequest
    ).deliveryFailures!;
    expect(reportedFailures).toHaveLength(1);
    expect(reportedFailures[0]).toMatchObject({
      verificationId: "ext_s5_ui_sync",
      kind: "retries_exhausted",
      sequence: { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      attempts: 4,
    });
    expect(reportedFailures[0]!.reason).toContain("Daemon busy 503");

    // 2. Subsequent heartbeat MUST NOT re-send already-reported failure
    await app.syncHeartbeatNow();
    await flushMicrotasks();
    const heartbeatsWithFailuresAfter = calls.filter(
      (c) =>
        c.url === "/__pev/api/tabs/heartbeat" &&
        (c.body as TabHeartbeatRequest).deliveryFailures !== undefined
    );
    expect(heartbeatsWithFailuresAfter).toHaveLength(1);

    // 3. Overlay drawer renders [data-pev-alert="delivery-failure"] even though fast-path verification is null
    expect(app.getVerification()).toBeNull();
    const shadow = app.getShadowRoot()!;
    const alertEl = shadow.querySelector('[data-pev-alert="delivery-failure"]');
    expect(alertEl).not.toBeNull();
    expect(alertEl!.textContent).toContain("ext_s5_ui_sync");
    expect(alertEl!.textContent).toContain("retries_exhausted");
    expect(alertEl!.textContent).toContain("(1,1,0)");
    expect(alertEl!.textContent).toContain("4");
    expect(alertEl!.textContent).toContain("Daemon busy 503");

    // 4. Recovery via newer sequenced round (1, 2, 0) clears the permanentFailure & removes the alert
    shouldFailObserve = false;
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: ["/src/Widget.tsx?t=2"],
        } satisfies HmrBridgeEvent,
      })
    );
    await flushMicrotasks(12);

    expect(
      shadow.querySelector('[data-pev-alert="delivery-failure"]')
    ).toBeNull();
  });

  it("S5 UI: renderVerificationSection renders [data-pev-alert='delivery-failure'] for both VerificationEvidence.deliveryFailure and OverlayState.externalDeliveryFailures with deduplication", () => {
    const failure: ObservationDeliveryFailure = {
      verificationId: "ext_ui_1",
      kind: "ttl_expired",
      sequence: { documentGeneration: 2, updateRound: 3, eventSeq: 1 },
      attempts: 2,
      reason: "Pending observation expired before Daemon confirmation.",
      failedAt: "2026-12-20T10:00:00.000Z",
    };

    const noopActions = {
      commitEdit: vi.fn(),
      performUndo: vi.fn(),
      clearActivePreview: vi.fn(),
      renderDrawer: vi.fn(),
    };

    // Case 1: verification is null, externalDeliveryFailures has failure
    const stateNullVerification = new OverlayState();
    stateNullVerification.externalDeliveryFailures = [failure];
    const sectionNull = renderVerificationSection({
      doc: document,
      state: stateNullVerification,
      actions: noopActions,
    });
    const alertNull = sectionNull.querySelector(
      '[data-pev-alert="delivery-failure"]'
    );
    expect(alertNull).not.toBeNull();
    expect(alertNull!.textContent).toContain("ext_ui_1");
    expect(alertNull!.textContent).toContain("ttl_expired");
    expect(alertNull!.textContent).toContain("(2,3,1)");
    expect(alertNull!.textContent).toContain("2");
    expect(alertNull!.textContent).toContain("expired");

    // Case 2: verification.deliveryFailure present AND duplicated in externalDeliveryFailures -> deduplicated
    const stateWithVerification = new OverlayState();
    stateWithVerification.verification = {
      changeId: "ext_ui_1",
      status: "inconclusive",
      crossedFullReload: false,
      newErrors: [],
      suspectedLayoutAnomalies: [],
      summary: "Observation delivery failed.",
      observedAt: "2026-12-20T10:00:00.000Z",
      deliveryFailure: { ...failure },
    };
    stateWithVerification.externalDeliveryFailures = [{ ...failure }];
    const sectionBoth = renderVerificationSection({
      doc: document,
      state: stateWithVerification,
      actions: noopActions,
    });
    const alertBoth = sectionBoth.querySelector(
      '[data-pev-alert="delivery-failure"]'
    );
    expect(alertBoth).not.toBeNull();
    // Heading + 1 deduplicated item row = 2 children
    expect(alertBoth!.children).toHaveLength(2);
    expect(alertBoth!.textContent).toContain("ext_ui_1");
    expect(alertBoth!.textContent).toContain("ttl_expired");
    expect(alertBoth!.textContent).toContain("(2,3,1)");
  });
});
