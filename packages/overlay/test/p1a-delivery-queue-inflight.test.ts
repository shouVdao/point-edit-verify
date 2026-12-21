// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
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
  PevApiClient,
  RuntimeObserver,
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

function makeAcceptedObserveResponse(
  changeId: string,
  obs: RuntimeObservation
): Response {
  const evidence: VerificationEvidence = {
    changeId,
    status: "checks_passed",
    tabId: obs.tabId,
    documentId: obs.documentId,
    crossedFullReload: obs.crossedFullReload,
    newErrors: [],
    suspectedLayoutAnomalies: [],
    summary: "OK",
    observedAt: new Date().toISOString(),
  };
  return jsonResponse({ ok: true, accepted: true, evidence });
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
  document.body.innerHTML = "";
  window.sessionStorage?.clear();
});

function createMockDaemon(options: {
  getPendingSessions: () => PendingExternalVerificationSession[];
  onObserve: (
    changeId: string,
    observation: RuntimeObservation,
    attempt: number
  ) => Response | Promise<Response>;
  onBaselineUploaded?: (baseline: RuntimeBaseline) => void;
}) {
  let observeCall = 0;
  const fetchMock: FetchLike = vi.fn(async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;

    if (url === "/__pev/api/session/bootstrap") {
      return jsonResponse({
        ok: true,
        csrfToken: "csrf-p1a",
        projectId: "proj-p1a",
        viteOrigin: TEST_ORIGIN,
      } satisfies SessionBootstrapResponse);
    }
    if (url === "/__pev/api/tabs/heartbeat") {
      const pending = options.getPendingSessions();
      return jsonResponse({
        ok: true,
        connectedTabIds: [String(body?.tabId ?? "")],
        ...(pending.length > 0 ? { pendingExternalSessions: pending } : {}),
      } satisfies TabHeartbeatResponse);
    }
    if (url === "/__pev/api/verify/baseline") {
      const baseline = body as unknown as RuntimeBaseline;
      options.onBaselineUploaded?.(baseline);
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
      observeCall += 1;
      return options.onObserve(
        String(body?.changeId ?? ""),
        body?.observation as RuntimeObservation,
        observeCall
      );
    }
    return jsonResponse({ ok: true });
  });
  return { fetchMock };
}

describe("P1-A delivery queue in-flight eviction race (ExternalSessionObserver)", () => {
  it("keeps in-flight item #1 out of pending capacity=2 eviction and delivers #2 and #3 in order after #1 resolves", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    const sentSequences: ObservationSequence[] = [];
    let releaseFirst!: (res: Response) => void;
    const firstGate = new Promise<Response>((resolve) => {
      releaseFirst = resolve;
    });

    const { fetchMock } = createMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: async (changeId, obs, attempt) => {
        if (obs.sequence) {
          sentSequences.push({ ...obs.sequence });
        }
        if (attempt === 1) {
          return firstGate;
        }
        return makeAcceptedObserveResponse(changeId, obs);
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
      maxDeliveryRetries: 4,
      maxPendingDeliveriesPerSession: 2,
    });
    cleanups.push(() => observer.dispose());

    pending.push({
      verificationId: "ext_p1a_order",
      watchedFiles: ["src/Widget.tsx"],
      tabId: runtimeObserver.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await observer.syncFromHeartbeat(pending);

    // 1. Trigger round 1 -> enters in-flight and hangs on firstGate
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
    expect(sentSequences).toEqual([
      { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
    ]);

    // 2. While #1 is in-flight, enqueue #2 and #3 with pending capacity = 2
    for (const round of [2, 3]) {
      const snap = runtimeObserver.captureSnapshot(["/src/Widget.tsx"]);
      observer.handleHmrEvent(
        {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: [`/src/Widget.tsx?t=${round}`],
        },
        snap
      );
    }
    await flushMicrotasks();

    // Neither #1 nor #2 nor #3 should have been evicted (in-flight does NOT consume pending capacity)
    const midState = observer.getSessionDeliveryState("ext_p1a_order");
    expect(midState?.permanentFailure).toBeUndefined();
    expect(midState?.pendingCount).toBe(3);

    // 3. Release #1 -> #1 completes cleanly by identity, then #2 and #3 send strictly in order!
    releaseFirst(
      makeAcceptedObserveResponse("ext_p1a_order", {
        tabId: runtimeObserver.tabId,
        documentId: runtimeObserver.documentId,
        pageGeneration: 1,
        observedAt: new Date().toISOString(),
        updateApplied: true,
        appliedFiles: ["/src/Widget.tsx?t=1"],
        crossedFullReload: false,
        events: [],
      })
    );
    await flushMicrotasks(20);

    expect(sentSequences).toEqual([
      { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      { documentGeneration: 1, updateRound: 2, eventSeq: 0 },
      { documentGeneration: 1, updateRound: 3, eventSeq: 0 },
    ]);
    const finalState = observer.getSessionDeliveryState("ext_p1a_order");
    expect(finalState?.pendingCount).toBe(0);
    expect(finalState?.lastConfirmedSequence).toEqual({
      documentGeneration: 1,
      updateRound: 3,
      eventSeq: 0,
    });
    expect(finalState?.permanentFailure).toBeUndefined();
  });

  it("evicts oldest pending #2 (NOT in-flight #1) when pending exceeds capacity=2, records #2 sequence, and does NOT clear #2 failure when #1 succeeds", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    const sentSequences: ObservationSequence[] = [];
    let releaseFirst!: (res: Response) => void;
    const firstGate = new Promise<Response>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseThird!: (res: Response) => void;
    const thirdGate = new Promise<Response>((resolve) => {
      releaseThird = resolve;
    });

    const { fetchMock } = createMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: async (changeId, obs) => {
        if (obs.sequence) {
          sentSequences.push({ ...obs.sequence });
        }
        if (obs.sequence?.updateRound === 1) {
          return firstGate;
        }
        if (obs.sequence?.updateRound === 3) {
          return thirdGate;
        }
        return makeAcceptedObserveResponse(changeId, obs);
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
      maxDeliveryRetries: 4,
      maxPendingDeliveriesPerSession: 2,
    });
    cleanups.push(() => observer.dispose());

    pending.push({
      verificationId: "ext_p1a_evict",
      watchedFiles: ["src/Widget.tsx"],
      tabId: runtimeObserver.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await observer.syncFromHeartbeat(pending);

    // Round 1 goes in-flight
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Widget.tsx?t=1"],
      },
      runtimeObserver.captureSnapshot(["/src/Widget.tsx"])
    );
    await flushMicrotasks();

    // Enqueue rounds 2, 3, 4 while #1 is in-flight -> pending cap=2 evicts #2 (NOT #1!)
    for (const round of [2, 3, 4]) {
      observer.handleHmrEvent(
        {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: [`/src/Widget.tsx?t=${round}`],
        },
        runtimeObserver.captureSnapshot(["/src/Widget.tsx"])
      );
    }
    await flushMicrotasks();

    const afterEvict = observer.getSessionDeliveryState("ext_p1a_evict");
    expect(afterEvict?.permanentFailure?.kind).toBe("queue_capacity_evicted");
    expect(afterEvict?.permanentFailure?.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 2,
      eventSeq: 0,
    });

    // Resolve #1 while holding #3 -> #1 succeeds, MUST NOT clear #2's eviction failure!
    releaseFirst(
      makeAcceptedObserveResponse("ext_p1a_evict", {
        tabId: runtimeObserver.tabId,
        documentId: runtimeObserver.documentId,
        pageGeneration: 1,
        observedAt: new Date().toISOString(),
        updateApplied: true,
        appliedFiles: ["/src/Widget.tsx?t=1"],
        crossedFullReload: false,
        events: [],
      })
    );
    await flushMicrotasks(15);

    const afterRound1 = observer.getSessionDeliveryState("ext_p1a_evict");
    expect(afterRound1?.lastConfirmedSequence).toEqual({
      documentGeneration: 1,
      updateRound: 1,
      eventSeq: 0,
    });
    expect(afterRound1?.permanentFailure?.sequence).toEqual({
      documentGeneration: 1,
      updateRound: 2,
      eventSeq: 0,
    });

    // Release #3 -> #3 and #4 succeed and supersede #2's eviction failure cleanly
    releaseThird(
      makeAcceptedObserveResponse("ext_p1a_evict", {
        tabId: runtimeObserver.tabId,
        documentId: runtimeObserver.documentId,
        pageGeneration: 1,
        observedAt: new Date().toISOString(),
        updateApplied: true,
        appliedFiles: ["/src/Widget.tsx?t=3"],
        crossedFullReload: false,
        events: [],
      })
    );
    await flushMicrotasks(20);

    expect(sentSequences).toEqual([
      { documentGeneration: 1, updateRound: 1, eventSeq: 0 },
      { documentGeneration: 1, updateRound: 3, eventSeq: 0 },
      { documentGeneration: 1, updateRound: 4, eventSeq: 0 },
    ]);
    const finalState = observer.getSessionDeliveryState("ext_p1a_evict");
    expect(finalState?.permanentFailure).toBeUndefined();
    expect(finalState?.lastConfirmedSequence).toEqual({
      documentGeneration: 1,
      updateRound: 4,
      eventSeq: 0,
    });
  });

  it("does NOT clear an older permanentFailure when a newer success covers an unrelated file or unrelated session", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    let failFileA = true;

    const { fetchMock } = createMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: (changeId, obs) => {
        if (
          failFileA &&
          obs.appliedFiles?.some((f) => f.includes("FileA.tsx"))
        ) {
          return jsonResponse({ ok: false, error: "Injected 503 for FileA" }, 503);
        }
        return makeAcceptedObserveResponse(changeId, obs);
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
      maxDeliveryRetries: 1,
    });
    cleanups.push(() => observer.dispose());

    pending.push(
      {
        verificationId: "ext_p1a_multi",
        watchedFiles: ["src/FileA.tsx", "src/FileB.tsx"],
        tabId: runtimeObserver.tabId,
        baselineStatus: "pending_browser",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        verificationId: "ext_p1a_other",
        watchedFiles: ["src/Other.tsx"],
        tabId: runtimeObserver.tabId,
        baselineStatus: "pending_browser",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }
    );
    await observer.syncFromHeartbeat(pending);

    // 1. FileA fails permanently (retries_exhausted) on ext_p1a_multi
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/FileA.tsx"],
      },
      runtimeObserver.captureSnapshot(["/src/FileA.tsx"])
    );
    await flushMicrotasks();
    expect(
      observer.getSessionDeliveryState("ext_p1a_multi")?.permanentFailure?.kind
    ).toBe("retries_exhausted");

    // 2. Unrelated session ext_p1a_other succeeds -> MUST NOT clear ext_p1a_multi's failure
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Other.tsx"],
      },
      runtimeObserver.captureSnapshot(["/src/Other.tsx"])
    );
    await flushMicrotasks();
    expect(
      observer.getSessionDeliveryState("ext_p1a_multi")?.permanentFailure?.kind
    ).toBe("retries_exhausted");

    // 3. Different watched file FileB succeeds on ext_p1a_multi -> MUST NOT clear FileA's failure!
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/FileB.tsx"],
      },
      runtimeObserver.captureSnapshot(["/src/FileB.tsx"])
    );
    await flushMicrotasks();
    expect(
      observer.getSessionDeliveryState("ext_p1a_multi")?.permanentFailure?.kind
    ).toBe("retries_exhausted");
    expect(
      observer.getSessionDeliveryState("ext_p1a_multi")?.permanentFailure
        ?.sequence
    ).toEqual({
      documentGeneration: 1,
      updateRound: 1,
      eventSeq: 0,
    });

    // 4. Subsequent FileA success on ext_p1a_multi DOES supersede & clear FileA's earlier failure
    failFileA = false;
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/FileA.tsx"],
      },
      runtimeObserver.captureSnapshot(["/src/FileA.tsx"])
    );
    await flushMicrotasks();
    expect(
      observer.getSessionDeliveryState("ext_p1a_multi")?.permanentFailure
    ).toBeUndefined();
  });
});
