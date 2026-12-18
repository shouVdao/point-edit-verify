/**
 * Explicit runtime evidence states associated with a single changeId.
 * "checks_passed" means no new errors were observed by the configured checks,
 * NOT that the user's product requirement or visual intent is universally complete.
 */
export type VerificationStatus =
  | "no_browser_connected"
  | "multiple_tabs"
  | "waiting_for_runtime"
  | "hmr_timeout"
  | "applied_unverified"
  | "regression_detected"
  | "checks_passed"
  | "inconclusive";

export type RuntimeDiagnosticKind =
  | "compile_error"
  | "uncaught_exception"
  | "console_error"
  | "suspected_layout_anomaly";

export interface RuntimeEvent {
  kind: RuntimeDiagnosticKind;
  /** Stable normalized fingerprint used for baseline diffing. */
  fingerprint: string;
  message: string;
  stack?: string;
  sourceId?: string;
  elementSelector?: string;
  timestamp: string;
}

export interface ViewportSnapshot {
  width: number;
  height: number;
}

/**
 * Per-change baseline captured on a stable page before the edit takes effect.
 */
export interface RuntimeBaseline {
  changeId: string;
  tabId: string;
  documentId: string;
  pageGeneration: number;
  capturedAt: string;
  expectedFiles: string[];
  viewport: ViewportSnapshot;
  existingFingerprints: string[];
}

export interface RuntimeObservation {
  tabId: string;
  documentId: string;
  pageGeneration: number;
  observedAt: string;
  /** Whether the runtime update has been confirmed applied to this page. */
  updateApplied: boolean;
  /** True when the page underwent a full reload instead of hot module update. */
  crossedFullReload: boolean;
  /** True when navigation or unrelated concurrent churn made evidence unreliable. */
  pageUnstable?: boolean;
  /** True when the wait window expired without confirmation. */
  timedOut?: boolean;
  events: RuntimeEvent[];
}

export interface VerificationEvidence {
  changeId: string;
  status: VerificationStatus;
  tabId?: string;
  documentId?: string;
  crossedFullReload: boolean;
  /** Objective new runtime/compile errors relative to baseline. */
  newErrors: RuntimeEvent[];
  /** Suspected new layout anomalies (e.g. overflow) separated from hard errors. */
  suspectedLayoutAnomalies: RuntimeEvent[];
  availableTabs?: string[];
  summary: string;
  observedAt: string;
}
