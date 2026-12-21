/**
 * Drawer section builders. Each function returns a detached DOM section built
 * from the shared overlay state; mutations go through the injected actions.
 */
import type { ObservationDeliveryFailure } from "@pev/protocol";
import type { ExternalSessionObservationRejection } from "./external-session-observer.js";
import {
  CHECKS_PASSED_HONESTY_NOTICE,
  HANDOFF_AGENT_MESSAGE,
  VERIFICATION_STATUS_META,
  isSharedSourceGateBlocked,
  requiresSharedSourceConfirmation,
  resolveUndoableChangeId,
  type OverlayDrawerContext,
} from "./overlay-state.js";
import { renderEditorsSection } from "./overlay-editors-section.js";

function collectVerificationDeliveryFailures(
  ctx: OverlayDrawerContext
): ObservationDeliveryFailure[] {
  const failures: ObservationDeliveryFailure[] = [];
  const seen = new Set<string>();
  const add = (
    failure: ObservationDeliveryFailure,
    fallbackId?: string
  ): void => {
    const verificationId = failure.verificationId ?? fallbackId;
    const key = [
      verificationId ?? "",
      failure.kind,
      failure.sequence.documentGeneration,
      failure.sequence.updateRound,
      failure.sequence.eventSeq,
      failure.attempts,
      failure.failedAt,
      failure.reason,
    ].join("|");
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    failures.push({
      ...(verificationId !== undefined ? { verificationId } : {}),
      kind: failure.kind,
      sequence: { ...failure.sequence },
      attempts: failure.attempts,
      reason: failure.reason,
      failedAt: failure.failedAt,
    });
  };

  if (ctx.state.verification?.deliveryFailure) {
    add(ctx.state.verification.deliveryFailure, ctx.state.verification.changeId);
  }
  for (const failure of ctx.state.externalDeliveryFailures) {
    add(failure);
  }
  return failures;
}

function renderDeliveryFailureAlert(
  doc: Document,
  failures: readonly ObservationDeliveryFailure[]
): HTMLElement {
  const alert = doc.createElement("div");
  alert.className = "alert";
  alert.dataset.kind = "warning";
  alert.dataset.pevAlert = "delivery-failure";

  const heading = doc.createElement("div");
  heading.style.fontWeight = "700";
  heading.textContent =
    failures.length === 1
      ? "Observation delivery permanently failed"
      : `Observation delivery permanently failed (${failures.length})`;
  alert.appendChild(heading);

  for (const failure of failures) {
    const item = doc.createElement("div");
    item.className = "mono";
    item.style.marginTop = "4px";
    item.style.color = "#fde68a";
    const id = failure.verificationId ?? "unknown";
    const seq = `(${failure.sequence.documentGeneration},${failure.sequence.updateRound},${failure.sequence.eventSeq})`;
    item.textContent = `${id} • ${failure.kind} • seq=${seq} • attempts=${failure.attempts} — ${failure.reason}`;
    alert.appendChild(item);
  }

  return alert;
}

function renderObservationRejectionAlert(
  doc: Document,
  rejections: readonly ExternalSessionObservationRejection[]
): HTMLElement {
  const alert = doc.createElement("div");
  alert.className = "alert";
  alert.dataset.kind = "warning";
  alert.dataset.pevAlert = "observation-rejected";

  const heading = doc.createElement("div");
  heading.style.fontWeight = "700";
  heading.textContent =
    rejections.length === 1
      ? "Runtime observation not accepted by Daemon"
      : `Runtime observations not accepted by Daemon (${rejections.length})`;
  alert.appendChild(heading);

  for (const rejection of rejections) {
    const item = doc.createElement("div");
    item.className = "mono";
    item.style.marginTop = "4px";
    item.style.color = "#fde68a";
    const seq = `(${rejection.sequence.documentGeneration},${rejection.sequence.updateRound},${rejection.sequence.eventSeq})`;
    const statusSuffix = rejection.evidenceStatus
      ? ` • server=${rejection.evidenceStatus}`
      : "";
    item.textContent = `${rejection.verificationId} • ${rejection.category} • reason=${rejection.reason} • seq=${seq}${statusSuffix}`;
    alert.appendChild(item);
  }

  return alert;
}

/**
 * Builds every drawer section for the current overlay state in render order.
 * The caller owns the drawer body element; this builder only creates nodes.
 */
export function renderDrawerSections(ctx: OverlayDrawerContext): HTMLElement[] {
  const { doc, state } = ctx;
  const sections: HTMLElement[] = [];

  // 1. Selection & Capability section
  sections.push(renderSelectionSection(ctx));

  // 1b. Matched `.agent/skill` Feature Context & Verifiable Invariants (metadata-only)
  if (
    state.selection?.featureContext &&
    (state.selection.featureContext.skills.length > 0 ||
      state.selection.featureContext.invariants.length > 0)
  ) {
    sections.push(renderFeatureContextSection(ctx));
  }

  // 2. Fast-path Editors OR Agent Handoff Notice
  if (state.selection && state.inspected) {
    if (state.selection.capability.canPlan) {
      sections.push(renderEditorsSection(ctx));
    } else {
      sections.push(renderHandoffSection(ctx));
    }
  }

  // 3. Edit / Undo alerts
  if (state.editError) {
    const alert = doc.createElement("div");
    alert.className = "alert";
    alert.dataset.pevAlert = "edit-error";
    alert.textContent = state.editError.handoffRecommended
      ? `${state.editError.message} — ${HANDOFF_AGENT_MESSAGE}`
      : state.editError.message;
    sections.push(alert);
  }

  if (state.undoAlert) {
    const alert = doc.createElement("div");
    alert.className = "alert";
    alert.dataset.kind = state.undoAlert.kind;
    alert.dataset.pevAlert =
      state.undoAlert.kind === "conflict" ? "undo-conflict" : "undo-status";
    alert.textContent = state.undoAlert.message;
    sections.push(alert);
  }

  // 4. 8-State & Multi-Dimensional Verification Evidence Panel
  sections.push(renderVerificationSection(ctx));

  // 5. L1 Undo & Transaction History Panel
  sections.push(renderJournalSection(ctx));

  return sections;
}

export function renderFeatureContextSection(ctx: OverlayDrawerContext): HTMLElement {
  const card = ctx.doc.createElement("section");
  card.className = "card";
  card.dataset.pevSection = "feature-context";

  const title = ctx.doc.createElement("div");
  title.className = "card-title";
  title.textContent = "Matched Feature Context (.agent/skill)";
  card.appendChild(title);

  const featureContext = ctx.state.selection?.featureContext;
  if (!featureContext) {
    return card;
  }

  if (featureContext.skills.length > 0) {
    const list = ctx.doc.createElement("div");
    list.style.display = "flex";
    list.style.flexDirection = "column";
    list.style.gap = "6px";
    for (const skill of featureContext.skills) {
      const row = ctx.doc.createElement("div");
      row.dataset.pevFeatureSkill = skill.path;
      row.style.fontSize = "12px";
      row.style.color = "#e2e8f0";
      const heading = skill.title ? ` — ${skill.title}` : "";
      row.textContent = `${skill.path}${heading} [${skill.matchedBy.join(", ")} · ${skill.source}]`;
      list.appendChild(row);
    }
    card.appendChild(list);
  }

  if (featureContext.invariants.length > 0) {
    const invWrap = ctx.doc.createElement("div");
    invWrap.style.display = "flex";
    invWrap.style.flexDirection = "column";
    invWrap.style.gap = "4px";
    for (const inv of featureContext.invariants) {
      const invEl = ctx.doc.createElement("div");
      invEl.dataset.pevInvariant = inv.id;
      invEl.style.fontSize = "11px";
      invEl.style.color = inv.severity === "critical" ? "#fbbf24" : "#cbd5e1";
      invEl.textContent = `[${inv.severity}] ${inv.id}: ${inv.description}`;
      invWrap.appendChild(invEl);
    }
    card.appendChild(invWrap);
  }

  const hint = ctx.doc.createElement("div");
  hint.className = "empty-muted";
  hint.style.fontSize = "11px";
  hint.textContent =
    "Metadata only (browser channel). Pull full Skill text via pev_get_feature_context (MCP).";
  card.appendChild(hint);

  return card;
}

export function renderSelectionSection(ctx: OverlayDrawerContext): HTMLElement {
  const card = ctx.doc.createElement("section");
  card.className = "card";
  card.dataset.pevSection = "selection";

  const title = ctx.doc.createElement("div");
  title.className = "card-title";
  title.textContent = "Selection & Source Impact";
  card.appendChild(title);

  if (!ctx.state.selection || !ctx.state.inspected) {
    const empty = ctx.doc.createElement("div");
    empty.className = "empty-muted";
    empty.textContent =
      "Click \"Point. Edit. Verify. • Pick\" (or press Alt+Shift+P) to inspect an element on this page.";
    card.appendChild(empty);
    return card;
  }

  const { anchor, instance, capability } = ctx.state.selection;

  const badges = ctx.doc.createElement("div");
  badges.className = "badges";

  const tagBadge = ctx.doc.createElement("span");
  tagBadge.className = "badge";
  tagBadge.dataset.pevRole = "selected-tag";
  tagBadge.textContent = `<${ctx.state.inspected.tagName}>`;

  const fwBadge = ctx.doc.createElement("span");
  fwBadge.className = "badge";
  fwBadge.textContent = anchor.framework;

  const confBadge = ctx.doc.createElement("span");
  confBadge.className = "badge";
  confBadge.dataset.pevRole = "confidence-badge";
  confBadge.dataset.tone =
    anchor.confidence === "exact_ast" ? "success" : "warn";
  confBadge.textContent = anchor.confidence;

  badges.appendChild(tagBadge);
  badges.appendChild(fwBadge);
  badges.appendChild(confBadge);
  card.appendChild(badges);

  // Owner chain breadcrumb
  if (instance.ownerChain.length > 0) {
    const chainEl = ctx.doc.createElement("div");
    chainEl.className = "mono";
    chainEl.dataset.pevRole = "owner-chain";
    chainEl.textContent = `Components: ${instance.ownerChain
      .map((f) => f.component)
      .join(" › ")}`;
    card.appendChild(chainEl);
  }

  // File + UTF-16 range
  const locEl = ctx.doc.createElement("div");
  locEl.className = "mono";
  locEl.dataset.pevRole = "source-location";
  locEl.textContent = `${anchor.file} [${anchor.range[0]}, ${anchor.range[1]})`;
  card.appendChild(locEl);

  // STRICT SEPARATION: Observed page instances vs Static import referrers
  const metricsGrid = ctx.doc.createElement("div");
  metricsGrid.className = "metrics-grid";

  const observedBox = ctx.doc.createElement("div");
  observedBox.className = "metric-box";
  observedBox.dataset.pevMetric = "observed-instances";
  const obsLabel = ctx.doc.createElement("div");
  obsLabel.className = "metric-label";
  obsLabel.textContent = "Observed instances (this page)";
  const obsVal = ctx.doc.createElement("div");
  obsVal.className = "metric-value";
  obsVal.textContent = `Observed instances (this page): ${capability.observedInstances}`;
  observedBox.appendChild(obsLabel);
  observedBox.appendChild(obsVal);

  const staticBox = ctx.doc.createElement("div");
  staticBox.className = "metric-box";
  staticBox.dataset.pevMetric = "static-referrers";
  const staticLabel = ctx.doc.createElement("div");
  staticLabel.className = "metric-label";
  staticLabel.textContent = "Static import referrers";
  const staticVal = ctx.doc.createElement("div");
  staticVal.className = "metric-value";
  const staticCount =
    ctx.state.impact?.count ?? capability.staticReferrers;
  staticVal.textContent =
    staticCount === null
      ? "Static import referrers: N/A"
      : `Static import referrers: ${staticCount} files`;
  staticBox.appendChild(staticLabel);
  staticBox.appendChild(staticVal);

  metricsGrid.appendChild(observedBox);
  metricsGrid.appendChild(staticBox);
  card.appendChild(metricsGrid);

  if (ctx.state.impact && ctx.state.impact.referrers.length > 0) {
    const refList = ctx.doc.createElement("div");
    refList.className = "mono";
    refList.dataset.pevRole = "static-referrer-files";
    refList.textContent = `Importers: ${ctx.state.impact.referrers.join(", ")}`;
    card.appendChild(refList);
  }

  // Shared-Source Confirmation Gate
  if (requiresSharedSourceConfirmation(ctx.state)) {
    const gate = ctx.doc.createElement("div");
    gate.className = "gate-banner";
    gate.dataset.pevSection = "shared-source-gate";

    const warnText = ctx.doc.createElement("div");
    warnText.dataset.pevRole = "shared-source-warning";
    warnText.textContent = `修改共享源码，将影响当前观察到的 ${capability.observedInstances} 个实例`;

    const label = ctx.doc.createElement("label");
    label.className = "gate-checkbox";

    const checkbox = ctx.doc.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = ctx.state.sharedSourceConfirmed;
    checkbox.dataset.pevInput = "confirm-shared-source";
    checkbox.addEventListener("change", () => {
      ctx.state.sharedSourceConfirmed = checkbox.checked;
      ctx.state.editError = null;
      ctx.actions.renderDrawer();
    });

    const cbText = ctx.doc.createElement("span");
    cbText.textContent = `Confirm editing shared source affecting ${capability.observedInstances} observed instances`;

    label.appendChild(checkbox);
    label.appendChild(cbText);

    gate.appendChild(warnText);
    gate.appendChild(label);
    card.appendChild(gate);
  }

  return card;
}

export function renderHandoffSection(ctx: OverlayDrawerContext): HTMLElement {
  const box = ctx.doc.createElement("section");
  box.className = "handoff-box";
  box.dataset.pevSection = "agent-handoff";

  const title = ctx.doc.createElement("strong");
  title.textContent = HANDOFF_AGENT_MESSAGE;

  const reason = ctx.doc.createElement("div");
  reason.dataset.pevRole = "handoff-reason";
  reason.textContent =
    ctx.state.selection?.capability.reason ||
    "Fast-path editing is disabled for this node (dynamic expression, low confidence, or locator-only framework).";

  const meta = ctx.doc.createElement("div");
  meta.className = "mono";
  if (ctx.state.selection) {
    meta.textContent = `sourceId=${ctx.state.selection.anchor.sourceId} • file=${ctx.state.selection.anchor.file}`;
  }

  box.appendChild(title);
  box.appendChild(reason);
  box.appendChild(meta);
  return box;
}

export function renderVerificationSection(ctx: OverlayDrawerContext): HTMLElement {
  const card = ctx.doc.createElement("section");
  card.className = "card";
  card.dataset.pevSection = "verification-panel";

  const title = ctx.doc.createElement("div");
  title.className = "card-title";
  title.textContent = "Runtime Verification Evidence";
  card.appendChild(title);

  const deliveryFailures = collectVerificationDeliveryFailures(ctx);
  if (deliveryFailures.length > 0) {
    card.appendChild(renderDeliveryFailureAlert(ctx.doc, deliveryFailures));
  }

  const rejections: ExternalSessionObservationRejection[] = [
    ...ctx.state.externalObservationRejections,
  ];
  if (
    ctx.state.verification?.lastObservationRejection &&
    !rejections.some(
      (item) =>
        item.verificationId === ctx.state.verification?.changeId &&
        item.reason === ctx.state.verification?.lastObservationRejection?.reason
    )
  ) {
    const rec = ctx.state.verification.lastObservationRejection;
    rejections.push({
      verificationId: ctx.state.verification.changeId,
      category: "other",
      reason: rec.reason,
      sequence: rec.sequence ?? {
        documentGeneration: 0,
        updateRound: 0,
        eventSeq: 0,
      },
      rejectedAt: rec.rejectedAt,
      evidenceStatus: ctx.state.verification.status,
    });
  }
  if (rejections.length > 0) {
    card.appendChild(renderObservationRejectionAlert(ctx.doc, rejections));
  }

  if (!ctx.state.verification) {
    const empty = ctx.doc.createElement("div");
    empty.className = "empty-muted";
    empty.textContent =
      "No active verification evidence yet. Apply an edit to track per-changeId runtime verification.";
    card.appendChild(empty);
    return card;
  }

  const ev = ctx.state.verification;
  const meta = VERIFICATION_STATUS_META[ev.status];

  const badges = ctx.doc.createElement("div");
  badges.className = "badges";

  const statusBadge = ctx.doc.createElement("span");
  statusBadge.className = "badge";
  statusBadge.dataset.pevVerificationStatus = ev.status;
  statusBadge.dataset.tone = meta.tone;
  statusBadge.textContent = `${meta.label} (${ev.status})`;
  badges.appendChild(statusBadge);

  if (ev.crossedFullReload) {
    const reloadBadge = ctx.doc.createElement("span");
    reloadBadge.className = "badge";
    reloadBadge.dataset.pevBadge = "crossed-full-reload";
    reloadBadge.dataset.tone = "warn";
    reloadBadge.textContent = "Crossed Full Reload";
    badges.appendChild(reloadBadge);
  }

  const changeBadge = ctx.doc.createElement("span");
  changeBadge.className = "badge";
  changeBadge.textContent = ev.changeId;
  badges.appendChild(changeBadge);

  card.appendChild(badges);

  const summary = ctx.doc.createElement("div");
  summary.dataset.pevRole = "verification-summary";
  summary.textContent = ev.summary;
  card.appendChild(summary);

  if (ev.status === "multiple_tabs" && ev.availableTabs && ev.availableTabs.length > 0) {
    const tabsNote = ctx.doc.createElement("div");
    tabsNote.className = "mono";
    tabsNote.textContent = `Connected tabs: ${ev.availableTabs.join(", ")}`;
    card.appendChild(tabsNote);
  }

  // Explicit honesty reminder for `checks_passed`
  if (ev.status === "checks_passed") {
    const honesty = ctx.doc.createElement("div");
    honesty.className = "honesty-note";
    honesty.dataset.pevNotice = "human-confirmation";
    honesty.textContent = CHECKS_PASSED_HONESTY_NOTICE;
    card.appendChild(honesty);
  }

  // Separate List 1: Runtime / Compile Errors (`newErrors`)
  const errorsHeading = ctx.doc.createElement("div");
  errorsHeading.className = "label";
  errorsHeading.textContent = `Runtime / Compile Errors (${ev.newErrors.length})`;
  card.appendChild(errorsHeading);

  const errorsList = ctx.doc.createElement("ul");
  errorsList.className = "ev-list";
  errorsList.dataset.pevList = "new-errors";
  if (ev.newErrors.length === 0) {
    const li = ctx.doc.createElement("li");
    li.className = "empty-muted";
    li.textContent = "None observed relative to baseline.";
    errorsList.appendChild(li);
  } else {
    for (const err of ev.newErrors) {
      const li = ctx.doc.createElement("li");
      li.className = "ev-item";
      li.dataset.kind = "error";
      li.textContent = `[${err.kind}] ${err.message}`;
      errorsList.appendChild(li);
    }
  }
  card.appendChild(errorsList);

  // Separate List 2: Suspected Layout Anomalies (`suspectedLayoutAnomalies`)
  const layoutHeading = ctx.doc.createElement("div");
  layoutHeading.className = "label";
  layoutHeading.textContent = `Suspected Layout Anomalies (${ev.suspectedLayoutAnomalies.length})`;
  card.appendChild(layoutHeading);

  const layoutList = ctx.doc.createElement("ul");
  layoutList.className = "ev-list";
  layoutList.dataset.pevList = "layout-anomalies";
  if (ev.suspectedLayoutAnomalies.length === 0) {
    const li = ctx.doc.createElement("li");
    li.className = "empty-muted";
    li.textContent = "No suspected layout anomalies detected.";
    layoutList.appendChild(li);
  } else {
    for (const anomaly of ev.suspectedLayoutAnomalies) {
      const li = ctx.doc.createElement("li");
      li.className = "ev-item";
      li.dataset.kind = "layout";
      const selectorSuffix = anomaly.elementSelector
        ? ` (${anomaly.elementSelector})`
        : "";
      li.textContent = `${anomaly.message}${selectorSuffix}`;
      layoutList.appendChild(li);
    }
  }
  card.appendChild(layoutList);

  return card;
}

export function renderJournalSection(ctx: OverlayDrawerContext): HTMLElement {
  const card = ctx.doc.createElement("section");
  card.className = "card";
  card.dataset.pevSection = "journal-panel";

  const header = ctx.doc.createElement("div");
  header.className = "card-title";

  const titleText = ctx.doc.createElement("span");
  titleText.textContent = `L1 Transaction History (${ctx.state.journalEntries.length})`;
  header.appendChild(titleText);

  const latestUndoable = resolveUndoableChangeId(ctx.state);
  if (latestUndoable) {
    const quickUndo = ctx.doc.createElement("button");
    quickUndo.type = "button";
    quickUndo.className = "btn btn-danger";
    quickUndo.dataset.pevAction = "undo-last";
    quickUndo.textContent = "L1 Undo Last";
    quickUndo.addEventListener("click", () => {
      void ctx.actions.performUndo(latestUndoable);
    });
    header.appendChild(quickUndo);
  }

  card.appendChild(header);

  if (ctx.state.journalEntries.length === 0) {
    const empty = ctx.doc.createElement("div");
    empty.className = "empty-muted";
    empty.textContent = "No L1 edit transactions recorded yet.";
    card.appendChild(empty);
    return card;
  }

  // Display newest-first in the drawer while keeping #journalEntries oldest-first internally
  for (const entry of [...ctx.state.journalEntries].reverse()) {
    const row = ctx.doc.createElement("div");
    row.className = "journal-item";
    row.dataset.pevJournalEntry = entry.changeId;

    const info = ctx.doc.createElement("div");
    info.className = "journal-info";

    const desc = ctx.doc.createElement("div");
    desc.textContent = entry.plan.description || entry.plan.operation;

    const meta = ctx.doc.createElement("div");
    meta.className = "mono";
    meta.textContent = `${entry.file} • ${entry.status} • ${entry.changeId}`;

    info.appendChild(desc);
    info.appendChild(meta);
    row.appendChild(info);

    if (entry.status === "committed") {
      const undoBtn = ctx.doc.createElement("button");
      undoBtn.type = "button";
      undoBtn.className = "btn btn-danger";
      undoBtn.dataset.pevAction = "undo-entry";
      undoBtn.dataset.changeId = entry.changeId;
      undoBtn.textContent = "L1 Undo";
      undoBtn.addEventListener("click", () => {
        void ctx.actions.performUndo(entry.changeId);
      });
      row.appendChild(undoBtn);
    }

    card.appendChild(row);
  }

  return card;
}
