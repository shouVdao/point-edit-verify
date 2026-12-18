import type {
  ComponentFrame,
  RectSnapshot,
  RuntimeInstance,
  SourceAnchor,
} from "@pev/protocol";
import {
  PEV_LOC_ATTR,
  decodePevLoc,
  pevLocToAnchor,
} from "@pev/core/loc";

/**
 * Browser-safe structural types describing Vue 3 internal DOM/component hooks.
 * Encapsulated behind runtime guards so version differences fail safely.
 */
export interface VueInternalComponentType {
  __name?: string;
  name?: string;
  __file?: string;
  displayName?: string;
}

export interface VueInternalVNode {
  type?: unknown;
  props?: Record<string, unknown> | null;
  component?: VueInternalComponentInstance | null;
}

export interface VueInternalComponentInstance {
  uid?: number;
  type?: VueInternalComponentType | ((...args: unknown[]) => unknown);
  parent?: VueInternalComponentInstance | null;
  props?: Record<string, unknown> | null;
  attrs?: Record<string, unknown> | null;
  vnode?: VueInternalVNode | null;
}

interface VueAnnotatedElement extends Element {
  __vueParentComponent?: unknown;
  __vnode?: unknown;
}

export interface VueInspectContext {
  tabId: string;
  documentId: string;
  instanceId?: string;
}

export interface VueInspectResult {
  anchor: SourceAnchor | null;
  instance: RuntimeInstance;
  observedInstances: number;
}

const MAX_DOM_ANCESTOR_HOPS = 64;
const MAX_COMPONENT_CHAIN_DEPTH = 128;

const INTERNAL_VNODE_PROP_KEYS = new Set<string>([
  PEV_LOC_ATTR,
  "key",
  "ref",
  "ref_for",
  "ref_key",
]);

let fallbackInstanceCounter = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Type guard for Vue 3 internal component instances attached to DOM nodes via
 * `__vueParentComponent` or VNodes via `vnode.component`.
 */
export function isVueComponentInstance(
  value: unknown
): value is VueInternalComponentInstance {
  if (!isRecord(value)) {
    return false;
  }
  return (
    "type" in value ||
    "parent" in value ||
    "props" in value ||
    "vnode" in value
  );
}

/**
 * Type guard for Vue 3 internal VNode objects attached to DOM nodes via `__vnode`.
 */
export function isVueVNode(value: unknown): value is VueInternalVNode {
  if (!isRecord(value)) {
    return false;
  }
  return "type" in value || "props" in value || "component" in value;
}

/**
 * Safely reads a DOM element's internal Vue 3 `__vnode` hook if present.
 */
export function getVueVNode(element: Element): VueInternalVNode | null {
  try {
    const raw = (element as VueAnnotatedElement).__vnode;
    return isVueVNode(raw) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Safely reads the nearest enclosing Vue 3 component instance (`__vueParentComponent`)
 * starting from `element` and walking up `parentElement` if needed (e.g. for `v-html`).
 */
export function getVueParentComponent(
  element: Element
): VueInternalComponentInstance | null {
  let current: Element | null = element;
  let hops = 0;

  while (current && hops < MAX_DOM_ANCESTOR_HOPS) {
    hops += 1;
    try {
      const annotated = current as VueAnnotatedElement;
      if (isVueComponentInstance(annotated.__vueParentComponent)) {
        return annotated.__vueParentComponent;
      }
      const vnode = annotated.__vnode;
      if (isVueVNode(vnode) && isVueComponentInstance(vnode.component)) {
        return vnode.component;
      }
    } catch {
      return null;
    }
    current = current.parentElement;
  }

  return null;
}

function describeValueType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    return "undefined";
  }

  const kind = typeof value;
  if (kind !== "object") {
    return kind;
  }

  if (Array.isArray(value)) {
    return "Array";
  }
  if (value instanceof Date) {
    return "Date";
  }
  if (value instanceof RegExp) {
    return "RegExp";
  }
  if (value instanceof Map) {
    return "Map";
  }
  if (value instanceof Set) {
    return "Set";
  }
  if (value instanceof Promise) {
    return "Promise";
  }
  if (ArrayBuffer.isView(value)) {
    const ctorName = value.constructor?.name;
    return typeof ctorName === "string" && ctorName.length > 0
      ? ctorName
      : "TypedArray";
  }

  try {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto === null || proto === Object.prototype) {
      return "Object";
    }
    const ctor = (proto as { constructor?: unknown }).constructor;
    if (
      typeof ctor === "function" &&
      typeof ctor.name === "string" &&
      ctor.name.length > 0
    ) {
      return ctor.name;
    }
  } catch {
    return "Object";
  }

  return "Object";
}

/**
 * Converts an arbitrary Vue props object into a sanitized `key -> type name` map.
 * Never retains, stringifies, or leaks raw prop values (PII/tokens/secrets).
 */
export function sanitizeVuePropsShape(props: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isRecord(props)) {
    return result;
  }

  let keys: string[];
  try {
    keys = Object.keys(props);
  } catch {
    return result;
  }

  for (const key of keys) {
    let typeName = "unknown";
    try {
      typeName = describeValueType(props[key]);
    } catch {
      typeName = "unknown";
    }
    Object.defineProperty(result, key, {
      value: typeName,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return result;
}

function normalizeComponentFile(rawFile: unknown): string {
  if (typeof rawFile !== "string" || rawFile.length === 0) {
    return "";
  }
  return rawFile.replace(/\\/g, "/");
}

function extractComponentFrame(
  instance: VueInternalComponentInstance
): ComponentFrame {
  const rawType = instance.type;
  let componentName = "AnonymousComponent";
  let file = "";

  if (typeof rawType === "function") {
    const fnType = rawType as {
      __name?: unknown;
      displayName?: unknown;
      name?: unknown;
      __file?: unknown;
    };
    if (typeof fnType.__name === "string" && fnType.__name.length > 0) {
      componentName = fnType.__name;
    } else if (
      typeof fnType.displayName === "string" &&
      fnType.displayName.length > 0
    ) {
      componentName = fnType.displayName;
    } else if (typeof fnType.name === "string" && fnType.name.length > 0) {
      componentName = fnType.name;
    }
    file = normalizeComponentFile(fnType.__file);
  } else if (isRecord(rawType)) {
    const objType = rawType as VueInternalComponentType;
    if (typeof objType.__name === "string" && objType.__name.length > 0) {
      componentName = objType.__name;
    } else if (typeof objType.name === "string" && objType.name.length > 0) {
      componentName = objType.name;
    } else if (
      typeof objType.displayName === "string" &&
      objType.displayName.length > 0
    ) {
      componentName = objType.displayName;
    }
    file = normalizeComponentFile(objType.__file);
  }

  return {
    component: componentName,
    file,
  };
}

/**
 * Walks Vue 3's `__vueParentComponent` -> `.parent` chain and returns component
 * frames ordered from outermost parent to innermost child (`parent -> child`).
 */
export function extractVueOwnerChain(element: Element): ComponentFrame[] {
  const frames: ComponentFrame[] = [];
  const visited = new Set<VueInternalComponentInstance>();

  let current = getVueParentComponent(element);
  let depth = 0;

  while (current && depth < MAX_COMPONENT_CHAIN_DEPTH) {
    if (visited.has(current)) {
      break;
    }
    visited.add(current);
    depth += 1;

    frames.push(extractComponentFrame(current));

    let next: unknown;
    try {
      next = current.parent;
    } catch {
      break;
    }
    current = isVueComponentInstance(next) ? next : null;
  }

  frames.reverse();
  return frames;
}

function captureRectSnapshot(element: Element): RectSnapshot {
  if (typeof element.getBoundingClientRect !== "function") {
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

function countObservedInstances(
  element: Element,
  sourceId: string,
  rawAttr: string
): number {
  const countInRoot = (root: ParentNode | null | undefined): number => {
    if (!root || typeof root.querySelectorAll !== "function") {
      return 0;
    }
    const candidates = root.querySelectorAll(`[${PEV_LOC_ATTR}]`);
    let matches = 0;
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      if (!candidate) {
        continue;
      }
      const attr = candidate.getAttribute(PEV_LOC_ATTR);
      if (!attr) {
        continue;
      }
      if (attr === rawAttr) {
        matches += 1;
        continue;
      }
      const decoded = decodePevLoc(attr);
      if (decoded && decoded.id === sourceId) {
        matches += 1;
      }
    }
    return matches;
  };

  const docCount = countInRoot(element.ownerDocument);
  if (docCount > 0) {
    return docCount;
  }

  if (typeof element.getRootNode === "function") {
    const rootNode = element.getRootNode();
    if (
      rootNode &&
      rootNode !== element.ownerDocument &&
      "querySelectorAll" in rootNode
    ) {
      return countInRoot(rootNode as ParentNode);
    }
  }

  return 0;
}

function filterInternalPropKeys(
  shape: Record<string, string>
): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(shape)) {
    if (INTERNAL_VNODE_PROP_KEYS.has(key)) {
      continue;
    }
    Object.defineProperty(filtered, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return filtered;
}

function extractSanitizedPropsShape(
  element: Element
): Record<string, string> | undefined {
  const ownerComponent = getVueParentComponent(element);
  if (ownerComponent) {
    const declaredShape = sanitizeVuePropsShape(ownerComponent.props);
    if (Object.keys(declaredShape).length > 0) {
      return declaredShape;
    }
    const attrsShape = filterInternalPropKeys(
      sanitizeVuePropsShape(ownerComponent.attrs)
    );
    if (Object.keys(attrsShape).length > 0) {
      return attrsShape;
    }
  }

  const vnode = getVueVNode(element);
  if (vnode?.props) {
    const vnodeShape = filterInternalPropKeys(
      sanitizeVuePropsShape(vnode.props)
    );
    if (Object.keys(vnodeShape).length > 0) {
      return vnodeShape;
    }
  }

  return undefined;
}

function buildOwnerStackFallbackAnchor(
  element: Element,
  ownerChain: readonly ComponentFrame[]
): SourceAnchor | null {
  if (ownerChain.length === 0) {
    return null;
  }

  let primaryFrame: ComponentFrame | undefined;
  for (let i = ownerChain.length - 1; i >= 0; i -= 1) {
    const frame = ownerChain[i];
    if (frame && frame.file.length > 0) {
      primaryFrame = frame;
      break;
    }
  }
  const chosen = primaryFrame ?? ownerChain[ownerChain.length - 1]!;
  const tag = element.tagName.toLowerCase();
  const fileIdentifier = chosen.file || `<vue:${chosen.component}>`;
  const ownerPath = ownerChain.map((f) => f.component).join(">");

  return {
    sourceId: `vue3:owner:${fileIdentifier}:${chosen.component}:${tag}`,
    framework: "vue3",
    file: chosen.file,
    fileHash: "",
    range: [0, 0] as const,
    fingerprint: `vue3|owner=${ownerPath}|tag=${tag}`,
    confidence: "owner_stack",
  };
}

function createInstanceId(context: VueInspectContext): string {
  if (context.instanceId && context.instanceId.length > 0) {
    return context.instanceId;
  }
  const webCrypto = globalThis.crypto;
  if (webCrypto && typeof webCrypto.randomUUID === "function") {
    return `vue3:${webCrypto.randomUUID()}`;
  }
  fallbackInstanceCounter += 1;
  return `vue3:${context.documentId}:${fallbackInstanceCounter}`;
}

/**
 * Inspects a live DOM element in a Vue 3 app:
 * - Decodes compile-time `data-pev-loc` into an `exact_ast` `SourceAnchor`
 *   and counts live `observedInstances` mapped to the same `sourceId` on `ownerDocument`.
 * - Falls back to a low-confidence `owner_stack` anchor if `data-pev-loc` is absent
 *   but a Vue 3 owner component chain is available.
 * - Extracts `ownerChain` (`parent -> child`), sanitized `propsShape` (types only, zero raw values),
 *   and bounding `rect`.
 */
export function inspectVueDomElement(
  element: Element,
  context: VueInspectContext
): VueInspectResult {
  const ownerChain = extractVueOwnerChain(element);
  const propsShape = extractSanitizedPropsShape(element);
  const rect = captureRectSnapshot(element);

  const rawLoc = element.getAttribute(PEV_LOC_ATTR);
  const decodedLoc = rawLoc ? decodePevLoc(rawLoc) : null;

  let anchor: SourceAnchor | null;
  let observedInstances: number;

  if (decodedLoc && rawLoc) {
    anchor = pevLocToAnchor(decodedLoc);
    observedInstances = countObservedInstances(element, anchor.sourceId, rawLoc);
  } else {
    anchor = buildOwnerStackFallbackAnchor(element, ownerChain);
    observedInstances = anchor && element.isConnected ? 1 : 0;
  }

  const instance: RuntimeInstance = {
    instanceId: createInstanceId(context),
    sourceId: anchor ? anchor.sourceId : "",
    tabId: context.tabId,
    documentId: context.documentId,
    ownerChain,
    ...(propsShape ? { propsShape } : {}),
    rect,
  };

  return {
    anchor,
    instance,
    observedInstances,
  };
}
