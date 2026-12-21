import type {
  EditOperationPayload,
  UndoResult,
} from "@pev/protocol";
import type { PevApiClient } from "./api-client.js";
import type { CrashRescueBar } from "./crash-rescue.js";
import {
  isSharedSourceGateBlocked,
  nextChangeId,
  requiresSharedSourceConfirmation,
  resolveUndoableChangeId,
  type OverlayState,
} from "./overlay-state.js";
import type { OverlaySessionSync } from "./overlay-session-sync.js";
import type { RuntimeObserver } from "./runtime-observer.js";

/** Everything the overlay-side edit transaction actions need from the shell. */
export interface OverlayEditTransactionDeps {
  apiClient: PevApiClient;
  runtimeObserver: RuntimeObserver;
  crashRescue: CrashRescueBar;
  sessionSync: OverlaySessionSync;
  state: OverlayState;
  renderDrawer: () => void;
  clearActivePreview: () => void;
}

/**
 * Owns the overlay-side edit transaction actions: one deterministic EditPlan +
 * Apply round-trip (with pre-edit RuntimeBaseline capture and HMR deadline) and
 * L1 undo. Pure browser code: zero Node built-ins.
 */
export class OverlayEditTransactions {
  readonly #apiClient: PevApiClient;
  readonly #runtimeObserver: RuntimeObserver;
  readonly #crashRescue: CrashRescueBar;
  readonly #sessionSync: OverlaySessionSync;
  readonly #state: OverlayState;
  readonly #renderDrawer: () => void;
  readonly #clearActivePreview: () => void;

  constructor(deps: OverlayEditTransactionDeps) {
    this.#apiClient = deps.apiClient;
    this.#runtimeObserver = deps.runtimeObserver;
    this.#crashRescue = deps.crashRescue;
    this.#sessionSync = deps.sessionSync;
    this.#state = deps.state;
    this.#renderDrawer = deps.renderDrawer;
    this.#clearActivePreview = deps.clearActivePreview;
  }

  /**
   * Executes ONE deterministic EditPlan creation + Apply transaction with pre-edit
   * RuntimeBaseline capture and post-apply HMR verification tracking.
   */
  async commitEdit(payload: EditOperationPayload): Promise<boolean> {
    const state = this.#state;
    if (!state.selection || !state.inspected) {
      return false;
    }

    if (!state.selection.capability.canPlan) {
      state.editError = {
        message:
          state.selection.capability.reason ||
          "Selected node is not eligible for deterministic fast-path edits.",
        handoffRecommended: true,
      };
      this.#renderDrawer();
      return false;
    }

    // Hard UI + API gate: never call /__pev/api/plan for shared_source until confirmed
    if (isSharedSourceGateBlocked(state)) {
      const count = state.selection.capability.observedInstances;
      state.editError = {
        message: `修改共享源码，将影响当前观察到的 ${count} 个实例 — 请先勾选确认后再提交。`,
      };
      this.#renderDrawer();
      return false;
    }

    // Restore local approximate preview before disk write so post-HMR DOM is authoritative
    this.#clearActivePreview();
    state.editError = null;
    state.undoAlert = null;

    const changeId = nextChangeId();

    try {
      const planResult = await this.#apiClient.createPlan({
        changeId,
        anchor: state.selection.anchor,
        observedInstances: state.selection.capability.observedInstances,
        ...(requiresSharedSourceConfirmation(state)
          ? { confirmSharedSource: true }
          : {}),
        payload,
      });

      if (!planResult.ok) {
        state.editError = {
          message: `${planResult.code}: ${planResult.message}`,
          handoffRecommended: planResult.handoffToAgentRecommended,
        };
        this.#renderDrawer();
        return false;
      }

      if (planResult.relocatedAnchor) {
        state.selection = {
          ...state.selection,
          anchor: planResult.relocatedAnchor,
        };
      }

      // Capture pre-edit baseline immediately before applying to disk
      const baseline = this.#runtimeObserver.captureBaseline({
        changeId: planResult.plan.changeId,
        expectedFiles: [planResult.plan.file],
        targetElement: state.inspected.element,
      });

      const applyResponse = await this.#apiClient.applyPlan({
        plan: planResult.plan,
        baseline,
      });

      const applied = applyResponse.apply;
      if (!applied.ok) {
        state.editError = {
          message: `${applied.code}: ${applied.message}`,
        };
        this.#renderDrawer();
        return false;
      }

      state.activeChangeId = applied.changeId;
      this.#crashRescue.setActiveChangeId(state.activeChangeId);

      // Update local journal immediately in oldest-first chronological order
      // (matching FileJournalStore.list() so reverse scans always find the newest entry).
      const existingIdx = state.journalEntries.findIndex(
        (e) => e.changeId === applied.changeId
      );
      if (existingIdx >= 0) {
        state.journalEntries = state.journalEntries.map((entry, idx) =>
          idx === existingIdx ? applied.entry : entry
        );
      } else {
        state.journalEntries = [...state.journalEntries, applied.entry];
      }

      const alreadyObserved =
        state.verification?.changeId === applied.changeId &&
        state.verification.status !== "waiting_for_runtime";
      if (!alreadyObserved) {
        state.verification = applyResponse.verification ?? {
          changeId: applied.changeId,
          status: "waiting_for_runtime",
          tabId: this.#runtimeObserver.tabId,
          documentId: this.#runtimeObserver.documentId,
          crossedFullReload: false,
          newErrors: [],
          suspectedLayoutAnomalies: [],
          summary:
            "Patch applied on disk; waiting for runtime confirmation from browser.",
          observedAt: new Date().toISOString(),
        };
      }

      if (state.verification?.status === "waiting_for_runtime") {
        this.#sessionSync.startHmrObservationTimeout(applied.changeId);
      } else {
        this.#sessionSync.clearHmrTimeout();
      }

      this.#renderDrawer();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      state.editError = { message: `Edit transaction failed: ${message}` };
      this.#renderDrawer();
      return false;
    }
  }

  async performUndo(changeId: string): Promise<UndoResult> {
    const state = this.#state;
    this.#sessionSync.clearHmrTimeout();
    state.undoAlert = null;

    const result = await this.#apiClient.undo(changeId);

    if (result.ok) {
      state.undoAlert = {
        kind: "success",
        message: `L1 Undo restored ${result.file} (changeId: ${result.changeId}).`,
      };
      state.journalEntries = state.journalEntries.map((entry) =>
        entry.changeId === changeId ? { ...entry, status: "reverted" } : entry
      );
      if (state.activeChangeId === changeId) {
        state.activeChangeId = null;
      }
      this.#crashRescue.setActiveChangeId(resolveUndoableChangeId(state));
    } else if (result.code === "CONCURRENT_MODIFICATION_CONFLICT") {
      state.undoAlert = {
        kind: "conflict",
        message: `CONCURRENT_MODIFICATION_CONFLICT: ${result.message} External disk edits were preserved (no files overwritten).`,
      };
    } else {
      state.undoAlert = {
        kind: "error",
        message: `${result.code}: ${result.message}`,
      };
    }

    this.#renderDrawer();
    return result;
  }
}
