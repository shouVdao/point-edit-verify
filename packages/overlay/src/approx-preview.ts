/**
 * Browser-safe approximate preview utility for Tailwind class tokens and
 * inline style drag previews.
 *
 * When a Tailwind utility class has not yet been compiled into the active CSS
 * stylesheet by Vite/Tailwind JIT, we detect that computed styles did not change,
 * apply a best-effort inline approximation, and explicitly flag `isApproximate: true`
 * so the UI displays the honest approximate-preview notice.
 */

export const APPROXIMATE_PREVIEW_LABEL =
  "近似预览 (Approximate Preview — final render verified after disk write)";

const SPACING_SCALE: Readonly<Record<string, string>> = {
  "0": "0px",
  "0.5": "0.125rem",
  "1": "0.25rem",
  "1.5": "0.375rem",
  "2": "0.5rem",
  "2.5": "0.625rem",
  "3": "0.75rem",
  "3.5": "0.875rem",
  "4": "1rem",
  "5": "1.25rem",
  "6": "1.5rem",
  "7": "1.75rem",
  "8": "2rem",
  "9": "2.25rem",
  "10": "2.5rem",
  "12": "3rem",
  "14": "3.5rem",
  "16": "4rem",
  "20": "5rem",
  "24": "6rem",
};

const COLOR_SCALE: Readonly<Record<string, string>> = {
  white: "#ffffff",
  black: "#000000",
  transparent: "transparent",
  "slate-50": "#f8fafc",
  "slate-100": "#f1f5f9",
  "slate-200": "#e2e8f0",
  "slate-500": "#64748b",
  "slate-700": "#334155",
  "slate-800": "#1e293b",
  "slate-900": "#0f172a",
  "gray-100": "#f3f4f6",
  "gray-200": "#e5e7eb",
  "gray-500": "#6b7280",
  "gray-700": "#374151",
  "gray-900": "#111827",
  "red-500": "#ef4444",
  "red-600": "#dc2626",
  "orange-500": "#f97316",
  "amber-500": "#f59e0b",
  "yellow-500": "#eab308",
  "green-500": "#22c55e",
  "green-600": "#16a34a",
  "emerald-500": "#10b981",
  "emerald-600": "#059669",
  "teal-500": "#14b8a6",
  "blue-500": "#3b82f6",
  "blue-600": "#2563eb",
  "blue-700": "#1d4ed8",
  "indigo-500": "#6366f1",
  "indigo-600": "#4f46e5",
  "purple-500": "#a855f7",
  "pink-500": "#ec4899",
};

const FONT_SIZE_SCALE: Readonly<Record<string, string>> = {
  xs: "0.75rem",
  sm: "0.875rem",
  base: "1rem",
  lg: "1.125rem",
  xl: "1.25rem",
  "2xl": "1.5rem",
  "3xl": "1.875rem",
  "4xl": "2.25rem",
  "5xl": "3rem",
};

const FONT_WEIGHT_SCALE: Readonly<Record<string, string>> = {
  thin: "100",
  light: "300",
  normal: "400",
  medium: "500",
  semibold: "600",
  bold: "700",
  extrabold: "800",
};

const RADIUS_SCALE: Readonly<Record<string, string>> = {
  none: "0px",
  sm: "0.125rem",
  "": "0.25rem",
  md: "0.375rem",
  lg: "0.5rem",
  xl: "0.75rem",
  "2xl": "1rem",
  full: "9999px",
};

const COMPUTED_STYLE_PROBE_PROPS = [
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
  "backgroundColor",
  "color",
  "fontSize",
  "fontWeight",
  "borderRadius",
  "opacity",
  "gap",
  "display",
] as const;

export interface PreviewSessionHandle {
  readonly isApproximate: boolean;
  readonly compiledInCss: boolean;
  restore: () => void;
}

/**
 * Strips leading Tailwind responsive/state prefixes (e.g. `md:p-6` -> `p-6`)
 * strictly for local approximate preview rendering.
 */
function stripUtilityPrefixes(token: string): string {
  const parts = token.trim().split(":");
  return parts[parts.length - 1] ?? token.trim();
}

/**
 * Maps common static Tailwind tokens to approximate inline CSS properties
 * when the utility class is not yet present in the dev stylesheet.
 */
export function resolveApproximateTailwindStyles(
  rawToken: string
): Record<string, string> | null {
  const token = stripUtilityPrefixes(rawToken);
  if (token.length === 0) {
    return null;
  }

  // Arbitrary value helper: e.g. p-[24px], bg-[#123456], text-[18px]
  const arbitraryMatch = /^(p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap|bg|text|rounded)-\[([^\]]+)\]$/.exec(
    token
  );
  if (arbitraryMatch) {
    const prefix = arbitraryMatch[1]!;
    const value = arbitraryMatch[2]!;
    switch (prefix) {
      case "p":
        return { padding: value };
      case "px":
        return { paddingLeft: value, paddingRight: value };
      case "py":
        return { paddingTop: value, paddingBottom: value };
      case "pt":
        return { paddingTop: value };
      case "pr":
        return { paddingRight: value };
      case "pb":
        return { paddingBottom: value };
      case "pl":
        return { paddingLeft: value };
      case "m":
        return { margin: value };
      case "mx":
        return { marginLeft: value, marginRight: value };
      case "my":
        return { marginTop: value, marginBottom: value };
      case "mt":
        return { marginTop: value };
      case "mr":
        return { marginRight: value };
      case "mb":
        return { marginBottom: value };
      case "ml":
        return { marginLeft: value };
      case "gap":
        return { gap: value };
      case "bg":
        return { backgroundColor: value };
      case "text":
        return value.startsWith("#") || value.startsWith("rgb") || value.startsWith("hsl")
          ? { color: value }
          : { fontSize: value };
      case "rounded":
        return { borderRadius: value };
      default:
        return null;
    }
  }

  const spacingMatch = /^(p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|gap)-(.+)$/.exec(
    token
  );
  if (spacingMatch) {
    const prefix = spacingMatch[1]!;
    const scaleKey = spacingMatch[2]!;
    const spacingValue = SPACING_SCALE[scaleKey];
    if (spacingValue) {
      switch (prefix) {
        case "p":
          return { padding: spacingValue };
        case "px":
          return { paddingLeft: spacingValue, paddingRight: spacingValue };
        case "py":
          return { paddingTop: spacingValue, paddingBottom: spacingValue };
        case "pt":
          return { paddingTop: spacingValue };
        case "pr":
          return { paddingRight: spacingValue };
        case "pb":
          return { paddingBottom: spacingValue };
        case "pl":
          return { paddingLeft: spacingValue };
        case "m":
          return { margin: spacingValue };
        case "mx":
          return { marginLeft: spacingValue, marginRight: spacingValue };
        case "my":
          return { marginTop: spacingValue, marginBottom: spacingValue };
        case "mt":
          return { marginTop: spacingValue };
        case "mr":
          return { marginRight: spacingValue };
        case "mb":
          return { marginBottom: spacingValue };
        case "ml":
          return { marginLeft: spacingValue };
        case "gap":
          return { gap: spacingValue };
        default:
          break;
      }
    }
  }

  if (token.startsWith("bg-")) {
    const colorVal = COLOR_SCALE[token.slice(3)];
    if (colorVal) {
      return { backgroundColor: colorVal };
    }
  }

  if (token.startsWith("text-")) {
    const suffix = token.slice(5);
    const sizeVal = FONT_SIZE_SCALE[suffix];
    if (sizeVal) {
      return { fontSize: sizeVal };
    }
    const colorVal = COLOR_SCALE[suffix];
    if (colorVal) {
      return { color: colorVal };
    }
  }

  if (token.startsWith("font-")) {
    const weightVal = FONT_WEIGHT_SCALE[token.slice(5)];
    if (weightVal) {
      return { fontWeight: weightVal };
    }
  }

  if (token === "rounded" || token.startsWith("rounded-")) {
    const suffix = token === "rounded" ? "" : token.slice(8);
    const radiusVal = RADIUS_SCALE[suffix];
    if (radiusVal) {
      return { borderRadius: radiusVal };
    }
  }

  if (token.startsWith("opacity-")) {
    const num = Number(token.slice(8));
    if (Number.isFinite(num) && num >= 0 && num <= 100) {
      return { opacity: String(num / 100) };
    }
  }

  if (token === "flex") return { display: "flex" };
  if (token === "inline-flex") return { display: "inline-flex" };
  if (token === "grid") return { display: "grid" };
  if (token === "block") return { display: "block" };
  if (token === "hidden") return { display: "none" };

  return null;
}

function snapshotComputedStyles(element: Element): Record<string, string> {
  const win = element.ownerDocument?.defaultView;
  if (!win || typeof win.getComputedStyle !== "function") {
    return {};
  }
  try {
    const computed = win.getComputedStyle(element);
    const snap: Record<string, string> = {};
    for (const prop of COMPUTED_STYLE_PROBE_PROPS) {
      snap[prop] = computed[prop] ?? "";
    }
    return snap;
  } catch {
    return {};
  }
}

function didComputedStyleChange(
  before: Record<string, string>,
  after: Record<string, string>
): boolean {
  for (const prop of COMPUTED_STYLE_PROBE_PROPS) {
    if ((before[prop] ?? "") !== (after[prop] ?? "")) {
      return true;
    }
  }
  return false;
}

/**
 * Applies a reversible preview of a Tailwind class replacement on `element`.
 * Detects whether the target token is already compiled in CSS; if not, applies
 * approximate inline styling and reports `isApproximate: true`.
 */
export function applyTailwindClassPreview(
  element: Element,
  previousToken: string | undefined,
  nextToken: string
): PreviewSessionHandle {
  const originalClassAttr = element.getAttribute("class");
  const htmlEl = element as HTMLElement;
  const originalStyleAttr = element.getAttribute("style");

  const beforeStyles = snapshotComputedStyles(element);

  if (previousToken && previousToken.trim().length > 0) {
    element.classList.remove(previousToken.trim());
  }
  const trimmedNext = nextToken.trim();
  if (trimmedNext.length > 0) {
    element.classList.add(trimmedNext);
  }

  const afterStyles = snapshotComputedStyles(element);
  const compiledInCss = didComputedStyleChange(beforeStyles, afterStyles);

  if (!compiledInCss && htmlEl.style) {
    const approxStyles = resolveApproximateTailwindStyles(trimmedNext);
    if (approxStyles) {
      for (const [prop, value] of Object.entries(approxStyles)) {
        (htmlEl.style as unknown as Record<string, string>)[prop] = value;
      }
    }
  }

  const restore = (): void => {
    if (originalClassAttr === null) {
      element.removeAttribute("class");
    } else {
      element.setAttribute("class", originalClassAttr);
    }

    if (originalStyleAttr === null) {
      element.removeAttribute("style");
    } else {
      element.setAttribute("style", originalStyleAttr);
    }
  };

  return {
    isApproximate: !compiledInCss,
    compiledInCss,
    restore,
  };
}

/**
 * Applies a reversible inline style preview directly on `element.style`.
 */
export function applyInlineStylePreview(
  element: Element,
  property: string,
  value: string
): PreviewSessionHandle {
  const originalStyleAttr = element.getAttribute("style");
  const htmlEl = element as HTMLElement;

  if (htmlEl.style) {
    (htmlEl.style as unknown as Record<string, string>)[property] = value;
  }

  return {
    isApproximate: true,
    compiledInCss: false,
    restore: () => {
      if (originalStyleAttr === null) {
        element.removeAttribute("style");
      } else {
        element.setAttribute("style", originalStyleAttr);
      }
    },
  };
}
