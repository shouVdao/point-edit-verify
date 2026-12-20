import type {
  FrontendFileStateIssue,
  IngestedExternalEvidence,
  ObservationDeliveryFailure,
  RuntimeBaseline,
  RuntimeEvent,
  RuntimeObservation,
  VerifiableInvariantRef,
  VerificationDimensionKind,
  VerificationEvidence,
  VerificationOrigin,
  VerificationPlan,
  WriteAuditReport,
} from "@pev/protocol";
import {
  buildMultiDimensionalSummary,
  type SessionInvalidationState,
} from "./summary-verdict.js";
import { evaluateHmrFileAttribution } from "./hmr-attribution.js";

export interface SupersedeExternalEvidenceOptions {
  reason: string;
  at?: string;
  /** Optional explicit dimensions to mark superseded; when omitted, inferred from driftedFiles or all applicable dimensions. */
  dimensions?: readonly VerificationDimensionKind[];
  /** Optional project-relative drifted file paths; only evidence bound to those files is superseded. */
  driftedFiles?: readonly string[];
}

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
  /** Optional explicit session invalidation state (e.g. expired tombstone or explicit drift). */
  sessionInvalidation?: SessionInvalidationState;
  /** Optional project-relative files detected as drifted since prior passing evidence was recorded. */
  driftedFiles?: readonly string[];
  /**
   * Optional flag indicating that all modified frontend watched files for this session
   * already have confirmed version hashes on disk (used to evaluate wildcard full reloads).
   */
  hasConfirmedVersionEvidence?: boolean;
  /**
   * Optional list of watched frontend files modified relative to session baseline that have
   * not yet been confirmed by browser HMR observation (v0.3 S2).
   */
  unconfirmedModifiedFiles?: readonly string[];
  /**
   * Optional list of watched frontend files whose previously observed content hash no longer
   * matches live disk (including delayed v1 observations arriving after v2 was saved) (v0.3 S2).
   */
  staleObservedFiles?: readonly string[];
  /**
   * Optional list of watched frontend file anomalies (deleted, unreadable, uncovered_baseline,
   * missing_version_binding) that prevent silently returning checks_passed (v0.3 S2).
   */
  frontendFileStateIssues?: readonly FrontendFileStateIssue[];
  /**
   * Optional active unrecovered permanent observation delivery failure reported by Overlay (v0.3 S5).
   */
  deliveryFailure?: ObservationDeliveryFailure;
  now?: () => string;
}

function cloneDeliveryFailure(
  failure: ObservationDeliveryFailure
): ObservationDeliveryFailure {
  return {
    ...(failure.verificationId !== undefined
      ? { verificationId: failure.verificationId }
      : {}),
    kind: failure.kind,
    sequence: { ...failure.sequence },
    attempts: failure.attempts,
    reason: failure.reason,
    failedAt: failure.failedAt,
  };
}

function formatDeliveryFailureSummary(
  failure: ObservationDeliveryFailure
): string {
  const seq = `(${failure.sequence.documentGeneration},${failure.sequence.updateRound},${failure.sequence.eventSeq})`;
  return `Browser observation delivery permanently failed (${failure.kind}, seq=${seq}, attempts=${failure.attempts}): ${failure.reason}`;
}

function formatFrontendFileStateIssuesSummary(
  issues: readonly FrontendFileStateIssue[]
): string {
  const formatted = issues.map((issue) => `${issue.file} [${issue.kind}]`);
  return `Frontend file verification is inconclusive due to watched file state issue(s): ${formatted.join(", ")}.`;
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
    const cloned = structuredClone(evidence);
    if (cloned.lifecycleStatus === undefined) {
      cloned.lifecycleStatus = "active";
    }
    existing.push(cloned);
    // Keep bounded per changeId
    if (existing.length > 32) {
      existing.splice(0, existing.length - 32);
    }
    this.externalEvidences.set(evidence.changeId, existing);
  }

  getExternalEvidence(changeId: string): readonly IngestedExternalEvidence[] {
    return this.externalEvidences.get(changeId) ?? [];
  }

  /**
   * Returns only external evidence entries that are still active for the current
   * workspace version (excluding records marked `lifecycleStatus: "superseded"`).
   */
  getActiveExternalEvidence(
    changeId: string
  ): readonly IngestedExternalEvidence[] {
    return (this.externalEvidences.get(changeId) ?? []).filter(
      (ev) => ev.lifecycleStatus !== "superseded"
    );
  }

  /**
   * Marks matching active external evidence records as `superseded` while preserving
   * them in history so prior passing reports are never silently reused after code drift.
   */
  supersedeExternalEvidence(
    changeId: string,
    options: SupersedeExternalEvidenceOptions
  ): number {
    const existing = this.externalEvidences.get(changeId);
    if (!existing || existing.length === 0) {
      return 0;
    }
    const at = options.at ?? new Date().toISOString();
    const driftedSet =
      options.driftedFiles && options.driftedFiles.length > 0
        ? new Set(options.driftedFiles)
        : null;
    let updatedCount = 0;

    for (const ev of existing) {
      const hasTests =
        ev.tests.length > 0 ||
        ev.provenance.source === "vitest_json" ||
        (ev.attributionStatus !== "verified_match" &&
          ev.contractCheck === undefined);
      const hasContract =
        ev.contractCheck !== undefined ||
        ev.provenance.source === "openapi_diff";

      let affectedDims: VerificationDimensionKind[] | undefined;
      if (options.dimensions && options.dimensions.length > 0) {
        affectedDims = [...options.dimensions];
      } else if (driftedSet) {
        const hashedFiles = Object.keys(ev.provenance.fileHashes);
        const testAffected =
          hasTests && hashedFiles.some((file) => driftedSet.has(file));
        const contractFile = ev.contractCheck?.contractFile;
        const contractAffected =
          hasContract &&
          (contractFile && contractFile in ev.provenance.fileHashes
            ? driftedSet.has(contractFile)
            : hashedFiles.some((file) => driftedSet.has(file)));

        if (!testAffected && !contractAffected) {
          continue;
        }
        const dims: VerificationDimensionKind[] = [];
        if (testAffected) {
          dims.push("external_tests", "invariants");
        }
        if (contractAffected) {
          dims.push("api_contract");
        }
        // Only scope supersededDimensions when a combined test+contract record has
        // one unaffected category (e.g. code changed while OpenAPI contract did not).
        if (hasTests && hasContract && !(testAffected && contractAffected)) {
          affectedDims = dims;
        }
      }

      const wasActive = ev.lifecycleStatus !== "superseded";
      ev.lifecycleStatus = "superseded";
      ev.supersededAt = at;
      ev.supersededReason = options.reason;
      if (affectedDims) {
        const merged = new Set<VerificationDimensionKind>([
          ...(ev.supersededDimensions ?? []),
          ...affectedDims,
        ]);
        const coversTests =
          !hasTests ||
          (merged.has("external_tests") && merged.has("invariants"));
        const coversContract = !hasContract || merged.has("api_contract");
        if (coversTests && coversContract) {
          delete ev.supersededDimensions;
        } else {
          ev.supersededDimensions = Array.from(merged);
        }
      } else {
        delete ev.supersededDimensions;
      }

      if (wasActive) {
        updatedCount += 1;
      }
    }

    return updatedCount;
  }

  /**
   * Restores `lifecycleStatus: "active"` on matching superseded records when live disk
   * hashes return to cryptographically match the recorded evidence without explicit invalidation.
   */
  reactivateExternalEvidence(
    changeId: string,
    predicate: (evidence: IngestedExternalEvidence) => boolean
  ): number {
    const existing = this.externalEvidences.get(changeId);
    if (!existing || existing.length === 0) {
      return 0;
    }
    let restoredCount = 0;
    for (const ev of existing) {
      if (ev.lifecycleStatus === "superseded" && predicate(ev)) {
        ev.lifecycleStatus = "active";
        delete ev.supersededAt;
        delete ev.supersededReason;
        delete ev.supersededDimensions;
        restoredCount += 1;
      }
    }
    return restoredCount;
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

  getRegisteredInvariants(changeId: string): readonly VerifiableInvariantRef[] {
    return this.registeredInvariants.get(changeId) ?? [];
  }

  recordWriteAudit(changeId: string, report: WriteAuditReport): void {
    this.writeAudits.set(changeId, structuredClone(report));
  }

  getWriteAudit(changeId: string): WriteAuditReport | undefined {
    return this.writeAudits.get(changeId);
  }

  /** Returns true iff ANY internal verifier map currently retains state for `changeId`. */
  hasChange(changeId: string): boolean {
    return (
      this.baselines.has(changeId) ||
      this.verificationPlans.has(changeId) ||
      this.externalEvidences.has(changeId) ||
      this.registeredInvariants.has(changeId) ||
      this.writeAudits.has(changeId)
    );
  }

  /** Atomically disposes ALL internal verifier maps for `changeId` to prevent TTL/eviction leaks. */
  disposeChange(changeId: string): boolean {
    const existed = this.hasChange(changeId);
    this.baselines.delete(changeId);
    this.verificationPlans.delete(changeId);
    this.externalEvidences.delete(changeId);
    this.registeredInvariants.delete(changeId);
    this.writeAudits.delete(changeId);
    return existed;
  }

  /** Atomically clears all tracked verification state across every internal map. */
  clear(): void {
    this.baselines.clear();
    this.verificationPlans.clear();
    this.externalEvidences.clear();
    this.registeredInvariants.clear();
    this.writeAudits.clear();
  }

  evaluate(input: EvaluateVerificationInput): VerificationEvidence {
    const raw = this.evaluateCore(input);
    const deliveryFailure =
      raw.deliveryFailure ??
      (input.deliveryFailure
        ? cloneDeliveryFailure(input.deliveryFailure)
        : undefined);
    const enrichedRaw: VerificationEvidence =
      deliveryFailure && !raw.deliveryFailure
        ? { ...raw, deliveryFailure }
        : raw;
    const origin = input.origin ?? "pev_fast_path";
    const externalEvidence = this.externalEvidences.get(input.changeId);
    const invariants = this.registeredInvariants.get(input.changeId);
    const writeAudit = this.writeAudits.get(input.changeId);
    const plan = this.verificationPlans.get(input.changeId);

    return {
      ...enrichedRaw,
      summaryDimensions: buildMultiDimensionalSummary(enrichedRaw, {
        origin,
        ...(externalEvidence ? { externalEvidence } : {}),
        ...(invariants ? { invariants } : {}),
        ...(writeAudit ? { writeAudit } : {}),
        ...(plan ? { plan } : {}),
        ...(input.activeBaselineVersion !== undefined
          ? { activeBaselineVersion: input.activeBaselineVersion }
          : {}),
        ...(input.sessionInvalidation !== undefined
          ? { sessionInvalidation: input.sessionInvalidation }
          : {}),
        ...(input.driftedFiles !== undefined
          ? { driftedFiles: input.driftedFiles }
          : {}),
        ...(deliveryFailure ? { deliveryFailure } : {}),
      }),
    };
  }

  private evaluateCore(input: EvaluateVerificationInput): VerificationEvidence {
    const now = input.now ?? (() => new Date().toISOString());
    const observedAt = input.observation?.observedAt ?? now();
    const baseline = this.baselines.get(input.changeId);

    // Preserve already-recorded (baseline + observation/deliveryFailure) browser evidence even if
    // the tab heartbeat later expires (e.g. >30s TTL while backend tests run) so confirmed checks_passed,
    // regression_detected, or permanent delivery failure evidence is never lost.
    if (
      input.connectedTabIds.length === 0 &&
      !(baseline && (input.observation || input.deliveryFailure))
    ) {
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
      !input.observation &&
      !input.deliveryFailure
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
      if (input.deliveryFailure) {
        return {
          changeId: input.changeId,
          status: "inconclusive",
          tabId: resolvedTabId ?? input.connectedTabIds[0],
          documentId: baseline?.documentId,
          crossedFullReload: false,
          newErrors: [],
          suspectedLayoutAnomalies: [],
          deliveryFailure: cloneDeliveryFailure(input.deliveryFailure),
          ...(input.frontendFileStateIssues &&
          input.frontendFileStateIssues.length > 0
            ? {
                frontendFileStateIssues: input.frontendFileStateIssues.map(
                  (issue) => ({ ...issue })
                ),
              }
            : {}),
          summary: formatDeliveryFailureSummary(input.deliveryFailure),
          observedAt: input.deliveryFailure.failedAt || observedAt,
        };
      }
      const blockingPreObsIssues = (input.frontendFileStateIssues ?? []).filter(
        (issue) => issue.kind === "deleted" || issue.kind === "unreadable"
      );
      if (blockingPreObsIssues.length > 0) {
        return {
          changeId: input.changeId,
          status: "inconclusive",
          tabId: resolvedTabId ?? input.connectedTabIds[0],
          documentId: baseline?.documentId,
          crossedFullReload: false,
          newErrors: [],
          suspectedLayoutAnomalies: [],
          frontendFileStateIssues: input.frontendFileStateIssues!.map(
            (issue) => ({ ...issue })
          ),
          summary: formatFrontendFileStateIssuesSummary(
            input.frontendFileStateIssues!
          ),
          observedAt,
        };
      }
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
      const newCompileErrors = obs.events.filter(
        (event) =>
          event.kind === "compile_error" && !baselineSet.has(event.fingerprint)
      );
      if (newCompileErrors.length > 0) {
        const { newErrors, suspectedLayoutAnomalies } = diffObservedEvents(
          obs.events,
          baselineSet
        );
        const explicitCompileFiles: string[] = [];
        const seenCompileFiles = new Set<string>();
        for (const ev of newCompileErrors) {
          const sf = ev.sourceFile?.trim();
          if (sf && sf !== "*" && !seenCompileFiles.has(sf)) {
            seenCompileFiles.add(sf);
            explicitCompileFiles.push(sf);
          }
        }
        if (obs.appliedFiles) {
          for (const af of obs.appliedFiles) {
            const trimmed = af.trim();
            if (trimmed && trimmed !== "*" && !seenCompileFiles.has(trimmed)) {
              seenCompileFiles.add(trimmed);
              explicitCompileFiles.push(trimmed);
            }
          }
        }

        if (baseline && baseline.expectedFiles.length > 0) {
          if (explicitCompileFiles.length > 0) {
            const compileAttr = evaluateHmrFileAttribution({
              appliedFiles: explicitCompileFiles,
              expectedFiles: baseline.expectedFiles,
              crossedFullReload: false,
              ...(input.projectRoot !== undefined
                ? { projectRoot: input.projectRoot }
                : {}),
              ...(input.origin !== undefined ? { origin: input.origin } : {}),
            });
            if (compileAttr.status === "mismatched") {
              return {
                changeId: input.changeId,
                status: "waiting_for_runtime",
                tabId: obs.tabId,
                documentId: obs.documentId,
                crossedFullReload,
                fileAttribution: "mismatched",
                compileErrorAttribution: "unrelated_file",
                newErrors: [],
                suspectedLayoutAnomalies: [],
                summary: `Observed compile error in unrelated file(s) (${explicitCompileFiles.join(", ")}); not attributed as a regression of this change.`,
                observedAt,
              };
            }
            if (compileAttr.status === "unprovable_absolute_path") {
              return {
                changeId: input.changeId,
                status: "inconclusive",
                tabId: obs.tabId,
                documentId: obs.documentId,
                crossedFullReload,
                fileAttribution: "unprovable_absolute_path",
                compileErrorAttribution: "page_blocked_unattributable",
                newErrors,
                suspectedLayoutAnomalies,
                summary:
                  "Page build is blocked by a compile error whose absolute source path could not be proven against expectedFiles without projectRoot.",
                observedAt,
              };
            }
          } else if (input.origin === "external_agent") {
            return {
              changeId: input.changeId,
              status: "inconclusive",
              tabId: obs.tabId,
              documentId: obs.documentId,
              crossedFullReload,
              compileErrorAttribution: "page_blocked_unattributable",
              newErrors,
              suspectedLayoutAnomalies,
              summary:
                "Page build/HMR is blocked by a compile error with no attributable source file; cannot determine whether this change introduced the regression.",
              observedAt,
            };
          }
        }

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
          ...(explicitCompileFiles.length > 0 ? { fileAttribution: "matched" } : {}),
          compileErrorAttribution: "attributed_regression",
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
      ...(input.origin !== undefined ? { origin: input.origin } : {}),
      ...(input.hasConfirmedVersionEvidence !== undefined
        ? { hasConfirmedVersionEvidence: input.hasConfirmedVersionEvidence }
        : {}),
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

    if (attribution.status === "full_reload_unattributed") {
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

    if (
      input.frontendFileStateIssues &&
      input.frontendFileStateIssues.length > 0
    ) {
      const hasMissingVersionBinding = input.frontendFileStateIssues.some(
        (issue) => issue.kind === "missing_version_binding"
      );
      return {
        changeId: input.changeId,
        status: "inconclusive",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        fileAttribution: hasMissingVersionBinding
          ? "missing_version_binding"
          : attribution.status,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        frontendFileStateIssues: input.frontendFileStateIssues.map((issue) => ({
          ...issue,
        })),
        ...(input.deliveryFailure
          ? { deliveryFailure: cloneDeliveryFailure(input.deliveryFailure) }
          : {}),
        summary: formatFrontendFileStateIssuesSummary(
          input.frontendFileStateIssues
        ),
        observedAt,
      };
    }

    if (input.staleObservedFiles && input.staleObservedFiles.length > 0) {
      return {
        changeId: input.changeId,
        status: "inconclusive",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        fileAttribution: attribution.status,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        ...(input.deliveryFailure
          ? { deliveryFailure: cloneDeliveryFailure(input.deliveryFailure) }
          : {}),
        summary: `Observed browser runtime version is stale relative to live disk for file(s): ${input.staleObservedFiles.join(", ")}.`,
        observedAt,
      };
    }

    if (input.deliveryFailure) {
      return {
        changeId: input.changeId,
        status: "inconclusive",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        fileAttribution: attribution.status,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        deliveryFailure: cloneDeliveryFailure(input.deliveryFailure),
        summary: formatDeliveryFailureSummary(input.deliveryFailure),
        observedAt,
      };
    }

    if (
      input.unconfirmedModifiedFiles &&
      input.unconfirmedModifiedFiles.length > 0
    ) {
      return {
        changeId: input.changeId,
        status: "waiting_for_runtime",
        tabId: obs.tabId,
        documentId: obs.documentId,
        crossedFullReload,
        fileAttribution: attribution.status,
        newErrors: [],
        suspectedLayoutAnomalies: [],
        summary: `Waiting for browser runtime confirmation of additional modified file(s): ${input.unconfirmedModifiedFiles.join(", ")}.`,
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
