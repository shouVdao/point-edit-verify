import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  API_PUBLIC_PREFIX,
  BOOT_SCRIPT_PUBLIC_PATH,
  assertLoopbackRequest,
  createPevMiddleware,
  isLoopbackAddress,
  isLoopbackHostHeader,
} from "../src/index.js";

interface MockResponse {
  res: ServerResponse;
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: string;
  ended: boolean;
}

function createMockRequest(options: {
  url: string;
  method?: string;
  remoteAddress?: string;
  encrypted?: boolean;
  headers?: Record<string, string | string[] | undefined>;
}): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage & {
    readableEnded: boolean;
  };
  req.url = options.url;
  req.method = options.method ?? "GET";
  req.headers = options.headers ?? {};
  req.readableEnded = true;
  Object.defineProperty(req, "socket", {
    value: {
      remoteAddress: options.remoteAddress,
      encrypted: options.encrypted ?? false,
    },
    configurable: true,
  });
  return req;
}

function createMockResponse(): MockResponse {
  const state: MockResponse = {
    res: null as unknown as ServerResponse,
    statusCode: 200,
    headers: {},
    body: "",
    ended: false,
  };

  const emitter = new EventEmitter();
  const res = Object.defineProperties(emitter, {
    statusCode: {
      get() {
        return state.statusCode;
      },
      set(code: number) {
        state.statusCode = code;
      },
      enumerable: true,
      configurable: true,
    },
    headersSent: {
      get() {
        return state.ended;
      },
      enumerable: true,
      configurable: true,
    },
    writableEnded: {
      get() {
        return state.ended;
      },
      enumerable: true,
      configurable: true,
    },
    setHeader: {
      value(name: string, value: string | number | readonly string[]) {
        const key = name.toLowerCase();
        state.headers[key] = Array.isArray(value)
          ? [...value]
          : String(value);
        return res;
      },
    },
    getHeader: {
      value(name: string) {
        return state.headers[name.toLowerCase()];
      },
    },
    end: {
      value(chunk?: string | Uint8Array) {
        if (chunk !== undefined) {
          state.body +=
            typeof chunk === "string"
              ? chunk
              : Buffer.from(chunk).toString("utf8");
        }
        state.ended = true;
        return res;
      },
    },
  }) as unknown as ServerResponse;

  state.res = res;
  return state;
}

describe("isLoopbackAddress", () => {
  it("accepts exact IPv4, IPv6, and IPv4-mapped IPv6 loopback addresses", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::FFFF:127.0.0.1")).toBe(true);
  });

  it("rejects LAN IPs, external IPv4/IPv6 addresses, other 127.x addresses, empty strings, and undefined", () => {
    expect(isLoopbackAddress("192.168.1.50")).toBe(false);
    expect(isLoopbackAddress("10.0.0.5")).toBe(false);
    expect(isLoopbackAddress("172.16.0.10")).toBe(false);
    expect(isLoopbackAddress("8.8.8.8")).toBe(false);
    expect(isLoopbackAddress("::ffff:192.168.1.50")).toBe(false);
    expect(isLoopbackAddress("::ffff:10.0.0.5")).toBe(false);
    expect(isLoopbackAddress("2001:db8::1")).toBe(false);
    expect(isLoopbackAddress("0.0.0.0")).toBe(false);
    expect(isLoopbackAddress("::")).toBe(false);
    expect(isLoopbackAddress("127.0.0.2")).toBe(false);
    expect(isLoopbackAddress(" 127.0.0.1 ")).toBe(false);
    expect(isLoopbackAddress("")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });
});

describe("isLoopbackHostHeader", () => {
  it("accepts localhost, 127.0.0.1, and [::1] with or without valid ports", () => {
    expect(isLoopbackHostHeader("localhost")).toBe(true);
    expect(isLoopbackHostHeader("localhost:5173")).toBe(true);
    expect(isLoopbackHostHeader("LOCALHOST:3000")).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1")).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1:5173")).toBe(true);
    expect(isLoopbackHostHeader("[::1]")).toBe(true);
    expect(isLoopbackHostHeader("[::1]:5173")).toBe(true);
    expect(isLoopbackHostHeader("localhost:65535")).toBe(true);
  });

  it("rejects DNS-rebinding hosts, invalid ports, subdomains, and malformed values", () => {
    expect(isLoopbackHostHeader("evil.com")).toBe(false);
    expect(isLoopbackHostHeader("evil.com:5173")).toBe(false);
    expect(isLoopbackHostHeader("127.0.0.1.evil.com")).toBe(false);
    expect(isLoopbackHostHeader("127.0.0.1.evil.com:5173")).toBe(false);
    expect(isLoopbackHostHeader("localhost.evil.com")).toBe(false);
    expect(isLoopbackHostHeader("sub.localhost")).toBe(false);
    expect(isLoopbackHostHeader("192.168.1.50:5173")).toBe(false);
    expect(isLoopbackHostHeader("::1")).toBe(false);
    expect(isLoopbackHostHeader("localhost:0")).toBe(false);
    expect(isLoopbackHostHeader("localhost:65536")).toBe(false);
    expect(isLoopbackHostHeader("localhost:99999")).toBe(false);
    expect(isLoopbackHostHeader("localhost:")).toBe(false);
    expect(isLoopbackHostHeader("localhost:abc")).toBe(false);
    expect(isLoopbackHostHeader("user@localhost:5173")).toBe(false);
    expect(isLoopbackHostHeader("localhost:5173/path")).toBe(false);
    expect(isLoopbackHostHeader(" localhost:5173")).toBe(false);
    expect(isLoopbackHostHeader("")).toBe(false);
    expect(isLoopbackHostHeader(undefined)).toBe(false);
  });
});

describe("assertLoopbackRequest", () => {
  it("accepts 127.0.0.1, ::1, and ::ffff:127.0.0.1 with valid loopback Host headers", () => {
    const validPairs: Array<[string, string]> = [
      ["127.0.0.1", "localhost:5173"],
      ["::1", "[::1]:5173"],
      ["::ffff:127.0.0.1", "127.0.0.1:5173"],
      ["127.0.0.1", "localhost"],
    ];

    for (const [remoteAddress, host] of validPairs) {
      const result = assertLoopbackRequest({
        socket: { remoteAddress },
        headers: { host },
      });
      expect(result).toEqual({ ok: true });
    }
  });

  it("accepts loopback Origin header alongside loopback peer and Host", () => {
    const result = assertLoopbackRequest({
      socket: { remoteAddress: "127.0.0.1" },
      headers: {
        host: "localhost:5173",
        origin: "http://localhost:5173",
      },
    });
    expect(result).toEqual({ ok: true });
  });

  it("rejects LAN and public remote addresses with 403 EVEN when forwarding headers spoof loopback", () => {
    const attackerIps = ["192.168.1.50", "10.0.0.5", "8.8.8.8", undefined];

    for (const remoteAddress of attackerIps) {
      const result = assertLoopbackRequest({
        socket: { remoteAddress },
        headers: {
          host: "localhost:5173",
          "x-forwarded-for": "127.0.0.1",
          "x-forwarded-host": "localhost:5173",
          "x-real-ip": "127.0.0.1",
          forwarded: "for=127.0.0.1;host=localhost:5173",
        },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(403);
        expect(result.reason.length).toBeGreaterThan(0);
      }
    }
  });

  it("rejects DNS-rebinding Host headers with 403 EVEN from 127.0.0.1 and with spoofed X-Forwarded-Host", () => {
    const evilHosts = [
      "evil.com",
      "127.0.0.1.evil.com",
      "localhost.evil.com:5173",
      undefined,
    ];

    for (const host of evilHosts) {
      const result = assertLoopbackRequest({
        socket: { remoteAddress: "127.0.0.1" },
        headers: {
          host,
          "x-forwarded-host": "localhost:5173",
          forwarded: "host=localhost:5173",
        },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(403);
      }
    }
  });

  it("rejects cross-origin non-loopback Origin headers with 403", () => {
    for (const origin of [
      "https://evil.com",
      "http://127.0.0.1.evil.com:5173",
      "http://192.168.1.50:5173",
      "null",
      "http://localhost:5173/extra",
    ]) {
      const result = assertLoopbackRequest({
        socket: { remoteAddress: "127.0.0.1" },
        headers: {
          host: "localhost:5173",
          origin,
        },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(403);
      }
    }
  });
});

describe("createPevMiddleware security enforcement", () => {
  it("returns 403 for non-loopback peer on /__pev/boot.js and /__pev/api/* despite spoofed X-Forwarded-* headers", () => {
    const middleware = createPevMiddleware({ daemonPort: 45678 });

    for (const url of [
      BOOT_SCRIPT_PUBLIC_PATH,
      `${API_PUBLIC_PREFIX}selection`,
    ]) {
      const req = createMockRequest({
        url,
        remoteAddress: "192.168.1.50",
        headers: {
          host: "localhost:5173",
          "x-forwarded-for": "127.0.0.1",
          "x-forwarded-host": "localhost:5173",
          "x-real-ip": "127.0.0.1",
          forwarded: "for=127.0.0.1;host=localhost:5173",
        },
      });
      const mockRes = createMockResponse();
      const next = vi.fn();

      middleware(req, mockRes.res, next);

      expect(next).not.toHaveBeenCalled();
      expect(mockRes.statusCode).toBe(403);
      expect(JSON.parse(mockRes.body)).toMatchObject({
        ok: false,
        code: "FORBIDDEN_NON_LOOPBACK",
      });
    }
  });

  it("rejects query-string tokens on /__pev/boot.js with 400", () => {
    const middleware = createPevMiddleware({ daemonPort: 45678 });
    const req = createMockRequest({
      url: `${BOOT_SCRIPT_PUBLIC_PATH}?token=secret123`,
      remoteAddress: "127.0.0.1",
      headers: { host: "localhost:5173" },
    });
    const mockRes = createMockResponse();
    const next = vi.fn();

    middleware(req, mockRes.res, next);

    expect(next).not.toHaveBeenCalled();
    expect(mockRes.statusCode).toBe(400);
    expect(JSON.parse(mockRes.body)).toMatchObject({
      ok: false,
      code: "URL_TOKEN_FORBIDDEN",
    });
  });

  it("blocks /__pev/mcp and API path traversal attempts toward /mcp", () => {
    const middleware = createPevMiddleware({ daemonPort: 45678 });

    const mcpReq = createMockRequest({
      url: "/__pev/mcp",
      remoteAddress: "127.0.0.1",
      headers: { host: "localhost:5173" },
    });
    const mcpRes = createMockResponse();
    middleware(mcpReq, mcpRes.res, vi.fn());
    expect(mcpRes.statusCode).toBe(404);
    expect(JSON.parse(mcpRes.body)).toMatchObject({
      ok: false,
      code: "MCP_NOT_EXPOSED",
    });

    for (const traversalUrl of [
      "/__pev/api/../mcp",
      "/__pev/api/%2e%2e/mcp",
      "/__pev/api/selection/../../mcp",
    ]) {
      const req = createMockRequest({
        url: traversalUrl,
        remoteAddress: "127.0.0.1",
        headers: { host: "localhost:5173" },
      });
      const mockRes = createMockResponse();
      middleware(req, mockRes.res, vi.fn());
      expect(mockRes.statusCode).toBe(403);
      expect(JSON.parse(mockRes.body)).toMatchObject({
        ok: false,
        code: "FORBIDDEN_PATH",
      });
    }
  });

  it("rejects non-GET/HEAD methods on /__pev/boot.js with 405", () => {
    const middleware = createPevMiddleware({ daemonPort: 45678 });
    const req = createMockRequest({
      url: BOOT_SCRIPT_PUBLIC_PATH,
      method: "POST",
      remoteAddress: "127.0.0.1",
      headers: { host: "localhost:5173" },
    });
    const mockRes = createMockResponse();
    const next = vi.fn();

    middleware(req, mockRes.res, next);

    expect(next).not.toHaveBeenCalled();
    expect(mockRes.statusCode).toBe(405);
    expect(mockRes.headers.allow).toBe("GET, HEAD");
  });

  it("passes non-pev routes and /__pev/hmr-bridge.js through to next()", () => {
    const middleware = createPevMiddleware({ daemonPort: 45678 });

    for (const url of [
      "/index.html",
      "/src/App.tsx",
      "/__pev/hmr-bridge.js",
    ]) {
      const req = createMockRequest({
        url,
        remoteAddress: "127.0.0.1",
        headers: { host: "localhost:5173" },
      });
      const mockRes = createMockResponse();
      const next = vi.fn();

      middleware(req, mockRes.res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(mockRes.ended).toBe(false);
    }
  });
});
