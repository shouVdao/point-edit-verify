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

export interface ReactComponentTypeLike {
  displayName?: string;
  name?: string;
  /** React.forwardRef inner render function. */
  render?: ReactComponentTypeLike;
  /** React.memo wrapped component type. */
  type?: ReactComponentTypeLike;
  $$typeof?: symbol;
}

/**
 * Minimal structural representation of React 18 and React 19 Fiber / owner nodes.
 * Intentionally avoids React 19's removed `_debugSource` property.
 */
export interface ReactFiberLike {
  tag?: number;
  type?: string | ReactComponentTypeLike | null;
  elementType?: string | ReactComponentTypeLike | null;
  /** React 19 ComponentInfo debug owner name (when owner is a lightweight debug record). */
  name?: string;
  stateNode?: unknown;
  memoizedProps?: Record<string, unknown> | null;
  pendingProps?: Record<string, unknown> | null;
  return?: ReactFiberLike | null;
  _debugOwner?: ReactFiberLike | null;
  owner?: ReactFiberLike | null;
  /** React 19 Error stack capturing component creation site. */
  _debugStack?: Error | { stack?: string } | null;
  debugStack?: Error | { stack?: string } | null;
}

export interface InspectReactElementContext {
  tabId: string;
  documentId: string;
  instanceId?: string;
}

export interface InspectReactElementResult {
  anchor: SourceAnchor | null;
  instance: RuntimeInstance;
  observedInstances: number;
}

interface ReactDevToolsRendererLike {
  findFiberByHostInstance?: (element: Element) => unknown;
}

interface ReactDevToolsHookLike {
  findFiberByHostInstance?: (element: Element) => unknown;
  renderers?:
    | Map<unknown, ReactDevToolsRendererLike>
    | Iterable<ReactDevToolsRendererLike>
    | Record<string, ReactDevToolsRendererLike>;
}

const MAX_FIBER_WALK_DEPTH = 64;

const REACT_ELEMENT_SYMBOLS: ReadonlySet<symbol> = new Set([
  Symbol.for("react.element"),
  Symbol.for("react.transitional.element"),
  Symbol.for("react.fragment"),
  Symbol.for("react.portal"),
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isReactElementLike(value: Record<string, unknown>): boolean {
  const tag = value["$$typeof"];
  if (typeof tag !== "symbol") {
    return false;
  }
  if (REACT_ELEMENT_SYMBOLS.has(tag)) {
    return true;
  }
  const desc = tag.description ?? "";
  return desc.startsWith("react.");
}

function classifyPropValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    return "undefined";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "function":
      return "function";
    case "symbol":
      return "symbol";
    case "bigint":
      return "bigint";
    case "object":
      return isReactElementLike(value as Record<string, unknown>)
        ? "react_element"
        : "object";
    default:
      return "object";
  }
}

/**
 * Sanitizes component/element props into a `key -> typeName` map.
 * Never outputs raw prop values (prevents PII, secrets, or tokens from leaking).
 */
export function sanitizePropsShape(props: unknown): Record<string, string> {
  if (!isRecord(props) || Array.isArray(props)) {
    return {};
  }

  const shape: Record<string, string> = {};
  for (const key of Object.keys(props)) {
    if (key === PEV_LOC_ATTR) {
      continue;
    }
    try {
      shape[key] = classifyPropValue(props[key]);
    } catch {
      shape[key] = "object";
    }
  }
  return shape;
}

function tryFindFiberViaDevToolsHook(element: Element): ReactFiberLike | null {
  const globalObj = globalThis as Record<string, unknown>;
  const hook = globalObj["__REACT_DEVTOOLS_GLOBAL_HOOK__"] as
    | ReactDevToolsHookLike
    | undefined;
  if (!isRecord(hook)) {
    return null;
  }

  if (typeof hook.findFiberByHostInstance === "function") {
    try {
      const found = hook.findFiberByHostInstance(element);
      if (isRecord(found)) {
        return found as ReactFiberLike;
      }
    } catch {
      // Fall through to renderer inspection.
    }
  }

  const renderers = hook.renderers;
  if (!renderers) {
    return null;
  }

  const candidates: ReactDevToolsRendererLike[] = [];
  if (renderers instanceof Map) {
    for (const renderer of renderers.values()) {
      candidates.push(renderer);
    }
  } else if (Symbol.iterator in Object(renderers)) {
    for (const renderer of renderers as Iterable<ReactDevToolsRendererLike>) {
      candidates.push(renderer);
    }
  } else if (isRecord(renderers)) {
    for (const renderer of Object.values(renderers)) {
      if (isRecord(renderer)) {
        candidates.push(renderer as ReactDevToolsRendererLike);
      }
    }
  }

  for (const renderer of candidates) {
    if (isRecord(renderer) && typeof renderer.findFiberByHostInstance === "function") {
      try {
        const found = renderer.findFiberByHostInstance(element);
        if (isRecord(found)) {
          return found as ReactFiberLike;
        }
      } catch {
        // Continue checking remaining renderers.
      }
    }
  }

  return null;
}

/**
 * Resolves the React 18/19 Fiber node attached to a live host DOM Element.
 * Checks `globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__` first, then React's own
 * `__reactFiber$` / `__reactInternalInstance$` property keys.
 */
export function getReactFiberFromElement(
  element: Element
): ReactFiberLike | null {
  if (!element || typeof element !== "object") {
    return null;
  }

  const fromHook = tryFindFiberViaDevToolsHook(element);
  if (fromHook) {
    return fromHook;
  }

  const record = element as unknown as Record<string, unknown>;
  const keySet = new Set<string>([
    ...Object.keys(record),
    ...Object.getOwnPropertyNames(record),
  ]);

  for (const key of keySet) {
    if (
      key.startsWith("__reactFiber$") ||
      key.startsWith("__reactInternalInstance$")
    ) {
      const candidate = record[key];
      if (isRecord(candidate)) {
        return candidate as ReactFiberLike;
      }
    }
  }

  return null;
}

function extractComponentNameFromType(
  rawType: string | ReactComponentTypeLike | null | undefined,
  depth = 0
): string | null {
  if (depth > 8 || rawType === null || rawType === undefined) {
    return null;
  }
  // Host DOM tags (e.g. "div", "button") are not custom React components.
  if (typeof rawType === "string") {
    return null;
  }
  if (typeof rawType === "function") {
    const fn = rawType as ReactComponentTypeLike;
    if (typeof fn.displayName === "string" && fn.displayName.length > 0) {
      return fn.displayName;
    }
    if (typeof fn.name === "string" && fn.name.length > 0) {
      return fn.name;
    }
    return "Anonymous";
  }
  if (typeof rawType === "object") {
    if (typeof rawType.displayName === "string" && rawType.displayName.length > 0) {
      return rawType.displayName;
    }
    // React.forwardRef: { $$typeof, render: fn }
    if (typeof rawType.render === "function") {
      return extractComponentNameFromType(rawType.render, depth + 1);
    }
    // React.memo: { $$typeof, type: Component }
    if (rawType.type !== undefined) {
      return extractComponentNameFromType(rawType.type, depth + 1);
    }
  }
  return null;
}

function extractComponentNameFromFiber(fiber: ReactFiberLike): string | null {
  const fromType = extractComponentNameFromType(
    fiber.type ?? fiber.elementType
  );
  if (fromType !== null) {
    return fromType;
  }
  // React 19 lightweight ComponentInfo debug owner record.
  if (
    fiber.type === undefined &&
    fiber.elementType === undefined &&
    typeof fiber.name === "string" &&
    fiber.name.length > 0
  ) {
    return fiber.name;
  }
  return null;
}

function normalizeStackFilePath(rawLocation: string): string {
  let cleaned = rawLocation.trim();
  // Strip trailing :line:col or :line
  cleaned = cleaned.replace(/:\d+(?::\d+)?$/, "");
  // Strip Vite / browser query or hash params
  cleaned = cleaned.split(/[?#]/, 1)[0] ?? cleaned;
  // Strip http(s)://host[:port]/
  cleaned = cleaned.replace(/^https?:\/\/[^/]+\//i, "");
  // Strip file:/// prefix
  cleaned = cleaned.replace(/^file:\/\/\//i, "");
  // Normalize slashes and leading slash for relative Vite paths
  cleaned = cleaned.replaceAll("\\", "/").replace(/^\/+/, "");
  return cleaned;
}

/**
 * Extracts an optional source file hint from React 19's `_debugStack` Error stack.
 * Never depends on React 18's removed `_debugSource`.
 */
function extractFileHintFromDebugStack(
  debugStack: Error | { stack?: string } | null | undefined
): string {
  const stack = debugStack?.stack;
  if (typeof stack !== "string" || stack.length === 0) {
    return "";
  }

  const lines = stack.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (
      line.length === 0 ||
      line.startsWith("Error") ||
      line.includes("react-stack-top-frame") ||
      line.includes("jsxDEV") ||
      line.includes("jsx-dev-runtime") ||
      line.includes("react-dom") ||
      line.includes("node_modules/") ||
      line.includes("node_modules\\")
    ) {
      continue;
    }

    // V8 / Chrome format: `at ComponentName (url:line:col)` or `at url:line:col`
    const parenMatch = /\(([^()]+:\d+(?::\d+)?)\)\s*$/.exec(line);
    if (parenMatch?.[1]) {
      const normalized = normalizeStackFilePath(parenMatch[1]);
      if (normalized.length > 0) {
        return normalized;
      }
    }

    const bareAtMatch = /^at\s+([^\s()]+:\d+(?::\d+)?)$/.exec(line);
    if (bareAtMatch?.[1]) {
      const normalized = normalizeStackFilePath(bareAtMatch[1]);
      if (normalized.length > 0) {
        return normalized;
      }
    }

    // Firefox / Safari format: `ComponentName@url:line:col`
    const ffMatch = /@([^\s@]+:\d+(?::\d+)?)$/.exec(line);
    if (ffMatch?.[1]) {
      const normalized = normalizeStackFilePath(ffMatch[1]);
      if (normalized.length > 0) {
        return normalized;
      }
    }
  }

  return "";
}

function buildFrameIfComponent(node: ReactFiberLike): ComponentFrame | null {
  const componentName = extractComponentNameFromFiber(node);
  if (!componentName) {
    return null;
  }
  const file = extractFileHintFromDebugStack(
    node._debugStack ?? node.debugStack
  );
  return {
    component: componentName,
    file,
  };
}

/**
 * Extracts the enclosing custom React component owner chain from a React 18/19 Fiber.
 * Walks `_debugOwner` first (skipping host string tags), falling back to `.return`
 * when `_debugOwner` is absent.
 */
export function extractReactOwnerChain(
  fiber: ReactFiberLike
): ComponentFrame[] {
  const ownerFrames: ComponentFrame[] = [];
  const visited = new Set<object>();

  const startSelf = buildFrameIfComponent(fiber);
  if (startSelf) {
    ownerFrames.push(startSelf);
    visited.add(fiber);
  }

  // Primary walk: React 18/19 `_debugOwner` (or React 19 `owner`).
  let current: ReactFiberLike | null | undefined =
    fiber._debugOwner ?? fiber.owner;
  let steps = 0;

  while (
    current &&
    typeof current === "object" &&
    steps < MAX_FIBER_WALK_DEPTH
  ) {
    if (visited.has(current)) {
      break;
    }
    visited.add(current);
    const frame = buildFrameIfComponent(current);
    if (frame) {
      ownerFrames.push(frame);
    }
    current = current._debugOwner ?? current.owner;
    steps += 1;
  }

  if (ownerFrames.length > 0) {
    return ownerFrames;
  }

  // Fallback walk: `.return` tree when `_debugOwner` is unavailable.
  const returnVisited = new Set<object>([fiber]);
  let parent: ReactFiberLike | null | undefined = fiber.return;
  steps = 0;

  while (
    parent &&
    typeof parent === "object" &&
    steps < MAX_FIBER_WALK_DEPTH
  ) {
    if (returnVisited.has(parent)) {
      break;
    }
    returnVisited.add(parent);
    const frame = buildFrameIfComponent(parent);
    if (frame) {
      ownerFrames.push(frame);
    }
    parent = parent.return;
    steps += 1;
  }

  return ownerFrames;
}

function readRectSnapshot(element: Element): RectSnapshot {
  if (typeof element.getBoundingClientRect === "function") {
    const rect = element.getBoundingClientRect();
    return {
      x: rect.x ?? rect.left ?? 0,
      y: rect.y ?? rect.top ?? 0,
      width: rect.width ?? 0,
      height: rect.height ?? 0,
      top: rect.top ?? 0,
      right: rect.right ?? 0,
      bottom: rect.bottom ?? 0,
      left: rect.left ?? 0,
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

function countMatchingDomInstances(
  element: Element,
  rawLocAttr: string,
  targetSourceId: string
): { count: number; elementIndex: number } {
  const doc = element.ownerDocument;
  if (!doc || typeof doc.querySelectorAll !== "function") {
    return { count: 1, elementIndex: 0 };
  }

  const nodes = doc.querySelectorAll(`[${PEV_LOC_ATTR}]`);
  let count = 0;
  let elementIndex = -1;

  for (let i = 0; i < nodes.length; i += 1) {
    const candidate = nodes[i]!;
    const attrVal = candidate.getAttribute(PEV_LOC_ATTR);
    if (!attrVal) {
      continue;
    }

    let matches = attrVal === rawLocAttr;
    if (!matches) {
      const decoded = decodePevLoc(attrVal);
      if (decoded && decoded.id === targetSourceId) {
        matches = true;
      }
    }

    if (matches) {
      if (candidate === element) {
        elementIndex = count;
      }
      count += 1;
    }
  }

  if (count === 0) {
    return { count: 1, elementIndex: 0 };
  }
  return {
    count,
    elementIndex: elementIndex >= 0 ? elementIndex : 0,
  };
}

function extractSanitizedFiberProps(
  fiber: ReactFiberLike | null
): Record<string, string> | undefined {
  if (!fiber) {
    return undefined;
  }

  const directProps = fiber.memoizedProps ?? fiber.pendingProps;
  if (isRecord(directProps)) {
    const shape = sanitizePropsShape(directProps);
    if (Object.keys(shape).length > 0) {
      return shape;
    }
  }

  const ownerFiber = fiber._debugOwner ?? fiber.owner;
  if (ownerFiber && typeof ownerFiber === "object") {
    const ownerProps = ownerFiber.memoizedProps ?? ownerFiber.pendingProps;
    if (isRecord(ownerProps)) {
      const shape = sanitizePropsShape(ownerProps);
      if (Object.keys(shape).length > 0) {
        return shape;
      }
    }
  }

  if (isRecord(directProps)) {
    return {};
  }

  return undefined;
}

/**
 * Inspects a rendered DOM element inside a React 18/19 page and returns its
 * protocol `SourceAnchor`, `RuntimeInstance` (with sanitized `propsShape` and `ownerChain`),
 * and live `observedInstances` count across `element.ownerDocument`.
 *
 * - Uses `data-pev-loc` for `exact_ast` anchors when present.
 * - Falls back to `confidence: "owner_stack"` when instrumentation is absent but a React
 *   owner chain is available (providing context to UI/Agent while core refuses fast-path writes).
 */
export function inspectReactDomElement(
  element: Element,
  context: InspectReactElementContext
): InspectReactElementResult {
  const rawLoc =
    typeof element.getAttribute === "function"
      ? element.getAttribute(PEV_LOC_ATTR)
      : null;
  const decodedLoc = rawLoc ? decodePevLoc(rawLoc) : null;

  const fiber = getReactFiberFromElement(element);
  const ownerChain = fiber ? extractReactOwnerChain(fiber) : [];
  const propsShape = extractSanitizedFiberProps(fiber);
  const rect = readRectSnapshot(element);
  const tagName =
    typeof element.tagName === "string" && element.tagName.length > 0
      ? element.tagName.toLowerCase()
      : "element";

  let anchor: SourceAnchor | null = null;
  let observedInstances = 0;
  let elementIndex = 0;

  if (decodedLoc && rawLoc) {
    anchor = pevLocToAnchor(decodedLoc);
    const counted = countMatchingDomInstances(element, rawLoc, anchor.sourceId);
    observedInstances = counted.count;
    elementIndex = counted.elementIndex;
  } else if (ownerChain.length > 0) {
    const topFrame = ownerChain[0]!;
    const ownerPath = ownerChain.map((frame) => frame.component).join("<-");
    const fileHint = topFrame.file || "unknown";
    const sourceId = `react:owner:${fileHint}:${ownerPath}:${tagName}`;

    anchor = {
      sourceId,
      framework: "react",
      file: fileHint,
      fileHash: "",
      range: [0, 0] as const,
      fingerprint: `owner=${ownerPath}|tag=${tagName}`,
      confidence: "owner_stack",
    };
    observedInstances = 1;
  }

  const sourceId = anchor?.sourceId ?? `react:unlocated:${tagName}`;
  const instanceId =
    context.instanceId ??
    `${context.tabId}:${context.documentId}:${sourceId}#${elementIndex}`;

  const instance: RuntimeInstance = {
    instanceId,
    sourceId,
    tabId: context.tabId,
    documentId: context.documentId,
    ownerChain,
    ...(propsShape !== undefined ? { propsShape } : {}),
    rect,
  };

  return {
    anchor,
    instance,
    observedInstances,
  };
}
