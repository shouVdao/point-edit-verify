import type {
  RectSnapshot,
  RuntimeInstance,
  SourceAnchor,
} from "@pev/protocol";
import {
  PEV_LOC_ATTR,
  decodePevLoc,
  pevLocToAnchor,
} from "@pev/core/loc";
import {
  getReactFiberFromElement,
  inspectReactDomElement,
} from "@pev/adapter-react/runtime";
import {
  getVueParentComponent,
  getVueVNode,
  inspectVueDomElement,
} from "@pev/adapter-vue/runtime";

export const PEV_OVERLAY_TAG = "pev-overlay-root";
export const PEV_CRASH_RESCUE_TAG = "pev-crash-rescue";
export const PEV_UI_ATTR = "data-pev-ui";

export interface InspectElementContext {
  tabId: string;
  documentId: string;
  instanceId?: string;
}

export interface InspectedElementResult {
  element: Element;
  tagName: string;
  anchor: SourceAnchor;
  instance: RuntimeInstance;
  observedInstances: number;
  classTokens: string[];
  inlineStyleText: string;
  directTextContent: string | null;
}

/**
 * Returns true if `node` belongs to the Point. Edit. Verify. overlay or Crash Rescue UI
 * (including descendants inside their Shadow DOM trees).
 */
export function isPevUiElement(node: Node | null | undefined): boolean {
  let current: Node | null | undefined = node;
  let guard = 0;

  while (current && guard < 128) {
    guard += 1;
    if (current.nodeType === 1) {
      const el = current as Element;
      const tag = el.tagName?.toLowerCase() ?? "";
      if (
        tag === PEV_OVERLAY_TAG ||
        tag === PEV_CRASH_RESCUE_TAG ||
        el.getAttribute(PEV_UI_ATTR) === "true"
      ) {
        return true;
      }
    }

    if (current.parentNode) {
      current = current.parentNode;
      continue;
    }

    // Cross ShadowRoot host boundary if inside the Point. Edit. Verify. Shadow DOM
    const host = (current as ShadowRoot).host;
    if (host) {
      current = host;
      continue;
    }

    break;
  }

  return false;
}

function toElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== "object") {
    return null;
  }
  const node = target as Node;
  if (node.nodeType === 1) {
    return node as Element;
  }
  if (node.nodeType === 3 && node.parentElement) {
    return node.parentElement;
  }
  return null;
}

/**
 * Finds the closest inspectable element starting from a DOM event target:
 * 1. Ignores any element inside `<pev-overlay-root>` or `<pev-crash-rescue>`.
 * 2. Prefers the nearest ancestor (or self) carrying a valid `data-pev-loc` attribute.
 * 3. Falls back to the nearest element with React Fiber or Vue 3 internal hooks so
 *    low-confidence `owner_stack` selection still works for Agent handoff.
 */
export function findInspectableElement(
  target: EventTarget | null
): Element | null {
  const start = toElement(target);
  if (!start || isPevUiElement(start)) {
    return null;
  }

  // Pass 1: closest element with valid `data-pev-loc`
  let current: Element | null = start;
  let hops = 0;
  while (current && hops < 64) {
    hops += 1;
    if (isPevUiElement(current)) {
      return null;
    }
    const attr = current.getAttribute(PEV_LOC_ATTR);
    if (attr && decodePevLoc(attr) !== null) {
      return current;
    }
    current = current.parentElement;
  }

  // Pass 2: fallback to React Fiber / Vue internal hook for owner_stack handoff
  current = start;
  hops = 0;
  while (current && hops < 64) {
    hops += 1;
    if (isPevUiElement(current)) {
      return null;
    }
    const tag = current.tagName.toLowerCase();
    if (tag === "html" || tag === "body") {
      break;
    }
    if (
      getReactFiberFromElement(current) !== null ||
      getVueParentComponent(current) !== null ||
      getVueVNode(current) !== null
    ) {
      return current;
    }
    current = current.parentElement;
  }

  return null;
}

function readRectSnapshot(element: Element): RectSnapshot {
  if (typeof element.getBoundingClientRect === "function") {
    const rect = element.getBoundingClientRect();
    return {
      x: Number.isFinite(rect.x) ? rect.x : 0,
      y: Number.isFinite(rect.y) ? rect.y : 0,
      width: Number.isFinite(rect.width) ? rect.width : 0,
      height: Number.isFinite(rect.height) ? rect.height : 0,
      top: Number.isFinite(rect.top) ? rect.top : 0,
      right: Number.isFinite(rect.right) ? rect.right : 0,
      bottom: Number.isFinite(rect.bottom) ? rect.bottom : 0,
      left: Number.isFinite(rect.left) ? rect.left : 0,
    };
  }
  return {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  };
}

function countGenericObservedInstances(
  element: Element,
  rawAttr: string,
  sourceId: string
): { count: number; index: number } {
  const doc = element.ownerDocument;
  if (!doc || typeof doc.querySelectorAll !== "function") {
    return { count: 1, index: 0 };
  }
  const nodes = doc.querySelectorAll(`[${PEV_LOC_ATTR}]`);
  let count = 0;
  let index = -1;
  for (let i = 0; i < nodes.length; i += 1) {
    const candidate = nodes[i]!;
    if (isPevUiElement(candidate)) {
      continue;
    }
    const attr = candidate.getAttribute(PEV_LOC_ATTR);
    if (!attr) {
      continue;
    }
    let matches = attr === rawAttr;
    if (!matches) {
      const decoded = decodePevLoc(attr);
      if (decoded && decoded.id === sourceId) {
        matches = true;
      }
    }
    if (matches) {
      if (candidate === element) {
        index = count;
      }
      count += 1;
    }
  }
  if (count === 0) {
    return { count: 1, index: 0 };
  }
  return { count, index: index >= 0 ? index : 0 };
}

function extractDirectTextContent(element: Element): string | null {
  let hasElementChild = false;
  let text = "";
  const children = element.childNodes;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!;
    if (child.nodeType === 1) {
      hasElementChild = true;
    } else if (child.nodeType === 3) {
      text += child.textContent ?? "";
    }
  }
  if (hasElementChild) {
    return null;
  }
  return text;
}

function extractClassTokens(element: Element): string[] {
  const raw = element.getAttribute("class") ?? "";
  return raw
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/**
 * Framework-agnostic DOM element inspector.
 *
 * - Decodes `data-pev-loc` via `@pev/core/loc` and dispatches to
 *   `inspectReactDomElement` or `inspectVueDomElement` based on `payload.fw`.
 * - When `data-pev-loc` is absent, probes React Fiber and Vue 3 internal
 *   hooks so low-confidence `owner_stack` anchors still work for Agent handoff.
 */
export function inspectDomElement(
  element: Element,
  context: InspectElementContext
): InspectedElementResult | null {
  if (isPevUiElement(element)) {
    return null;
  }

  const rawLoc = element.getAttribute(PEV_LOC_ATTR);
  const decodedLoc = rawLoc ? decodePevLoc(rawLoc) : null;

  let anchor: SourceAnchor | null = null;
  let instance: RuntimeInstance | null = null;
  let observedInstances = 0;

  if (decodedLoc && rawLoc) {
    if (decodedLoc.fw === "react") {
      const result = inspectReactDomElement(element, context);
      anchor = result.anchor;
      instance = result.instance;
      observedInstances = result.observedInstances;
    } else if (decodedLoc.fw === "vue3" || decodedLoc.fw === "vue") {
      const result = inspectVueDomElement(element, context);
      anchor = result.anchor;
      instance = result.instance;
      observedInstances = result.observedInstances;
    } else {
      anchor = pevLocToAnchor(decodedLoc);
      const counted = countGenericObservedInstances(
        element,
        rawLoc,
        anchor.sourceId
      );
      observedInstances = counted.count;
      instance = {
        instanceId:
          context.instanceId ??
          `${context.tabId}:${context.documentId}:${anchor.sourceId}#${counted.index}`,
        sourceId: anchor.sourceId,
        tabId: context.tabId,
        documentId: context.documentId,
        ownerChain: [],
        rect: readRectSnapshot(element),
      };
    }
  } else {
    // Low-confidence fallback without compile-time instrumentation
    if (getReactFiberFromElement(element) !== null) {
      const result = inspectReactDomElement(element, context);
      anchor = result.anchor;
      instance = result.instance;
      observedInstances = result.observedInstances;
    } else if (
      getVueParentComponent(element) !== null ||
      getVueVNode(element) !== null
    ) {
      const result = inspectVueDomElement(element, context);
      anchor = result.anchor;
      instance = result.instance;
      observedInstances = result.observedInstances;
    }
  }

  if (!anchor || !instance) {
    return null;
  }

  return {
    element,
    tagName: element.tagName.toLowerCase(),
    anchor,
    instance,
    observedInstances,
    classTokens: extractClassTokens(element),
    inlineStyleText: element.getAttribute("style") ?? "",
    directTextContent: extractDirectTextContent(element),
  };
}
