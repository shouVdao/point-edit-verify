/**
 * Versioned Vite HMR bridge virtual module (`/ __pev/hmr-bridge.js`).
 *
 * Strictly decoupled from `/__pev/boot.js`:
 * - `hmr-bridge.js` enters Vite's module graph so Vite injects `import.meta.hot`.
 * - Subscribes defensively to Vite 6/7/8 HMR events inside version-guard `try/catch`
 *   wrappers so differences across Vite versions never break the host app.
 * - Normalizes events into `HmrBridgeEvent` payloads and dispatches them via DOM
 *   `CustomEvent("pev:hmr-event")` on `document`.
 * - NEVER places tokens, secrets, or credentials on `window`, `document`, or storage.
 */

export const HMR_BRIDGE_PUBLIC_PATH = "/__pev/hmr-bridge.js";
export const HMR_BRIDGE_VIRTUAL_ID = "\0virtual:pev/hmr-bridge";
export const HMR_BRIDGE_EVENT_NAME = "pev:hmr-event";
export const HMR_BRIDGE_READY_EVENT_NAME = "pev:hmr-bridge-ready";

/**
 * Generates the ES module source served for the virtual `/__pev/hmr-bridge.js`
 * module inside Vite's dev module graph.
 */
export function generateHmrBridgeCode(): string {
  return `// Point. Edit. Verify. versioned Vite HMR bridge (development only; zero secrets on window/document)
const EVENT_NAME = ${JSON.stringify(HMR_BRIDGE_EVENT_NAME)};
const READY_EVENT_NAME = ${JSON.stringify(HMR_BRIDGE_READY_EVENT_NAME)};

function nowIso() {
  try {
    return new Date().toISOString();
  } catch {
    return "";
  }
}

function extractUpdateFiles(payload) {
  try {
    if (!payload || !Array.isArray(payload.updates)) {
      return undefined;
    }
    const seen = new Set();
    const files = [];
    for (const item of payload.updates) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const candidate =
        typeof item.path === "string" && item.path.length > 0
          ? item.path
          : typeof item.acceptedPath === "string" && item.acceptedPath.length > 0
            ? item.acceptedPath
            : null;
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        files.push(candidate);
      }
    }
    return files.length > 0 ? files : undefined;
  } catch {
    return undefined;
  }
}

function normalizeErrorPayload(payload) {
  try {
    const err =
      payload && typeof payload === "object" && payload.err && typeof payload.err === "object"
        ? payload.err
        : payload && typeof payload === "object"
          ? payload
          : null;

    const errorMessage =
      err && typeof err.message === "string" && err.message.length > 0
        ? err.message
        : "Unknown Vite compile error";

    const errorStack =
      err && typeof err.stack === "string" && err.stack.length > 0
        ? err.stack
        : undefined;

    const fileFromLoc =
      err && err.loc && typeof err.loc === "object" && typeof err.loc.file === "string"
        ? err.loc.file
        : undefined;

    const id =
      err && typeof err.id === "string" && err.id.length > 0
        ? err.id
        : fileFromLoc;

    const files = id ? [id] : undefined;

    return {
      kind: "compile_error",
      timestamp: nowIso(),
      ...(files ? { files } : {}),
      errorMessage,
      ...(errorStack ? { errorStack } : {}),
      ...(id ? { id } : {}),
    };
  } catch {
    return {
      kind: "compile_error",
      timestamp: nowIso(),
      errorMessage: "Unknown Vite compile error",
    };
  }
}

function dispatchHmrEvent(detail) {
  try {
    if (typeof document === "undefined" || typeof CustomEvent !== "function") {
      return;
    }
    document.dispatchEvent(new CustomEvent(EVENT_NAME, { detail }));
  } catch {
    // Version-guard: never allow bridge dispatch failures to crash host app.
  }
}

function setupHmrBridge() {
  const hot = import.meta.hot;
  const cleanups = [];

  const subscribe = (viteEvent, mapPayload) => {
    try {
      if (!hot || typeof hot.on !== "function") {
        return;
      }
      const listener = (payload) => {
        try {
          const event = mapPayload(payload);
          if (event) {
            dispatchHmrEvent(event);
          }
        } catch {
          // Swallow unexpected payload shape differences across Vite versions.
        }
      };
      hot.on(viteEvent, listener);
      if (typeof hot.off === "function") {
        cleanups.push(() => {
          try {
            hot.off(viteEvent, listener);
          } catch {
            // Ignore cleanup errors on older/newer Vite clients.
          }
        });
      }
    } catch {
      // Defensive version guard: unsupported HMR hook in this Vite version.
    }
  };

  subscribe("vite:beforeUpdate", (payload) => {
    const files = extractUpdateFiles(payload);
    return {
      kind: "before_update",
      timestamp: nowIso(),
      ...(files ? { files } : {}),
    };
  });

  subscribe("vite:afterUpdate", (payload) => {
    const files = extractUpdateFiles(payload);
    return {
      kind: "after_update",
      timestamp: nowIso(),
      ...(files ? { files } : {}),
    };
  });

  subscribe("vite:error", (payload) => normalizeErrorPayload(payload));

  subscribe("vite:beforeFullReload", (payload) => {
    const filePath =
      payload && typeof payload === "object" && typeof payload.path === "string" && payload.path.length > 0
        ? [payload.path]
        : undefined;
    return {
      kind: "before_full_reload",
      timestamp: nowIso(),
      ...(filePath ? { files: filePath } : {}),
    };
  });

  subscribe("vite:ws:disconnect", () => ({
    kind: "ws_disconnect",
    timestamp: nowIso(),
  }));

  subscribe("vite:ws:connect", () => ({
    kind: "ws_connect",
    timestamp: nowIso(),
  }));

  try {
    if (hot && typeof hot.dispose === "function") {
      hot.dispose(() => {
        for (const cleanup of cleanups) {
          cleanup();
        }
      });
    }
  } catch {
    // Ignore dispose registration differences.
  }

  try {
    if (typeof document !== "undefined") {
      if (document.documentElement && document.documentElement.dataset) {
        document.documentElement.dataset.pevHmrBridge = "ready";
      }
      if (typeof CustomEvent === "function") {
        document.dispatchEvent(new CustomEvent(READY_EVENT_NAME));
      }
    }
  } catch {
    // Never fail host page boot if DOM is unavailable.
  }
}

setupHmrBridge();

export {};
`;
}
