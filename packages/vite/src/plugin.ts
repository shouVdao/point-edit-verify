import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type {
  HmrContext,
  HtmlTagDescriptor,
  Plugin,
  ResolvedConfig,
  ViteDevServer,
} from "vite";
import { normalizeAndContainPath } from "@pev/core";
import { instrumentReactSource } from "@pev/adapter-react";
import { instrumentVueSfc } from "@pev/adapter-vue";
import {
  HMR_BRIDGE_PUBLIC_PATH,
  HMR_BRIDGE_VIRTUAL_ID,
  HMR_FILE_VERSIONS_EVENT,
  generateHmrBridgeCode,
} from "./hmr-bridge.js";
import {
  BOOT_SCRIPT_PUBLIC_PATH,
  createPevMiddleware,
} from "./middleware.js";

const MAX_SERVED_FILE_HASHES = 1024;

export interface PevVitePluginOptions {
  /** Loopback port where the Point. Edit. Verify. Daemon is listening (falls back to `PEV_DAEMON_PORT`). */
  daemonPort?: number;
  /** Shared proxy secret sent to Daemon via `X-PEV-Proxy-Secret` (falls back to `PEV_DAEMON_PROXY_SECRET`). */
  proxySecret?: string;
  /** Optional CSP nonce applied to injected `<script type="module">` tags for strict CSP hosts. */
  cspNonce?: string;
  /** Enable development-time React TSX/JSX native HTML element instrumentation (default: `true`). */
  enableReact?: boolean;
  /** Enable development-time Vue 3 SFC `<template>` native HTML element instrumentation (default: `true`). */
  enableVue?: boolean;
}

function sha256Utf8(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function tryNativeRealpath(targetPath: string): string | null {
  try {
    return typeof realpathSync.native === "function"
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * Resolves OS path aliases (Windows 8.3 short names like `RUNNER~1` -> `runneradmin`,
 * macOS `/var` -> `/private/var`, or symlinked workspace roots) via native realpath,
 * walking up to the deepest existing ancestor when the leaf file is virtual/unsaved.
 */
function resolveCanonicalPathPreservingMissingTail(absPath: string): string {
  const resolved = path.resolve(absPath);
  const direct = tryNativeRealpath(resolved);
  if (direct !== null) {
    return direct;
  }
  const missingTail: string[] = [];
  let cursor = resolved;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    missingTail.push(path.basename(cursor));
    cursor = parent;
    const canonicalParent = tryNativeRealpath(cursor);
    if (canonicalParent !== null) {
      return path.join(canonicalParent, ...missingTail.reverse());
    }
  }
}

function extractQueryTimestamp(query: string): number | undefined {
  if (query.length === 0) {
    return undefined;
  }
  const params = new URLSearchParams(query);
  const raw = params.get("t");
  if (!raw || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function stripQuery(id: string): string {
  const idx = id.indexOf("?");
  return idx === -1 ? id : id.slice(0, idx);
}

function hasDisallowedTransformQuery(query: string): boolean {
  if (query.length === 0) {
    return false;
  }
  const params = new URLSearchParams(query);
  for (const key of params.keys()) {
    if (key !== "t" && key !== "v") {
      return true;
    }
  }
  return false;
}

function isNodeModulesPath(filePath: string): boolean {
  const posix = filePath.replace(/\\/g, "/");
  return /(?:^|\/)node_modules(?:\/|$)/.test(posix);
}

function isInternalPevPath(posixPath: string): boolean {
  return (
    posixPath === "__pev" ||
    posixPath.startsWith("__pev/") ||
    posixPath.startsWith("/__pev/") ||
    posixPath.includes("/__pev/")
  );
}

/**
 * Point. Edit. Verify. Vite development plugin (`apply: "serve"`).
 *
 * Strictly guarantees:
 * - ZERO execution during `vite build` / `vite preview` (`apply: "serve"`).
 * - NEVER spawns a second Daemon process (`pev dev` is the sole lifecycle owner).
 * - Mounts loopback-protected `/__pev/*` same-origin middleware BEFORE Vite's
 *   internal middlewares so `/__pev/boot.js` survives host compile errors.
 * - Exposes `/__pev/hmr-bridge.js` as a version-guarded virtual module in Vite's
 *   module graph so `import.meta.hot` is reliably injected.
 * - Broadcasts raw pre-instrumentation SHA-256 file versions via `pev:hmr-file-versions`
 *   for S2 observation file-version binding without altering Vite's HMR module graph.
 * - Instruments ONLY native HTML tags in project `.tsx`/`.jsx` and `.vue` files with
 *   `data-pev-loc` BEFORE framework plugins compile JSX/SFC templates (`enforce: "pre"`).
 */
export function pevVitePlugin(
  options: PevVitePluginOptions = {}
): Plugin {
  const enableReact = options.enableReact ?? true;
  const enableVue = options.enableVue ?? true;
  const cspNonce =
    typeof options.cspNonce === "string" && options.cspNonce.length > 0
      ? options.cspNonce
      : undefined;

  let projectRoot = process.cwd();
  let canonicalProjectRoot =
    resolveCanonicalPathPreservingMissingTail(projectRoot);
  let isServeCommand = true;
  let devServer: ViteDevServer | null = null;
  const servedFileHashes = new Map<string, string>();

  const containProjectFilePath = (targetPath: string): string | null => {
    try {
      return normalizeAndContainPath(projectRoot, targetPath);
    } catch {
      // Fall back to canonical realpath containment for OS path aliases
      // (e.g. Windows 8.3 short paths `RUNNER~1` or macOS `/var` -> `/private/var`).
      try {
        const canonicalTarget =
          resolveCanonicalPathPreservingMissingTail(targetPath);
        return normalizeAndContainPath(canonicalProjectRoot, canonicalTarget);
      } catch {
        return null;
      }
    }
  };

  const emitHmrFileVersion = (
    relPath: string,
    sha256: string,
    timestamp?: number
  ): void => {
    if (servedFileHashes.has(relPath)) {
      servedFileHashes.delete(relPath);
    } else if (servedFileHashes.size >= MAX_SERVED_FILE_HASHES) {
      const oldestKey = servedFileHashes.keys().next().value;
      if (oldestKey !== undefined) {
        servedFileHashes.delete(oldestKey);
      }
    }
    servedFileHashes.set(relPath, sha256);

    if (devServer?.ws && typeof devServer.ws.send === "function") {
      try {
        devServer.ws.send({
          type: "custom",
          event: HMR_FILE_VERSIONS_EVENT,
          data: {
            files: { [relPath]: sha256 },
            ...(timestamp !== undefined ? { timestamp } : {}),
          },
        });
      } catch {
        // Never disrupt Vite transforms or HMR if WS broadcast fails during shutdown.
      }
    }
  };

  const resolveTransformTimestamp = (
    id: string,
    filePath: string,
    query: string
  ): number | undefined => {
    const queryTs = extractQueryTimestamp(query);
    if (queryTs !== undefined) {
      return queryTs;
    }
    const moduleGraph = devServer?.moduleGraph;
    if (!moduleGraph || typeof moduleGraph.getModuleById !== "function") {
      return undefined;
    }
    try {
      const posixFilePath = filePath.replace(/\\/g, "/");
      const mod =
        moduleGraph.getModuleById(id) ??
        moduleGraph.getModuleById(filePath) ??
        moduleGraph.getModuleById(posixFilePath);
      const hmrTs = mod?.lastHMRTimestamp;
      if (typeof hmrTs === "number" && Number.isFinite(hmrTs) && hmrTs > 0) {
        return hmrTs;
      }
    } catch {
      // Defensive guard across Vite 6/7/8 moduleGraph implementations.
    }
    return undefined;
  };

  return {
    name: "pev:vite",
    apply: "serve",
    enforce: "pre",

    configResolved(config: ResolvedConfig) {
      projectRoot = path.resolve(config.root);
      canonicalProjectRoot =
        resolveCanonicalPathPreservingMissingTail(projectRoot);
      isServeCommand = config.command === "serve";
    },

    configureServer(server) {
      devServer = server;
      server.httpServer?.once?.("close", () => {
        servedFileHashes.clear();
        if (devServer === server) {
          devServer = null;
        }
      });

      const middleware = createPevMiddleware({
        daemonPort: options.daemonPort,
        proxySecret: options.proxySecret,
      });
      // Mount directly (not inside a returned post-hook) so Point. Edit. Verify. runs BEFORE
      // Vite's internal transform/HTML/SPA middlewares.
      server.middlewares.use(middleware);
    },

    async handleHotUpdate(ctx: HmrContext) {
      if (!isServeCommand) {
        return undefined;
      }

      if (!ctx || typeof ctx.file !== "string" || ctx.file.length === 0) {
        return undefined;
      }

      const posixFile = ctx.file.replace(/\\/g, "/");
      if (isInternalPevPath(posixFile) || isNodeModulesPath(posixFile)) {
        return undefined;
      }

      const relativePath = containProjectFilePath(ctx.file);
      if (relativePath === null) {
        // Skip files located outside Vite's resolved project root.
        return undefined;
      }

      if (isNodeModulesPath(relativePath) || isInternalPevPath(relativePath)) {
        return undefined;
      }

      let content: string;
      try {
        content = await ctx.read();
      } catch {
        // File was deleted or unreadable; never throw or emit a fake hash.
        return undefined;
      }

      if (typeof content !== "string") {
        return undefined;
      }

      const timestamp =
        typeof ctx.timestamp === "number" && Number.isFinite(ctx.timestamp)
          ? ctx.timestamp
          : undefined;
      emitHmrFileVersion(relativePath, sha256Utf8(content), timestamp);

      return undefined;
    },

    resolveId(id: string) {
      const cleanId = stripQuery(id);
      if (
        cleanId === HMR_BRIDGE_PUBLIC_PATH ||
        cleanId === HMR_BRIDGE_VIRTUAL_ID
      ) {
        return HMR_BRIDGE_VIRTUAL_ID;
      }
      return null;
    },

    load(id: string) {
      if (id === HMR_BRIDGE_VIRTUAL_ID) {
        return generateHmrBridgeCode();
      }
      return null;
    },

    transformIndexHtml(): HtmlTagDescriptor[] {
      if (!isServeCommand) {
        return [];
      }

      const nonceAttr = cspNonce ? { nonce: cspNonce } : {};

      return [
        {
          tag: "script",
          attrs: {
            type: "module",
            src: BOOT_SCRIPT_PUBLIC_PATH,
            ...nonceAttr,
          },
          injectTo: "head-prepend",
        },
        {
          tag: "script",
          attrs: {
            type: "module",
            src: HMR_BRIDGE_PUBLIC_PATH,
            ...nonceAttr,
          },
          injectTo: "body",
        },
      ];
    },

    transform(code: string, id: string) {
      if (!isServeCommand) {
        return null;
      }

      if (id.startsWith("\0")) {
        return null;
      }

      const queryIndex = id.indexOf("?");
      const filePath = queryIndex === -1 ? id : id.slice(0, queryIndex);
      const query = queryIndex === -1 ? "" : id.slice(queryIndex + 1);

      if (hasDisallowedTransformQuery(query)) {
        return null;
      }

      const posixPath = filePath.replace(/\\/g, "/");
      if (isInternalPevPath(posixPath) || isNodeModulesPath(posixPath)) {
        return null;
      }

      const relativePath = containProjectFilePath(filePath);
      if (relativePath === null) {
        // Skip files located outside Vite's resolved project root.
        return null;
      }

      if (isNodeModulesPath(relativePath) || isInternalPevPath(relativePath)) {
        return null;
      }

      emitHmrFileVersion(
        relativePath,
        sha256Utf8(code),
        resolveTransformTimestamp(id, filePath, query)
      );

      const lowerPath = filePath.toLowerCase();
      const isReactFile =
        lowerPath.endsWith(".tsx") || lowerPath.endsWith(".jsx");
      const isVueFile = lowerPath.endsWith(".vue");

      if (!isReactFile && !isVueFile) {
        return null;
      }
      if (isReactFile && !enableReact) {
        return null;
      }
      if (isVueFile && !enableVue) {
        return null;
      }

      if (isReactFile) {
        const result = instrumentReactSource(code, { file: relativePath });
        if (result.instrumentedCount === 0) {
          return null;
        }
        return {
          code: result.code,
          map: result.map,
        };
      }

      const result = instrumentVueSfc(code, { file: relativePath });
      if (result.instrumentedCount === 0) {
        return null;
      }
      return {
        code: result.code,
        map: result.map,
      };
    },
  };
}
