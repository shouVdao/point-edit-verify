import path from "node:path";
import type { HtmlTagDescriptor, Plugin, ResolvedConfig } from "vite";
import { normalizeAndContainPath } from "@pev/core";
import { instrumentReactSource } from "@pev/adapter-react";
import { instrumentVueSfc } from "@pev/adapter-vue";
import {
  HMR_BRIDGE_PUBLIC_PATH,
  HMR_BRIDGE_VIRTUAL_ID,
  generateHmrBridgeCode,
} from "./hmr-bridge.js";
import {
  BOOT_SCRIPT_PUBLIC_PATH,
  createPevMiddleware,
} from "./middleware.js";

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
  let isServeCommand = true;

  return {
    name: "pev:vite",
    apply: "serve",
    enforce: "pre",

    configResolved(config: ResolvedConfig) {
      projectRoot = path.resolve(config.root);
      isServeCommand = config.command === "serve";
    },

    configureServer(server) {
      const middleware = createPevMiddleware({
        daemonPort: options.daemonPort,
        proxySecret: options.proxySecret,
      });
      // Mount directly (not inside a returned post-hook) so Point. Edit. Verify. runs BEFORE
      // Vite's internal transform/HTML/SPA middlewares.
      server.middlewares.use(middleware);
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
      if (
        posixPath.startsWith("/__pev/") ||
        posixPath.includes("/__pev/") ||
        isNodeModulesPath(posixPath)
      ) {
        return null;
      }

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

      let relativePath: string;
      try {
        relativePath = normalizeAndContainPath(projectRoot, filePath);
      } catch {
        // Skip files located outside Vite's resolved project root.
        return null;
      }

      if (isNodeModulesPath(relativePath)) {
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
