import type { TabRegistration } from "@pev/protocol";
import type { TabHeartbeatInput } from "./server.js";

export const DEFAULT_TAB_TTL_MS = 30_000;

/**
 * Strict allowlist of legitimate type-name labels emitted by `@pev/adapter-react`,
 * `@pev/adapter-vue`, and standard JavaScript runtime type classifiers.
 * Any unrecognized client string (e.g. raw secrets, emails, PII) is normalized to `"unknown"`.
 */
export const ALLOWED_PROP_TYPE_NAMES: ReadonlySet<string> = new Set([
  // Lowercase primitive & adapter labels
  "string",
  "number",
  "boolean",
  "function",
  "array",
  "object",
  "null",
  "undefined",
  "symbol",
  "bigint",
  "react_element",
  "vue_vnode",
  "date",
  "regexp",
  "map",
  "set",
  "promise",
  "error",
  "element",
  "node",
  "unknown",
  // Standard PascalCase JS / adapter constructor type labels
  "Object",
  "Array",
  "Date",
  "RegExp",
  "Map",
  "Set",
  "Promise",
  "Error",
  "Function",
  "Symbol",
  "ReactElement",
  "VNode",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "TypedArray",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "URL",
  "URLSearchParams",
  "WeakMap",
  "WeakSet",
]);

/**
 * Strictly allowlists known type-name labels in `propsShape` so a malicious or
 * buggy client cannot smuggle raw secrets, tokens, or PII through selection payloads.
 */
export function sanitizePropsShape(
  propsShape: Record<string, unknown> | undefined
): Record<string, string> | undefined {
  if (
    !propsShape ||
    typeof propsShape !== "object" ||
    Array.isArray(propsShape)
  ) {
    return undefined;
  }
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(propsShape)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      continue;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      sanitized[key] = ALLOWED_PROP_TYPE_NAMES.has(trimmed)
        ? trimmed
        : "unknown";
    } else if (value === null) {
      sanitized[key] = "null";
    } else if (Array.isArray(value)) {
      sanitized[key] = "array";
    } else {
      const inferred = typeof value;
      sanitized[key] = ALLOWED_PROP_TYPE_NAMES.has(inferred)
        ? inferred
        : "unknown";
    }
  }
  return sanitized;
}

export interface TrackedTab {
  registration: TabRegistration;
  lastSeenMs: number;
}

export interface TabRegistryOptions {
  tabTtlMs: number;
  now: () => string;
  nowMs: () => number;
}

/**
 * Tracks live browser tab heartbeats and prunes stale entries past `tabTtlMs`.
 */
export class TabRegistry {
  private readonly tabs = new Map<string, TrackedTab>();
  private readonly tabTtlMs: number;
  private readonly now: () => string;
  private readonly nowMs: () => number;

  constructor(options: TabRegistryOptions) {
    this.tabTtlMs = options.tabTtlMs;
    this.now = options.now;
    this.nowMs = options.nowMs;
  }

  pruneStaleTabs(): void {
    const cutoff = this.nowMs() - this.tabTtlMs;
    for (const [tabId, tracked] of this.tabs.entries()) {
      if (tracked.lastSeenMs < cutoff) {
        this.tabs.delete(tabId);
      }
    }
  }

  getConnectedTabIds(): string[] {
    this.pruneStaleTabs();
    return Array.from(this.tabs.keys()).sort();
  }

  get(tabId: string): TrackedTab | undefined {
    return this.tabs.get(tabId);
  }

  heartbeatTab(input: TabHeartbeatInput): {
    ok: true;
    connectedTabIds: string[];
  } {
    this.pruneStaleTabs();
    const lastSeenAt = this.now();
    this.tabs.set(input.tabId, {
      registration: {
        tabId: input.tabId,
        documentId: input.documentId,
        pageGeneration: input.pageGeneration,
        url: input.url,
        lastSeenAt,
      },
      lastSeenMs: this.nowMs(),
    });
    return {
      ok: true,
      connectedTabIds: this.getConnectedTabIds(),
    };
  }

  removeTab(tabId: string): {
    ok: true;
    removed: boolean;
    connectedTabIds: string[];
  } {
    const removed = this.tabs.delete(tabId);
    return {
      ok: true,
      removed,
      connectedTabIds: this.getConnectedTabIds(),
    };
  }
}
