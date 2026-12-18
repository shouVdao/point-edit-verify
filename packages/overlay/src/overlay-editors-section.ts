import type { ResponsiveIntent } from "@pev/protocol";
import {
  APPROXIMATE_PREVIEW_LABEL,
  applyInlineStylePreview,
  applyTailwindClassPreview,
} from "./approx-preview.js";
import {
  STYLE_PROPERTY_CONFIGS,
  isSharedSourceGateBlocked,
  parseNumericStyleValue,
  type OverlayDrawerContext,
} from "./overlay-state.js";

/**
 * Fast-path editor builders for the drawer: Tailwind class tokens, inline
 * style slider/drag preview, and static text. Pure DOM construction; all
 * state mutation goes through the shared OverlayState and drawer actions.
 */

export function renderEditorsSection(ctx: OverlayDrawerContext): HTMLElement {
  const container = ctx.doc.createElement("section");
  container.className = "card";
  container.dataset.pevSection = "editors";

  const title = ctx.doc.createElement("div");
  title.className = "card-title";
  title.textContent = "Fast-Path Editors";
  container.appendChild(title);

  // Approximate Preview Badge (always mounted, shown when approximate preview is active)
  const approxBanner = ctx.doc.createElement("div");
  approxBanner.className = "approx-banner";
  approxBanner.dataset.pevBadge = "approximate-preview";
  approxBanner.hidden = !ctx.state.isApproximatePreviewActive;

  const approxText = ctx.doc.createElement("span");
  approxText.textContent = APPROXIMATE_PREVIEW_LABEL;

  const resetPreviewBtn = ctx.doc.createElement("button");
  resetPreviewBtn.type = "button";
  resetPreviewBtn.className = "btn btn-ghost";
  resetPreviewBtn.dataset.pevAction = "reset-preview";
  resetPreviewBtn.textContent = "Reset";
  resetPreviewBtn.addEventListener("click", () => {
    ctx.actions.clearActivePreview();
    ctx.actions.renderDrawer();
  });

  approxBanner.appendChild(approxText);
  approxBanner.appendChild(resetPreviewBtn);
  container.appendChild(approxBanner);

  const ops = ctx.state.selection?.capability.operations ?? [];
  const gateBlocked = isSharedSourceGateBlocked(ctx.state);

  if (ops.includes("replace_class_token")) {
    container.appendChild(
      renderTailwindEditor(ctx, gateBlocked, approxBanner)
    );
  }

  if (ops.includes("replace_style_property")) {
    container.appendChild(
      renderStyleEditor(ctx, gateBlocked, approxBanner)
    );
  }

  if (ops.includes("replace_text")) {
    container.appendChild(renderTextEditor(ctx, gateBlocked));
  }

  return container;
}

function renderTailwindEditor(
  ctx: OverlayDrawerContext,
  gateBlocked: boolean,
  approxBanner: HTMLElement
): HTMLElement {
  const wrap = ctx.doc.createElement("div");
  wrap.className = "field-row";
  wrap.dataset.pevEditor = "tailwind";

  const heading = ctx.doc.createElement("div");
  heading.className = "label";
  heading.textContent = "Tailwind Class Editor";
  wrap.appendChild(heading);

  const prevInput = ctx.doc.createElement("input");
  prevInput.type = "text";
  prevInput.placeholder = "Previous token (optional, e.g. p-4)";
  prevInput.dataset.pevInput = "class-prev";

  const nextInput = ctx.doc.createElement("input");
  nextInput.type = "text";
  nextInput.placeholder = "Next token (e.g. p-6 or bg-emerald-600)";
  nextInput.dataset.pevInput = "class-next";

  // Current class tokens as clickable chips
  if (ctx.state.inspected && ctx.state.inspected.classTokens.length > 0) {
    const chips = ctx.doc.createElement("div");
    chips.className = "chips";
    for (const token of ctx.state.inspected.classTokens) {
      const chip = ctx.doc.createElement("button");
      chip.type = "button";
      chip.className = "chip";
      chip.textContent = token;
      chip.addEventListener("click", () => {
        prevInput.value = token;
      });
      chips.appendChild(chip);
    }
    wrap.appendChild(chips);
  }

  const tokenGrid = ctx.doc.createElement("div");
  tokenGrid.className = "field-grid";
  tokenGrid.appendChild(prevInput);
  tokenGrid.appendChild(nextInput);
  wrap.appendChild(tokenGrid);

  // Explicit Responsive Intent & Breakpoint selector (never guessed from viewport!)
  const respGrid = ctx.doc.createElement("div");
  respGrid.className = "field-grid";

  const intentSelect = ctx.doc.createElement("select");
  intentSelect.dataset.pevInput = "responsive-intent";
  intentSelect.setAttribute("aria-label", "Responsive Intent");
  const intentOptions: Array<{ value: ResponsiveIntent; label: string }> = [
    { value: "base", label: "base (all viewports)" },
    { value: "active_breakpoint", label: "active_breakpoint" },
    { value: "add_breakpoint_override", label: "add_breakpoint_override" },
  ];
  for (const opt of intentOptions) {
    const el = ctx.doc.createElement("option");
    el.value = opt.value;
    el.textContent = opt.label;
    intentSelect.appendChild(el);
  }

  const bpSelect = ctx.doc.createElement("select");
  bpSelect.dataset.pevInput = "breakpoint-prefix";
  bpSelect.setAttribute("aria-label", "Breakpoint Prefix");
  for (const bp of ["", "sm", "md", "lg", "xl", "2xl"]) {
    const el = ctx.doc.createElement("option");
    el.value = bp;
    el.textContent = bp === "" ? "No breakpoint" : `${bp}:`;
    bpSelect.appendChild(el);
  }

  respGrid.appendChild(intentSelect);
  respGrid.appendChild(bpSelect);
  wrap.appendChild(respGrid);

  const btnRow = ctx.doc.createElement("div");
  btnRow.className = "btn-row";

  const previewBtn = ctx.doc.createElement("button");
  previewBtn.type = "button";
  previewBtn.className = "btn btn-ghost";
  previewBtn.dataset.pevAction = "preview-class";
  previewBtn.textContent = "Preview Class";
  previewBtn.addEventListener("click", () => {
    const nextToken = nextInput.value.trim();
    if (!nextToken || !ctx.state.inspected) {
      return;
    }
    ctx.actions.clearActivePreview();
    const bp = bpSelect.value.trim();
    const previewToken =
      bp && !nextToken.includes(":") ? `${bp}:${nextToken}` : nextToken;
    const handle = applyTailwindClassPreview(
      ctx.state.inspected.element,
      prevInput.value.trim() || undefined,
      previewToken
    );
    ctx.state.activePreview = handle;
    ctx.state.isApproximatePreviewActive = handle.isApproximate;
    approxBanner.hidden = !handle.isApproximate;
  });

  const applyBtn = ctx.doc.createElement("button");
  applyBtn.type = "button";
  applyBtn.className = "btn";
  applyBtn.dataset.pevAction = "apply-class";
  applyBtn.disabled = gateBlocked;
  applyBtn.textContent = "Apply Class";
  applyBtn.addEventListener("click", () => {
    const nextToken = nextInput.value.trim();
    if (!nextToken) {
      return;
    }
    const previousToken = prevInput.value.trim();
    const responsiveIntent = intentSelect.value as ResponsiveIntent;
    const breakpointPrefix = bpSelect.value.trim();
    void ctx.actions.commitEdit({
      operation: "replace_class_token",
      ...(previousToken ? { previousToken } : {}),
      nextToken,
      responsiveIntent,
      ...(breakpointPrefix ? { breakpointPrefix } : {}),
    });
  });

  btnRow.appendChild(previewBtn);
  btnRow.appendChild(applyBtn);
  wrap.appendChild(btnRow);

  return wrap;
}

function renderStyleEditor(
  ctx: OverlayDrawerContext,
  gateBlocked: boolean,
  approxBanner: HTMLElement
): HTMLElement {
  const wrap = ctx.doc.createElement("div");
  wrap.className = "field-row";
  wrap.dataset.pevEditor = "style";

  const heading = ctx.doc.createElement("div");
  heading.className = "label";
  heading.textContent = "Inline Style Editor & Drag Preview";
  wrap.appendChild(heading);

  const grid = ctx.doc.createElement("div");
  grid.className = "field-grid";

  const propSelect = ctx.doc.createElement("select");
  propSelect.dataset.pevInput = "style-property";
  for (const [key, cfg] of Object.entries(STYLE_PROPERTY_CONFIGS)) {
    const opt = ctx.doc.createElement("option");
    opt.value = key;
    opt.textContent = cfg.label;
    propSelect.appendChild(opt);
  }
  propSelect.value = ctx.state.styleDragProperty;

  const valueInput = ctx.doc.createElement("input");
  valueInput.type = "text";
  valueInput.dataset.pevInput = "style-value";

  const slider = ctx.doc.createElement("input");
  slider.type = "range";
  slider.dataset.pevInput = "style-slider";

  const syncSliderForProperty = (propName: string): void => {
    const cfg =
      STYLE_PROPERTY_CONFIGS[propName] ?? STYLE_PROPERTY_CONFIGS["padding"]!;
    slider.hidden = !cfg.supportsSlider;
    slider.min = String(cfg.min);
    slider.max = String(cfg.max);
    slider.step = String(cfg.step);

    const el = ctx.state.inspected?.element as HTMLElement | undefined;
    const currentInline = el?.style
      ? ((el.style as unknown as Record<string, string>)[propName] ?? "")
      : "";
    if (cfg.supportsSlider) {
      const numeric = parseNumericStyleValue(currentInline, cfg.defaultNumeric);
      slider.value = String(numeric);
      valueInput.value = `${numeric}${cfg.unit}`;
    } else {
      valueInput.value = currentInline || "#4f46e5";
    }
    ctx.state.styleDragProperty = propName;
    ctx.state.styleDragValue = valueInput.value;
  };

  syncSliderForProperty(propSelect.value);

  propSelect.addEventListener("change", () => {
    syncSliderForProperty(propSelect.value);
  });

  const applyDragPreview = (): void => {
    const propName = propSelect.value;
    const cfg =
      STYLE_PROPERTY_CONFIGS[propName] ?? STYLE_PROPERTY_CONFIGS["padding"]!;
    const formatted = `${slider.value}${cfg.unit}`;
    valueInput.value = formatted;
    ctx.state.styleDragProperty = propName;
    ctx.state.styleDragValue = formatted;
    ctx.state.styleDragDirty = true;

    if (ctx.state.inspected) {
      if (!ctx.state.activePreview) {
        ctx.state.activePreview = applyInlineStylePreview(
          ctx.state.inspected.element,
          propName,
          formatted
        );
      } else {
        const htmlEl = ctx.state.inspected.element as HTMLElement;
        if (htmlEl.style) {
          (htmlEl.style as unknown as Record<string, string>)[propName] =
            formatted;
        }
      }
      ctx.state.isApproximatePreviewActive = true;
      approxBanner.hidden = false;
    }
  };

  const commitDragIfDirty = (): void => {
    if (!ctx.state.styleDragDirty) {
      return;
    }
    ctx.state.styleDragDirty = false;
    const propName = ctx.state.styleDragProperty;
    const nextVal = ctx.state.styleDragValue;
    void ctx.actions.commitEdit({
      operation: "replace_style_property",
      property: propName,
      nextValue: nextVal,
    });
  };

  // During drag: ZERO API calls — pure DOM approximate preview!
  slider.addEventListener("pointerdown", () => {
    ctx.state.styleDragDirty = false;
  });
  slider.addEventListener("input", () => {
    applyDragPreview();
  });
  // On release (pointerup or change): commit EXACTLY ONE EditPlan transaction!
  slider.addEventListener("pointerup", () => {
    commitDragIfDirty();
  });
  slider.addEventListener("mouseup", () => {
    commitDragIfDirty();
  });
  slider.addEventListener("change", () => {
    commitDragIfDirty();
  });

  grid.appendChild(propSelect);
  grid.appendChild(valueInput);
  wrap.appendChild(grid);
  wrap.appendChild(slider);

  const applyStyleBtn = ctx.doc.createElement("button");
  applyStyleBtn.type = "button";
  applyStyleBtn.className = "btn";
  applyStyleBtn.dataset.pevAction = "apply-style";
  applyStyleBtn.disabled = gateBlocked;
  applyStyleBtn.textContent = "Apply Style";
  applyStyleBtn.addEventListener("click", () => {
    const nextValue = valueInput.value.trim();
    if (!nextValue) {
      return;
    }
    void ctx.actions.commitEdit({
      operation: "replace_style_property",
      property: propSelect.value,
      nextValue,
    });
  });

  const btnRow = ctx.doc.createElement("div");
  btnRow.className = "btn-row";
  btnRow.appendChild(applyStyleBtn);
  wrap.appendChild(btnRow);

  return wrap;
}

function renderTextEditor(
  ctx: OverlayDrawerContext,
  gateBlocked: boolean
): HTMLElement {
  const wrap = ctx.doc.createElement("div");
  wrap.className = "field-row";
  wrap.dataset.pevEditor = "text";

  const heading = ctx.doc.createElement("div");
  heading.className = "label";
  heading.textContent = "Static Text Editor";
  wrap.appendChild(heading);

  const textInput = ctx.doc.createElement("input");
  textInput.type = "text";
  textInput.dataset.pevInput = "text-value";
  textInput.value = ctx.state.inspected?.directTextContent ?? "";
  textInput.placeholder = "Static text content";

  const applyTextBtn = ctx.doc.createElement("button");
  applyTextBtn.type = "button";
  applyTextBtn.className = "btn";
  applyTextBtn.dataset.pevAction = "apply-text";
  applyTextBtn.disabled = gateBlocked;
  applyTextBtn.textContent = "Apply Text";
  applyTextBtn.addEventListener("click", () => {
    void ctx.actions.commitEdit({
      operation: "replace_text",
      nextText: textInput.value,
      escapeJsxText: true,
    });
  });

  wrap.appendChild(textInput);
  const btnRow = ctx.doc.createElement("div");
  btnRow.className = "btn-row";
  btnRow.appendChild(applyTextBtn);
  wrap.appendChild(btnRow);

  return wrap;
}
