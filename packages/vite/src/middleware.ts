import http from "node:http";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import path from "node:path";
import type { Connect } from "vite";
import { assertLoopbackRequest } from "./security.js";

export const BOOT_SCRIPT_PUBLIC_PATH = "/__pev/boot.js";
export const API_PUBLIC_PREFIX = "/__pev/api/";

const MCP_PUBLIC_PATH = "/__pev/mcp";
const DEFAULT_PROXY_TIMEOUT_MS = 10_000;

const UNAVAILABLE_BOOT_STUB =
  'console.info("[pev] Daemon is not running. Start with \'pev dev\'.");\n';

const DAEMON_UNAVAILABLE_JSON = JSON.stringify({
  ok: false,
  code: "DAEMON_UNAVAILABLE",
  message: "Point. Edit. Verify. Daemon is not running. Start with 'pev dev'.",
});

const FORBIDDEN_BOOT_QUERY_KEYS = new Set<string>([
  "token",
  "secret",
  "auth",
  "key",
  "session",
  "mcptoken",
  "csrf",
  "csrftoken",
  "accesstoken",
  "access_token",
  "apikey",
  "api_key",
]);

const FORWARDED_API_REQUEST_HEADERS = [
  "cookie",
  "origin",
  "referer",
  "sec-fetch-site",
  "content-type",
  "accept",
  "x-pev-csrf",
  "content-length",
  "transfer-encoding",
] as const;

export interface PevMiddlewareOptions {
  /** Loopback port where the Point. Edit. Verify. Daemon is listening (falls back to `PEV_DAEMON_PORT`). */
  daemonPort?: number;
  /** Shared proxy secret sent to Daemon via `X-PEV-Proxy-Secret` (falls back to `PEV_DAEMON_PROXY_SECRET`). */
  proxySecret?: string;
  /** Upstream request timeout in milliseconds (defaults to 10000ms). */
  requestTimeoutMs?: number;
}

function parsePortValue(raw: string | undefined): number | undefined {
  if (!raw || !/^[1-9]\d{0,4}$/.test(raw)) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return undefined;
  }
  return parsed;
}

function resolveDaemonPort(explicitPort: number | undefined): number | undefined {
  if (explicitPort !== undefined) {
    if (
      Number.isInteger(explicitPort) &&
      explicitPort >= 1 &&
      explicitPort <= 65535
    ) {
      return explicitPort;
    }
    return undefined;
  }
  return parsePortValue(process.env.PEV_DAEMON_PORT);
}

function resolveProxySecret(explicitSecret: string | undefined): string | undefined {
  const secret = explicitSecret ?? process.env.PEV_DAEMON_PROXY_SECRET;
  return typeof secret === "string" && secret.length > 0 ? secret : undefined;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: string | Record<string, unknown>,
  extraHeaders?: Record<string, string>
): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  res.end(payload);
}

function sendBootUnavailableStub(
  req: IncomingMessage,
  res: ServerResponse
): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-PEV-Daemon-Status", "unavailable");
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(UNAVAILABLE_BOOT_STUB);
}

function hasForbiddenBootQueryToken(rawSearch: string): boolean {
  if (rawSearch.length <= 1) {
    return false;
  }
  const params = new URLSearchParams(rawSearch.slice(1));
  for (const key of params.keys()) {
    if (FORBIDDEN_BOOT_QUERY_KEYS.has(key.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function buildViteOrigin(req: IncomingMessage): string {
  const isTls = Boolean(
    (req.socket as { encrypted?: boolean } | undefined)?.encrypted
  );
  const scheme = isTls ? "https" : "http";
  const host = typeof req.headers.host === "string" ? req.headers.host : "localhost";
  return `${scheme}://${host}`;
}

function validateApiSubpath(rawSubpath: string): { ok: true } | { ok: false; status: 400 | 403; message: string } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSubpath);
  } catch {
    return { ok: false, status: 400, message: "Malformed percent-encoding in API path." };
  }

  if (
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    /[\r\n]/.test(decoded) ||
    /[\r\n]/.test(rawSubpath)
  ) {
    return { ok: false, status: 403, message: "Forbidden characters in API path." };
  }

  const segments = decoded.split("/");
  for (const segment of segments) {
    if (segment === ".." || segment === ".") {
      return { ok: false, status: 403, message: "Path traversal segments are forbidden." };
    }
  }

  const normalized = path.posix.normalize(`/api/${decoded}`);
  if (!normalized.startsWith("/api/")) {
    return { ok: false, status: 403, message: "API path escapes allowed /api/ scope." };
  }

  return { ok: true };
}

function hasRequestBody(req: IncomingMessage): boolean {
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") {
    return false;
  }
  if (req.readableEnded) {
    return false;
  }
  return true;
}

function handleBootScriptRequest(
  req: IncomingMessage,
  res: ServerResponse,
  daemonPort: number | undefined,
  proxySecret: string | undefined,
  timeoutMs: number
): void {
  const method = (req.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    sendJson(
      res,
      405,
      {
        ok: false,
        code: "METHOD_NOT_ALLOWED",
        message: "Only GET and HEAD are allowed for /__pev/boot.js.",
      },
      { Allow: "GET, HEAD" }
    );
    return;
  }

  if (daemonPort === undefined) {
    sendBootUnavailableStub(req, res);
    return;
  }

  const upstreamHeaders: OutgoingHttpHeaders = {
    Accept: "application/javascript, text/javascript, */*;q=0.1",
    "X-PEV-Vite-Origin": buildViteOrigin(req),
  };
  if (proxySecret !== undefined) {
    upstreamHeaders["X-PEV-Proxy-Secret"] = proxySecret;
  }

  const upstreamReq = http.request(
    {
      host: "127.0.0.1",
      port: daemonPort,
      path: "/boot.js",
      method,
      headers: upstreamHeaders,
      agent: false,
      timeout: timeoutMs,
    },
    (upstreamRes) => {
      if (res.headersSent || res.writableEnded) {
        upstreamRes.resume();
        return;
      }

      const statusCode = upstreamRes.statusCode ?? 502;
      res.statusCode = statusCode;
      if (statusCode === 200) {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("X-PEV-Daemon-Status", "available");
      } else if (typeof upstreamRes.headers["content-type"] === "string") {
        res.setHeader("Content-Type", upstreamRes.headers["content-type"]);
      }
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");

      const setCookies = upstreamRes.headers["set-cookie"];
      if (setCookies && setCookies.length > 0) {
        res.setHeader("Set-Cookie", setCookies);
      }

      if (method === "HEAD") {
        upstreamRes.resume();
        res.end();
        return;
      }

      upstreamRes.on("error", () => {
        if (!res.writableEnded) {
          res.end();
        }
      });
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on("timeout", () => {
    upstreamReq.destroy(new Error("Upstream Daemon boot.js request timed out."));
  });

  upstreamReq.on("error", () => {
    sendBootUnavailableStub(req, res);
  });

  res.on("close", () => {
    if (!res.writableEnded) {
      upstreamReq.destroy();
    }
  });

  upstreamReq.end();
}

function handleApiProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  rawSubpath: string,
  rawSearch: string,
  daemonPort: number | undefined,
  proxySecret: string | undefined,
  timeoutMs: number
): void {
  const pathCheck = validateApiSubpath(rawSubpath);
  if (!pathCheck.ok) {
    sendJson(res, pathCheck.status, {
      ok: false,
      code: "FORBIDDEN_PATH",
      message: pathCheck.message,
    });
    return;
  }

  if (/[\r\n]/.test(rawSearch)) {
    sendJson(res, 400, {
      ok: false,
      code: "INVALID_QUERY",
      message: "Invalid characters in query string.",
    });
    return;
  }

  if (daemonPort === undefined) {
    sendJson(res, 503, DAEMON_UNAVAILABLE_JSON);
    return;
  }

  const upstreamHeaders: Record<string, string | string[]> = {};
  for (const headerName of FORWARDED_API_REQUEST_HEADERS) {
    const value = req.headers[headerName];
    if (value !== undefined) {
      upstreamHeaders[headerName] = value;
    }
  }

  // Exclusively set by the Vite middleware; never trusted from browser headers.
  upstreamHeaders["X-PEV-Vite-Origin"] = buildViteOrigin(req);
  if (proxySecret !== undefined) {
    upstreamHeaders["X-PEV-Proxy-Secret"] = proxySecret;
  }

  const method = (req.method ?? "GET").toUpperCase();
  const upstreamPath = `/api/${rawSubpath}${rawSearch}`;

  const upstreamReq = http.request(
    {
      host: "127.0.0.1",
      port: daemonPort,
      path: upstreamPath,
      method,
      headers: upstreamHeaders,
      agent: false,
      timeout: timeoutMs,
    },
    (upstreamRes) => {
      if (res.headersSent || res.writableEnded) {
        upstreamRes.resume();
        return;
      }

      res.statusCode = upstreamRes.statusCode ?? 502;

      const contentType = upstreamRes.headers["content-type"];
      if (typeof contentType === "string") {
        res.setHeader("Content-Type", contentType);
      }

      const cacheControl = upstreamRes.headers["cache-control"];
      res.setHeader(
        "Cache-Control",
        typeof cacheControl === "string" ? cacheControl : "no-store"
      );
      res.setHeader("X-Content-Type-Options", "nosniff");

      const vary = upstreamRes.headers.vary;
      if (vary !== undefined) {
        res.setHeader("Vary", vary);
      }

      // Preserve ALL Set-Cookie headers intact so HttpOnly; SameSite=Strict; Path=/__pev works.
      const setCookies = upstreamRes.headers["set-cookie"];
      if (setCookies && setCookies.length > 0) {
        res.setHeader("Set-Cookie", setCookies);
      }

      if (method === "HEAD") {
        upstreamRes.resume();
        res.end();
        return;
      }

      upstreamRes.on("error", () => {
        if (!res.writableEnded) {
          res.end();
        }
      });
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on("timeout", () => {
    upstreamReq.destroy(new Error("Upstream Daemon API request timed out."));
  });

  upstreamReq.on("error", () => {
    sendJson(res, 503, DAEMON_UNAVAILABLE_JSON);
  });

  res.on("close", () => {
    if (!res.writableEnded) {
      upstreamReq.destroy();
    }
  });

  if (hasRequestBody(req)) {
    req.on("error", () => {
      upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
  } else {
    upstreamReq.end();
  }
}

/**
 * Creates the same-origin `/__pev/*` Connect middleware mounted BEFORE Vite's
 * internal middlewares in `configureServer`.
 *
 * - Intercepts ONLY `GET /__pev/boot.js` and `/__pev/api/*` (plus explicitly
 *   denying `/__pev/mcp*` so MCP endpoints are never exposed to the browser).
 * - Leaves `/__pev/hmr-bridge.js` and all app assets untouched so Vite's module
 *   graph handles them cleanly.
 * - Never spawns a Daemon process (`pev dev` is the sole lifecycle owner).
 */
export function createPevMiddleware(
  options: PevMiddlewareOptions = {}
): Connect.NextHandleFunction {
  const timeoutMs =
    typeof options.requestTimeoutMs === "number" && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_PROXY_TIMEOUT_MS;

  return function pevMiddleware(req, res, next) {
    const rawUrl = req.url ?? "/";
    const queryIndex = rawUrl.indexOf("?");
    const rawPathname =
      queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const rawSearch = queryIndex === -1 ? "" : rawUrl.slice(queryIndex);

    const isBootScript = rawPathname === BOOT_SCRIPT_PUBLIC_PATH;
    const isApiRoute = rawPathname.startsWith(API_PUBLIC_PREFIX);
    const isMcpRoute =
      rawPathname === MCP_PUBLIC_PATH ||
      rawPathname.startsWith(`${MCP_PUBLIC_PATH}/`);

    if (!isBootScript && !isApiRoute && !isMcpRoute) {
      next();
      return;
    }

    const loopbackCheck = assertLoopbackRequest(req);
    if (!loopbackCheck.ok) {
      sendJson(res, loopbackCheck.status, {
        ok: false,
        code: "FORBIDDEN_NON_LOOPBACK",
        message: loopbackCheck.reason,
      });
      return;
    }

    if (isMcpRoute) {
      sendJson(res, 404, {
        ok: false,
        code: "MCP_NOT_EXPOSED",
        message: "MCP endpoints are not exposed through the Vite browser middleware.",
      });
      return;
    }

    const daemonPort = resolveDaemonPort(options.daemonPort);
    const proxySecret = resolveProxySecret(options.proxySecret);

    if (isBootScript) {
      if (hasForbiddenBootQueryToken(rawSearch)) {
        sendJson(res, 400, {
          ok: false,
          code: "URL_TOKEN_FORBIDDEN",
          message: "Authentication tokens must never be passed in URL query strings.",
        });
        return;
      }
      handleBootScriptRequest(req, res, daemonPort, proxySecret, timeoutMs);
      return;
    }

    const rawSubpath = rawPathname.slice(API_PUBLIC_PREFIX.length);
    handleApiProxyRequest(
      req,
      res,
      rawSubpath,
      rawSearch,
      daemonPort,
      proxySecret,
      timeoutMs
    );
  };
}
