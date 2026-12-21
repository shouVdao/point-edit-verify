import type {
  EditOperationPayload,
  ObservationDeliveryFailure,
  SelectionSnapshot,
  StaticImpactReport,
  TransactionJournalEntry,
  VerificationEvidence,
  VerificationStatus,
} from "@pev/protocol";
import type { PreviewSessionHandle } from "./approx-preview.js";
import type { ConnectionState } from "./crash-rescue.js";
import type { ExternalSessionObservationRejection } from "./external-session-observer.js";
import type { InspectedElementResult } from "./inspector.js";

export const CHECKS_PASSED_HONESTY_NOTICE =
  "Runtime checks passed (visual & requirement check still requires human confirmation)";

export const HANDOFF_AGENT_MESSAGE =
  "Handoff to External Agent via pev mcp";

export interface StylePropertyConfig {
  label: string;
  min: number;
  max: number;
  step: number;
  unit: string;
  defaultNumeric: number;
  supportsSlider: boolean;
}

export const STYLE_PROPERTY_CONFIGS: Readonly<Record<string, StylePropertyConfig>> = {
  padding: {
    label: "padding",
    min: 0,
    max: 64,
    step: 1,
    unit: "px",
    defaultNumeric: 12,
    supportsSlider: true,
  },
  fontSize: {
    label: "fontSize",
    min: 10,
    max: 48,
    step: 1,
    unit: "px",
    defaultNumeric: 16,
    supportsSlider: true,
  },
  opacity: {
    label: "opacity",
    min: 0,
    max: 1,
    step: 0.05,
    unit: "",
    defaultNumeric: 1,
    supportsSlider: true,
  },
  borderRadius: {
    label: "borderRadius",
    min: 0,
    max: 32,
    step: 1,
    unit: "px",
    defaultNumeric: 6,
    supportsSlider: true,
  },
  margin: {
    label: "margin",
    min: 0,
    max: 64,
    step: 1,
    unit: "px",
    defaultNumeric: 0,
    supportsSlider: true,
  },
  gap: {
    label: "gap",
    min: 0,
    max: 48,
    step: 1,
    unit: "px",
    defaultNumeric: 8,
    supportsSlider: true,
  },
  color: {
    label: "color",
    min: 0,
    max: 0,
    step: 1,
    unit: "",
    defaultNumeric: 0,
    supportsSlider: false,
  },
  backgroundColor: {
    label: "backgroundColor",
    min: 0,
    max: 0,
    step: 1,
    unit: "",
    defaultNumeric: 0,
    supportsSlider: false,
  },
};

export const VERIFICATION_STATUS_META: Readonly<
  Record<VerificationStatus, { label: string; tone: string }>
> = {
  no_browser_connected: { label: "No Browser Connected", tone: "neutral" },
  multiple_tabs: { label: "Multiple Tabs Connected", tone: "warn" },
  waiting_for_runtime: { label: "Waiting for Runtime", tone: "info" },
  hmr_timeout: { label: "HMR Timeout", tone: "warn" },
  applied_unverified: { label: "Applied (Unverified)", tone: "warn" },
  regression_detected: { label: "Regression Detected", tone: "danger" },
  checks_passed: { label: "Checks Passed", tone: "success" },
  inconclusive: { label: "Inconclusive", tone: "warn" },
};

export interface OverlayEditError {
  message: string;
  handoffRecommended?: boolean;
}

export interface OverlayUndoAlert {
  kind: "conflict" | "error" | "success";
  message: string;
}

/**
 * Single mutable state bag owned by the overlay shell. Pure browser state only:
 * no DOM handles, no API client, and no Node built-ins.
 */
export class OverlayState {
  mounted = false;
  pickMode = false;
  drawerOpen = false;
  connectionState: ConnectionState = "connected";

  inspected: InspectedElementResult | null = null;
  selection: SelectionSnapshot | null = null;
  impact: StaticImpactReport | null = null;
  sharedSourceConfirmed = false;

  activePreview: PreviewSessionHandle | null = null;
  isApproximatePreviewActive = false;

  // Drag state (ensures zero API calls during drag and exactly ONE commit on release)
  styleDragDirty = false;
  styleDragProperty = "padding";
  styleDragValue = "12px";

  // Active transaction / verification / journal state (oldest-first journal to match FileJournalStore.list())
  activeChangeId: string | null = null;
  verification: VerificationEvidence | null = null;
  externalDeliveryFailures: ObservationDeliveryFailure[] = [];
  externalObservationRejections: ExternalSessionObservationRejection[] = [];
  journalEntries: TransactionJournalEntry[] = [];
  editError: OverlayEditError | null = null;
  undoAlert: OverlayUndoAlert | null = null;

  // Timers
  heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  hmrTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  connectPromise: Promise<void> | null = null;
}

/** Callbacks the drawer sections invoke to mutate state or trigger app actions. */
export interface OverlayDrawerActions {
  commitEdit(payload: EditOperationPayload): void;
  performUndo(changeId: string): void;
  clearActivePreview(): void;
  renderDrawer(): void;
}

/** Everything a drawer section builder needs to render one detached section. */
export interface OverlayDrawerContext {
  doc: Document;
  state: OverlayState;
  actions: OverlayDrawerActions;
}

let changeSeq = 0;

export function nextChangeId(): string {
  changeSeq += 1;
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.randomUUID === "function") {
    return `chg_${webCrypto.randomUUID().slice(0, 12)}`;
  }
  return `chg_${Date.now().toString(36)}_${changeSeq}`;
}

export function parseNumericStyleValue(raw: string, fallback: number): number {
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function resolveUndoableChangeId(state: OverlayState): string | null {
  if (state.activeChangeId) {
    const activeEntry = state.journalEntries.find(
      (entry) => entry.changeId === state.activeChangeId
    );
    if (!activeEntry || activeEntry.status === "committed") {
      return state.activeChangeId;
    }
  }
  for (let i = state.journalEntries.length - 1; i >= 0; i -= 1) {
    const entry = state.journalEntries[i];
    if (entry && entry.status === "committed") {
      return entry.changeId;
    }
  }
  return null;
}

export function requiresSharedSourceConfirmation(state: OverlayState): boolean {
  if (!state.selection) {
    return false;
  }
  return (
    state.selection.capability.scope === "shared_source" ||
    state.selection.capability.observedInstances > 1
  );
}

export function isSharedSourceGateBlocked(state: OverlayState): boolean {
  return requiresSharedSourceConfirmation(state) && !state.sharedSourceConfirmed;
}
