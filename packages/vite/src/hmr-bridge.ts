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
export const HMR_FILE_VERSIONS_EVENT = "pev:hmr-file-versions";

/**
 * Generates the ES module source served for the virtual `/__pev/hmr-bridge.js`
 * module inside Vite's dev module graph.
 */
export function generateHmrBridgeCode(): string {
  return `// Point. Edit. Verify. versioned Vite HMR bridge (development only; zero secrets on window/document)
const EVENT_NAME = ${JSON.stringify(HMR_BRIDGE_EVENT_NAME)};
const READY_EVENT_NAME = ${JSON.stringify(HMR_BRIDGE_READY_EVENT_NAME)};
const FILE_VERSIONS_EVENT = ${JSON.stringify(HMR_FILE_VERSIONS_EVENT)};
const MAX_VERSION_ENTRIES = 256;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function nowIso() {
  try {
    return new Date().toISOString();
  } catch {
    return "";
  }
}

function normalizeFileKey(raw) {
  try {
    if (typeof raw !== "string") {
      return "";
    }
    let cleaned = raw.trim();
    const hashIdx = cleaned.indexOf("#");
    if (hashIdx !== -1) {
      cleaned = cleaned.slice(0, hashIdx);
    }
    const queryIdx = cleaned.indexOf("?");
    if (queryIdx !== -1) {
      cleaned = cleaned.slice(0, queryIdx);
    }
    cleaned = cleaned.replace(/\\\\/g, "/");
    while (cleaned.startsWith("/")) {
      cleaned = cleaned.slice(1);
    }
    return cleaned;
  } catch {
    return "";
  }
}

function isSafeFileKey(key) {
  return (
    typeof key === "string" &&
    key.length > 0 &&
    key !== "__proto__" &&
    key !== "constructor" &&
    key !== "prototype"
  );
}

function setBoundedEntry(map, key, value) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > MAX_VERSION_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    map.delete(oldestKey);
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
  const versionsByFileAndTs = new Map();
  const latestVersionByFile = new Map();
  let disposed = false;

  function recordFileVersions(payload) {
    try {
      if (disposed || !payload || typeof payload !== "object") {
        return;
      }
      const files = payload.files;
      if (!files || typeof files !== "object" || Array.isArray(files)) {
        return;
      }
      const hasTimestamp =
        typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp);
      for (const [rawPath, rawHash] of Object.entries(files)) {
        if (typeof rawHash !== "string" || !SHA256_HEX_RE.test(rawHash)) {
          continue;
        }
        const norm = normalizeFileKey(rawPath);
        if (!isSafeFileKey(norm) || norm === "*") {
          continue;
        }
        const sha256 = rawHash.toLowerCase();
        setBoundedEntry(latestVersionByFile, norm, sha256);
        if (hasTimestamp) {
          setBoundedEntry(
            versionsByFileAndTs,
            norm + "@" + payload.timestamp,
            sha256
          );
        }
      }
    } catch {
      // Defensive version guard: ignore malformed custom version payloads.
    }
  }

  function extractUpdateFileHashes(payload) {
    try {
      if (!payload || !Array.isArray(payload.updates)) {
        return { fileHashes: undefined, unverifiedFiles: undefined };
      }
      const fileHashes = {};
      const unverifiedSet = new Set();
      let count = 0;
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
        if (!candidate) {
          continue;
        }
        const norm = normalizeFileKey(candidate);
        if (!isSafeFileKey(norm) || norm === "*") {
          continue;
        }
        const hasTimestamp =
          typeof item.timestamp === "number" && Number.isFinite(item.timestamp);
        if (!hasTimestamp) {
          // Without an update timestamp, latestVersionByFile cannot prove which
          // source revision this update applied; leave unbound.
          unverifiedSet.add(norm);
          continue;
        }
        const tsHash = versionsByFileAndTs.get(norm + "@" + item.timestamp);
        if (typeof tsHash === "string" && SHA256_HEX_RE.test(tsHash)) {
          fileHashes[norm] = tsHash;
          count += 1;
        } else {
          // Timestamp present but missing/evicted: NEVER fall back to latestVersionByFile.
          unverifiedSet.add(norm);
        }
      }
      return {
        fileHashes: count > 0 ? fileHashes : undefined,
        unverifiedFiles:
          unverifiedSet.size > 0 ? Array.from(unverifiedSet) : undefined,
      };
    } catch {
      return { fileHashes: undefined, unverifiedFiles: undefined };
    }
  }

  const subscribe = (viteEvent, mapPayload) => {
    try {
      if (!hot || typeof hot.on !== "function") {
        return;
      }
      const listener = (payload) => {
        try {
          if (disposed) {
            return;
          }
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

  subscribe(FILE_VERSIONS_EVENT, (payload) => {
    recordFileVersions(payload);
    return null;
  });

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
    const { fileHashes, unverifiedFiles } = extractUpdateFileHashes(payload);
    return {
      kind: "after_update",
      timestamp: nowIso(),
      ...(files ? { files } : {}),
      ...(fileHashes ? { fileHashes } : {}),
      ...(unverifiedFiles ? { unverifiedFiles } : {}),
    };
  });

  subscribe("vite:error", (payload) => normalizeErrorPayload(payload));

  subscribe("vite:beforeFullReload", (payload) => {
    const rawPath =
      payload &&
      typeof payload === "object" &&
      typeof payload.path === "string" &&
      payload.path.length > 0
        ? payload.path
        : undefined;
    const files = rawPath ? [rawPath] : undefined;
    let fileHashes;
    if (rawPath && rawPath.trim() !== "*") {
      const norm = normalizeFileKey(rawPath);
      if (isSafeFileKey(norm) && norm !== "*") {
        const hash = latestVersionByFile.get(norm);
        if (typeof hash === "string" && SHA256_HEX_RE.test(hash)) {
          fileHashes = { [norm]: hash };
        }
      }
    }
    return {
      kind: "before_full_reload",
      timestamp: nowIso(),
      ...(files ? { files } : {}),
      ...(fileHashes ? { fileHashes } : {}),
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
        disposed = true;
        versionsByFileAndTs.clear();
        latestVersionByFile.clear();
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
