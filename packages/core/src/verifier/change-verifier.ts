import type {
  IngestedExternalEvidence,
  RuntimeBaseline,
  RuntimeEvent,
  RuntimeObservation,
  VerifiableInvariantRef,
  VerificationEvidence,
  VerificationOrigin,
  VerificationPlan,
  WriteAuditReport,
} from "@pev/protocol";
import { buildMultiDimensionalSummary } from "./summary-verdict.js";
import { evaluateHmrFileAttribution } from "./hmr-attribution.js";

export interface EvaluateVerificationInput {
  changeId: string;
  connectedTabIds: string[];
  targetTabId?: string;
  observation?: RuntimeObservation;
  origin?: VerificationOrigin;
  /**
   * Optional project/worktree root used to resolve Vite `/@fs/<abs>` paths strictly
   * inside the active workspace without unsafe suffix matching.
   */
  projectRoot?: string;
  /**
   * Optional current workspace revision/snapshot identifier compared against
   * `VerificationPlan.baselineVersion` so superseded green evidence is never reused.
   */
  activeBaselineVersion?: string;
  now?: () => string;
}

function diffObservedEvents(
  events: readonly RuntimeEvent[],
  baselineSet: ReadonlySet<string>
): {
  newErrors: RuntimeEvent[];
  suspectedLayoutAnomalies: RuntimeEvent[];
} {
  const seenErrorFingerprints = new Set<string>();
  const seenLayoutFingerprints = new Set<string>();
  const newErrors: RuntimeEvent[] = [];
  const suspectedLayoutAnomalies: RuntimeEvent[] = [];

  for (const event of events) {
    if (baselineSet.has(event.fingerprint)) {
      continue;
    }
    if (event.kind === "suspected_layout_anomaly") {
      if (seenLayoutFingerprints.has(event.fingerprint)) {
        continue;
      }
      seenLayoutFingerprints.add(event.fingerprint);
      suspectedLayoutAnomalies.push(event);
    } else {
      if (seenErrorFingerprints.has(event.fingerprint)) {
        continue;
      }
      seenErrorFingerprints.add(event.fingerprint);
      newErrors.push(event);
    }
  }

  return { newErrors, suspectedLayoutAnomalies };
}

/**
 * Per-change baseline diffing verifier with strict root-relative HMR file attribution
 * and read-only external test / API contract / invariant evidence aggregation.
 */
export class ChangeVerifier {
  private readonly baselines = new Map<string, RuntimeBaseline>();
  private readonly verificationPlans = new Map<string, VerificationPlan>();
  private readonly externalEvidences = new Map<
    string,
    IngestedExternalEvidence[]
  >();
  private readonly registeredInvariants = new Map<
    string,
    VerifiableInvariantRef[]
  >();
  private readonly writeAudits = new Map<string, WriteAuditReport>();

  captureBaseline(baseline: RuntimeBaseline): void {
    this.baselines.set(baseline.changeId, {
      ...baseline,
      expectedFiles: [...baseline.expectedFiles],
      existingFingerprints: [...baseline.existingFingerprints],
    });
  }

  getBaseline(changeId: string): RuntimeBaseline | undefined {
    return this.baselines.get(changeId);
  }

  setVerificationPlan(plan: VerificationPlan): void {
    this.verificationPlans.set(plan.changeId, {
      ...plan,
      watchedFiles: [...plan.watchedFiles],
      requiredDimensions: [...plan.requiredDimensions],
      requiredInvariants: [...plan.requiredInvariants],
      optionalDimensions: [...plan.optionalDimensions],
    });
  }

  getVerificationPlan(changeId: string): VerificationPlan | undefined {
    return this.verificationPlans.get(changeId);
  }

  recordExternalEvidence(evidence: IngestedExternalEvidence): void {
    const existing = this.externalEvidences.get(evidence.changeId) ?? [];
    existing.push(structuredClone(evidence));
    // Keep bounded per changeId
    if (existing.length > 32) {
      existing.splice(0, existing.length - 32);
    }
    this.externalEvidences.set(evidence.changeId, existing);
  }

  getExternalEvidence(changeId: string): readonly IngestedExternalEvidence[] {
    return this.externalEvidences.get(changeId) ?? [];
  }

  registerInvariants(
    changeId: string,
    invariants: readonly VerifiableInvariantRef[]
  ): void {
    const dedup = new Map<string, VerifiableInvariantRef>();
    for (const inv of this.registeredInvariants.get(changeId) ?? []) {
      dedup.set(inv.id, inv);
    }
    for (const inv of invariants) {
      dedup.set(inv.id, structuredClone(inv));
    }
    this.registeredInvariants.set(changeId, Array.from(dedup.values()));
  }

  recordWriteAudit(changeId: string, report: WriteAuditReport): void {
    this.writeAudits.set(changeId, structuredClone(report));
  }

  evaluate(input: EvaluateVerificationInput): VerificationEvidence {
    const raw = this.evaluateCore(input);
    const origin = input.origin ?? "pev_fast_path";
    const externalEvidence = this.externalEvidences.get(input.changeId);
    const invariants = this.registeredInvariants.get(input.changeId);
    const writeAudit = this.writeAudits.get(input.changeId);
    const plan = this.verificationPlans.get(input.changeId);

    return {
      ...raw,
      summaryDimensions: buildMultiDimensionalSummary(raw, {
        origin,
        ...(externalEvidence ? { externalEvidence } : {}),
        ...(invariants ? { invariants } : {}),
        ...(writeAudit ? { writeAudit } : {}),
        ...(plan ? { plan } : {}),
        ...(input.activeBaselineVersion !== undefined
          ? { activeBaselineVersion: input.activeBaselineVersion }
          : {}),
      }),
    };
  }

  private evaluateCore(input: EvaluateVerificationInput): VerificationEvidence {
    const now = input.now ?? (() => new Date().toISOString());
    const observedAt = input.observation?.observedAt ?? now();
    const baseline = this.baselines.get(input.changeId);

    // Preserve already-recorded (baseline + observation) browser evidence even if the tab heartbeat
    // later expires (e.g. >30s TTL while backend tests run) so confirmed checks_passed or
    // regression_detected evidence is never lost.
    if (input.connectedTabIds.length === 0 && !(baseline && input.observation)) {
      return {
        changeId: input.changeId,
        status: "no_browser_connected",
        crossedFullReload: false,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary: "No browser tab is connected; runtime verification could not run.",
        observedAt,
      };
    }

    const resolvedTabId = input.targetTabId ?? baseline?.tabId;
    if (!resolvedTabId && input.connectedTabIds.length > 1) {
      return {
        changeId: input.changeId,
        status: "multiple_tabs",
        crossedFullReload: false,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        availableTabs: [...input.connectedTabIds],
        summary: `Multiple browser tabs (${input.connectedTabIds.length}) are connected with no bound target tab.`,
        observedAt,
      };
    }

    if (
      resolvedTabId &&
      !input.connectedTabIds.includes(resolvedTabId) &&
      !input.observation
    ) {
      return {
        changeId: input.changeId,
        status: "inconclusive",
        tabId: resolvedTabId,
        crossedFullReload: false,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary: `Bound tab "${resolvedTabId}" is no longer connected.`,
        observedAt,
      };
    }

    const obs = input.observation;
    if (!obs) {
      return {
        changeId: input.changeId,
        status: "waiting_for_runtime",
        tabId: resolvedTabId ?? input.connectedTabIds[0],
        documentId: baseline?.documentId,
        crossedFullReload: false,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary:
          "Patch applied on disk; waiting for runtime confirmation from browser.",
        observedAt,
      };
    }

    if (resolvedTabId && obs.tabId !== resolvedTabId) {
      return {
        changeId: input.changeId,
        status: "inconclusive",
        tabId: resolvedTabId,
        documentId: baseline?.documentId,
        crossedFullReload: false,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary: `Observed runtime events from tab "${obs.tabId}", which does not match bound target tab "${resolvedTabId}".`,
        observedAt,
      };
    }

    const crossedFullReload =
      obs.crossedFullReload ||
      (baseline !== undefined &&
        (obs.documentId !== baseline.documentId ||
          obs.pageGeneration !== baseline.pageGeneration));

    const baselineSet = new Set(baseline?.existingFingerprints ?? []);

    if (!obs.updateApplied && !obs.pageUnstable) {
      const hasNewCompileError = obs.events.some(
        (event) =>
          event.kind === "compile_error" && !baselineSet.has(event.fingerprint)
      );
      if (hasNewCompileError) {
        const { newErrors, suspectedLayoutAnomalies } = diffObservedEvents(
          obs.events,
          baselineSet
        );
        const parts: string[] = [];
        if (newErrors.length > 0) {
          parts.push(`${newErrors.length} new runtime/compile error(s)`);
        }
        if (suspectedLayoutAnomalies.length > 0) {
          parts.push(
            `${suspectedLayoutAnomalies.length} suspected new layout anomal(y/ies)`
          );
        }
        return {
          changeId: input.changeId,
          status: "regression_detected",
          tabId: obs.tabId,
          documentId: obs.documentId,
          crossedFullReload,
          newErrors,
          suspectedLayoutAnomalies,
          summary: `Observed ${parts.join(" and ")} preventing runtime update from applying${crossedFullReload ? " (across full page reload)" : ""}.`,
          observedAt,
        };
      }
    }

    if (obs.timedOut) {
      return {
        changeId: input.changeId,
        status: "hmr_timeout",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary:
          "Timed out waiting for runtime confirmation; stale pre-edit page state is not treated as passing.",
        observedAt,
      };
    }

    if (obs.pageUnstable) {
      return {
        changeId: input.changeId,
        status: "inconclusive",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary:
          "Page experienced navigation or unstable churn during observation; evidence is inconclusive.",
        observedAt,
      };
    }

    if (!obs.updateApplied) {
      return {
        changeId: input.changeId,
        status: "waiting_for_runtime",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary:
          "Update has not yet been confirmed as applied to the target document.",
        observedAt,
      };
    }

    if (!baseline) {
      return {
        changeId: input.changeId,
        status: "applied_unverified",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary:
          "Update was applied, but no pre-edit baseline exists for this changeId to compute a regression diff.",
        observedAt,
      };
    }

    // Strict project-root-relative HMR file attribution check
    const attribution = evaluateHmrFileAttribution({
      ...(obs.appliedFiles !== undefined ? { appliedFiles: obs.appliedFiles } : {}),
      expectedFiles: baseline.expectedFiles,
      crossedFullReload,
      ...(input.projectRoot !== undefined ? { projectRoot: input.projectRoot } : {}),
    });

    if (attribution.status === "no_expected_files") {
      return {
        changeId: input.changeId,
        status: "inconclusive",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        fileAttribution: attribution.status,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary: attribution.reason,
        observedAt,
      };
    }

    if (attribution.status === "unprovable_absolute_path") {
      return {
        changeId: input.changeId,
        status: "inconclusive",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        fileAttribution: attribution.status,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary: attribution.reason,
        observedAt,
      };
    }

    if (attribution.status === "mismatched") {
      return {
        changeId: input.changeId,
        status: "waiting_for_runtime",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        fileAttribution: attribution.status,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary: attribution.reason,
        observedAt,
      };
    }

    if (
      attribution.status === "unverified_missing_files" &&
      input.origin === "external_agent"
    ) {
      return {
        changeId: input.changeId,
        status: "inconclusive",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        fileAttribution: attribution.status,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary:
          "External verification observation omitted appliedFiles; file attribution cannot be proven.",
        observedAt,
      };
    }

    const { newErrors, suspectedLayoutAnomalies } = diffObservedEvents(
      obs.events,
      baselineSet
    );

    if (newErrors.length > 0 || suspectedLayoutAnomalies.length > 0) {
      const parts: string[] = [];
      if (newErrors.length > 0) {
        parts.push(`${newErrors.length} new runtime/compile error(s)`);
      }
      if (suspectedLayoutAnomalies.length > 0) {
        parts.push(
          `${suspectedLayoutAnomalies.length} suspected new layout anomal(y/ies)`
        );
      }
      return {
        changeId: input.changeId,
        status: "regression_detected",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        fileAttribution: attribution.status,
        newErrors,
        suspectedLayoutAnomalies,
        summary: `Observed ${parts.join(" and ")} relative to baseline${crossedFullReload ? " (across full page reload)" : ""}.`,
        observedAt,
      };
    }

    return {
      changeId: input.changeId,
      status: "checks_passed",
      tabId: obs.tabId,
      documentId: obs.documentId,
      crossedFullReload,
      fileAttribution: attribution.status,
      newErrors: [],
      suspectedLayoutAnomalies: [],
      summary: `No new runtime errors or suspected layout anomalies observed within the check window${crossedFullReload ? " (across full page reload)" : ""}; manual visual review is still required.`,
      observedAt,
    };
  }
}
