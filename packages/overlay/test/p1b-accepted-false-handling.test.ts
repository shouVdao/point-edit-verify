// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function flushMicrotasks(turns = 15): Promise<void> {
  let p = Promise.resolve();
  for (let i = 0; i < turns; i += 1) {
    p = p.then(() => Promise.resolve());
  }
  return p;
}

function makeEvidence(
  changeId: string,
  status: VerificationEvidence["status"],
  extra: Partial<VerificationEvidence> = {}
): VerificationEvidence {
  return {
    changeId,
    status,
    tabId: "tab-p1b",
    documentId: "doc-p1b",
    crossedFullReload: false,
    newErrors: [],
    suspectedLayoutAnomalies: [],
    summary: `status=${status}`,
    observedAt: new Date().toISOString(),
    ...extra,
  };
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

function createMockDaemon(options: {
  getPendingSessions: () => PendingExternalVerificationSession[];
  onObserve: (
    changeId: string,
    observation: RuntimeObservation,
    attempt: number
  ) => Response | Promise<Response>;
  onBaselineUploaded?: (baseline: RuntimeBaseline) => void;
}) {
  let observeAttempt = 0;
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
        csrfToken: "csrf-p1b",
        projectId: "proj-p1b",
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
    if (url === "/__pev/api/journal") {
      return jsonResponse({ ok: true, entries: [] });
    }
    if (url.startsWith("/__pev/api/tabs/") && method === "DELETE") {
      return jsonResponse({ ok: true, removed: true, connectedTabIds: [] });
    }
    if (url === "/__pev/api/verify/baseline") {
      const baseline = body as unknown as RuntimeBaseline;
      options.onBaselineUploaded?.(baseline);
      return jsonResponse({
        ok: true,
        evidence: makeEvidence(baseline.changeId, "waiting_for_runtime", {
          tabId: baseline.tabId,
          documentId: baseline.documentId,
          browserBaseline: {
            status: "ready",
            ready: true,
            capturedAt: baseline.capturedAt,
            viewport: baseline.viewport,
            existingFingerprintCount: baseline.existingFingerprints.length,
          },
        }),
      });
    }
    if (url === "/__pev/api/verify/observe") {
      observeAttempt += 1;
      return options.onObserve(
        String(body?.changeId ?? ""),
        body?.observation as RuntimeObservation,
        observeAttempt
      );
    }
    return jsonResponse({ ok: true });
  });
  return { fetchMock };
}

describe("P1-B strict handling of Daemon accepted: false (Overlay)", () => {
  it("does NOT advance lastConfirmedSequence on HTTP 200 accepted:false (stale_sequence) and recovers cleanly on next newer accepted sequence", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    let callCount = 0;

    const { fetchMock } = createMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: (changeId, obs) => {
        callCount += 1;
        if (callCount === 1) {
          return jsonResponse({
            ok: true,
            accepted: false,
            rejectionReason: "stale_sequence",
            evidence: makeEvidence(changeId, "inconclusive", {
              tabId: obs.tabId,
              documentId: obs.documentId,
              summary: "Server rejected stale observation",
            }),
          });
        }
        return jsonResponse({
          ok: true,
          accepted: true,
          evidence: makeEvidence(changeId, "checks_passed", {
            tabId: obs.tabId,
            documentId: obs.documentId,
          }),
        });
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
    });
    cleanups.push(() => observer.dispose());

    pending.push({
      verificationId: "ext_p1b_stale",
      watchedFiles: ["src/App.tsx"],
      tabId: runtimeObserver.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await observer.syncFromHeartbeat(pending);

    // Round 1: HTTP 200 accepted:false stale_sequence
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/App.tsx?t=1"],
      },
      runtimeObserver.captureSnapshot(["/src/App.tsx"])
    );
    await flushMicrotasks();

    const afterStale = observer.getSessionDeliveryState("ext_p1b_stale") as
      | (ReturnType<ExternalSessionObserver["getSessionDeliveryState"]> & {
          lastRejection?: { category: string; reason: string };
          lastServerEvidence?: VerificationEvidence;
        })
      | undefined;

    expect(afterStale?.pendingCount).toBe(0);
    // MUST NOT advance confirmation watermark when accepted === false!
    expect(afterStale?.lastConfirmedSequence).toBeUndefined();
    expect(afterStale?.lastRejection?.category).toBe("stale_or_duplicate");
    expect(afterStale?.lastRejection?.reason).toBe("stale_sequence");
    expect(afterStale?.lastServerEvidence?.status).toBe("inconclusive");

    // Round 2: newer sequence gets accepted:true -> recovers and clears rejection
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/App.tsx?t=2"],
      },
      runtimeObserver.captureSnapshot(["/src/App.tsx"])
    );
    await flushMicrotasks();

    const afterRecover = observer.getSessionDeliveryState("ext_p1b_stale") as
      | (ReturnType<ExternalSessionObserver["getSessionDeliveryState"]> & {
          lastRejection?: { category: string; reason: string };
          lastServerEvidence?: VerificationEvidence;
        })
      | undefined;

    expect(afterRecover?.lastConfirmedSequence).toEqual({
      documentGeneration: 1,
      updateRound: 2,
      eventSeq: 0,
    });
    expect(afterRecover?.lastRejection).toBeUndefined();
    expect(afterRecover?.lastServerEvidence?.status).toBe("checks_passed");
  });

  it("handles accepted:false version_mismatch, HTTP 409 termination with explicit reason, and HTTP 200 ok:false as non-accepted", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    let observeCount = 0;

    const { fetchMock } = createMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: (changeId, obs) => {
        observeCount += 1;
        if (changeId === "ext_p1b_version") {
          return jsonResponse({
            ok: true,
            accepted: false,
            rejectionReason: "version_mismatch",
            evidence: makeEvidence(changeId, "inconclusive", {
              tabId: obs.tabId,
              documentId: obs.documentId,
              fileAttribution: "missing_version_binding",
            }),
          });
        }
        if (changeId === "ext_p1b_409") {
          return jsonResponse(
            { ok: false, message: "SESSION_EXPIRED: verification expired" },
            409
          );
        }
        // ext_p1b_malformed: HTTP 200 { ok: false } MUST NOT be treated as accepted
        return jsonResponse({ ok: false, error: "unexpected_200_error" }, 200);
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
      maxDeliveryRetries: 2,
    });
    cleanups.push(() => observer.dispose());

    pending.push(
      {
        verificationId: "ext_p1b_version",
        watchedFiles: ["src/V.tsx"],
        tabId: runtimeObserver.tabId,
        baselineStatus: "pending_browser",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        verificationId: "ext_p1b_409",
        watchedFiles: ["src/Conflict.tsx"],
        tabId: runtimeObserver.tabId,
        baselineStatus: "pending_browser",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      {
        verificationId: "ext_p1b_malformed",
        watchedFiles: ["src/Bad200.tsx"],
        tabId: runtimeObserver.tabId,
        baselineStatus: "pending_browser",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }
    );
    await observer.syncFromHeartbeat(pending);

    // 1. version_mismatch: marks version proof failed, does NOT advance watermark
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/V.tsx"],
      },
      runtimeObserver.captureSnapshot(["/src/V.tsx"])
    );
    await flushMicrotasks();

    const vState = observer.getSessionDeliveryState("ext_p1b_version") as
      | (ReturnType<ExternalSessionObserver["getSessionDeliveryState"]> & {
          lastRejection?: { category: string; reason: string };
        })
      | undefined;
    expect(vState?.lastConfirmedSequence).toBeUndefined();
    expect(vState?.lastRejection?.category).toBe("version_mismatch");
    expect(vState?.lastRejection?.reason).toBe("version_mismatch");
    expect(vState?.pendingCount).toBe(0);

    // 2. HTTP 409: terminates session and retains explicit failure reason
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Conflict.tsx"],
      },
      runtimeObserver.captureSnapshot(["/src/Conflict.tsx"])
    );
    await flushMicrotasks();

    const cState = observer.getSessionDeliveryState("ext_p1b_409") as
      | (ReturnType<ExternalSessionObserver["getSessionDeliveryState"]> & {
          terminated?: boolean;
          terminalReason?: string;
        })
      | undefined;
    expect(cState?.lastConfirmedSequence).toBeUndefined();
    expect(cState?.terminated).toBe(true);
    expect(cState?.terminalReason).toContain("SESSION_EXPIRED");
    expect(cState?.pendingCount).toBe(0);

    // 3. HTTP 200 { ok: false }: treated as transient error (retains snapshot for retry, never accepted)
    const beforeMalformed = observeCount;
    observer.handleHmrEvent(
      {
        kind: "after_update",
        timestamp: new Date().toISOString(),
        files: ["/src/Bad200.tsx"],
      },
      runtimeObserver.captureSnapshot(["/src/Bad200.tsx"])
    );
    await flushMicrotasks();
    expect(observeCount).toBe(beforeMalformed + 1);
    const mState = observer.getSessionDeliveryState("ext_p1b_malformed");
    expect(mState?.lastConfirmedSequence).toBeUndefined();
    expect(mState?.pendingCount).toBe(1);
  });

  it("renders [data-pev-alert='observation-rejected'] in Overlay drawer on accepted:false and clears it upon recovery", async () => {
    const pending: PendingExternalVerificationSession[] = [];
    let rejectStale = true;

    const { fetchMock } = createMockDaemon({
      getPendingSessions: () => pending.map((s) => ({ ...s })),
      onBaselineUploaded: (baseline) => {
        const hit = pending.find((s) => s.verificationId === baseline.changeId);
        if (hit) hit.baselineStatus = "ready";
      },
      onObserve: (changeId, obs) => {
        if (rejectStale) {
          return jsonResponse({
            ok: true,
            accepted: false,
            rejectionReason: "stale_sequence",
            evidence: makeEvidence(changeId, "inconclusive", {
              tabId: obs.tabId,
              documentId: obs.documentId,
            }),
          });
        }
        return jsonResponse({
          ok: true,
          accepted: true,
          evidence: makeEvidence(changeId, "checks_passed", {
            tabId: obs.tabId,
            documentId: obs.documentId,
          }),
        });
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
      verificationId: "ext_p1b_drawer",
      watchedFiles: ["src/App.tsx"],
      tabId: app.tabId,
      baselineStatus: "pending_browser",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await app.syncHeartbeatNow();
    await flushMicrotasks();

    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: ["/src/App.tsx?t=1"],
        },
      })
    );
    await flushMicrotasks();

    const shadow = document.querySelector("pev-overlay-root")?.shadowRoot;
    const alert = shadow?.querySelector('[data-pev-alert="observation-rejected"]');
    expect(alert?.textContent).toContain("stale_sequence");
    expect(alert?.textContent).toContain("ext_p1b_drawer");

    // Next newer round recovers -> rejection alert clears cleanly
    rejectStale = false;
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: ["/src/App.tsx?t=2"],
        },
      })
    );
    await flushMicrotasks();

    expect(
      shadow?.querySelector('[data-pev-alert="observation-rejected"]')
    ).toBeNull();
  });
});
