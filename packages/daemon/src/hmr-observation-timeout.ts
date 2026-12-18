import type { RuntimeObservation } from "@pev/protocol";
import type { ChangeVerifier } from "@pev/core";
import type { TabRegistry } from "./tab-registry.js";
import type { VerificationSessionStore } from "./verification-session-store.js";

export interface HmrObservationTimeoutDeps {
  verifier: ChangeVerifier;
  tabRegistry: TabRegistry;
  sessionStore: VerificationSessionStore;
  hmrTimeoutMs: number;
  now: () => string;
  getConnectedTabIds: () => string[];
}

/**
 * Arms the HMR confirmation deadline for a freshly applied change. If no runtime
 * observation has arrived when the timer fires, records an honest
 * `updateApplied: false, timedOut: true` observation bound to the baseline's
 * tab (or the single connected tab) so timeout evidence stays per-changeId.
 */
export function startHmrObservationTimeout(
  changeId: string,
  deps: HmrObservationTimeoutDeps
): void {
  deps.sessionStore.cancelHmrTimer(changeId);
  const timer = setTimeout(() => {
    const record = deps.sessionStore.get(changeId);
    if (!record) {
      return;
    }
    delete record.hmrTimer;
    if (record.observation) {
      return;
    }

    const baseline = deps.verifier.getBaseline(changeId);
    const connectedTabIds = deps.getConnectedTabIds();
    const singleTabId =
      connectedTabIds.length === 1 ? connectedTabIds[0] : undefined;
    const boundTabId = baseline?.tabId ?? singleTabId;
    const tracked = boundTabId ? deps.tabRegistry.get(boundTabId) : undefined;

    const timeoutObservation: RuntimeObservation = {
      tabId: boundTabId ?? "unknown",
      documentId:
        baseline?.documentId ?? tracked?.registration.documentId ?? "unknown",
      pageGeneration:
        baseline?.pageGeneration ?? tracked?.registration.pageGeneration ?? 0,
      observedAt: deps.now(),
      updateApplied: false,
      crossedFullReload: false,
      timedOut: true,
      events: [],
    };
    deps.sessionStore.setObservation(changeId, timeoutObservation);
  }, deps.hmrTimeoutMs);
  timer.unref?.();
  deps.sessionStore.setHmrTimer(changeId, timer);
}
