import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { build, createServer, type ViteDevServer } from "vite";
import type { HmrBridgeEvent } from "@pev/protocol";
import { PEV_LOC_ATTR, decodePevLoc } from "@pev/core";
import {
  BOOT_SCRIPT_PUBLIC_PATH,
  HMR_BRIDGE_EVENT_NAME,
  HMR_BRIDGE_PUBLIC_PATH,
  HMR_BRIDGE_READY_EVENT_NAME,
  generateHmrBridgeCode,
  pevVitePlugin,
} from "../src/index.js";

interface RecordedDaemonRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface MockDaemonHandle {
  port: number;
  requests: RecordedDaemonRequest[];
  close: () => Promise<void>;
}

async function startMockDaemon(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string
  ) => void
): Promise<MockDaemonHandle> {
  const requests: RecordedDaemonRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: { ...req.headers },
        body,
      });
      handler(req, res, body);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function allocateClosedLoopbackPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  return port;
}

interface HttpRawResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawLoopbackRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpRawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

const JSX_RUNTIME_STUB = `export function jsx(type, props) {
  return { type, props };
}
export const jsxs = jsx;
export const jsxDEV = jsx;
export const Fragment = Symbol("Fragment");
`;

async function createTempProject(
  files: Record<string, string>,
  prefix = "vite-app-fixture-"
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, content, "utf8");
  }
  return dir;
}

async function collectFilesRecursive(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFilesRecursive(full)));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function getVitePort(server: ViteDevServer): number {
  const addr = server.httpServer?.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Vite server is not listening on a TCP port.");
  }
  return addr.port;
}

describe("pevVitePlugin integration (Vite 8)", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      const task = cleanupTasks.pop();
      if (task) {
        await task();
      }
    }
  });

  it("Probe 1 (Compile-Error Survival): serves /__pev/boot.js with 200 OK even when /src/App.tsx fails to compile", async () => {
    const bootScriptSource =
      'export const pevBootReady = true; console.debug("[pev] boot loaded");\n';
    const daemon = await startMockDaemon((req, res) => {
      if (req.url === "/boot.js") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/javascript");
        res.end(bootScriptSource);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    cleanupTasks.push(() => daemon.close());

    const projectDir = await createTempProject({
      "index.html": `<!doctype html>
<html>
  <head><title>Broken App</title></head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/App.tsx"></script>
  </body>
</html>`,
      "src/App.tsx": `export const App = () => <div><span>;`,
    });
    cleanupTasks.push(() =>
      fs.rm(projectDir, { recursive: true, force: true })
    );

    const server = await createServer({
      root: projectDir,
      configFile: false,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
      plugins: [
        pevVitePlugin({
          daemonPort: daemon.port,
          proxySecret: "probe-secret-xyz",
        }),
      ],
    });
    await server.listen();
    cleanupTasks.push(() => server.close());

    const vitePort = getVitePort(server);

    // 1. Verify broken TSX fails Vite compile/transform.
    const brokenAppRes = await rawLoopbackRequest({
      port: vitePort,
      path: "/src/App.tsx",
    });
    expect(brokenAppRes.statusCode).toBeGreaterThanOrEqual(400);

    // 2. Verify /__pev/boot.js STILL succeeds completely outside Vite's module graph!
    const bootRes = await rawLoopbackRequest({
      port: vitePort,
      path: BOOT_SCRIPT_PUBLIC_PATH,
    });
    expect(bootRes.statusCode).toBe(200);
    expect(bootRes.headers["content-type"]).toBe(
      "application/javascript; charset=utf-8"
    );
    expect(bootRes.body).toBe(bootScriptSource);

    expect(daemon.requests).toHaveLength(1);
    expect(daemon.requests[0]?.url).toBe("/boot.js");
    expect(daemon.requests[0]?.headers["x-pev-proxy-secret"]).toBe(
      "probe-secret-xyz"
    );
    expect(daemon.requests[0]?.headers["x-pev-vite-origin"]).toBe(
      `http://127.0.0.1:${vitePort}`
    );

    // 3. Benign query params on boot.js are never forwarded; query-string tokens are rejected with 400
    const benignQueryRes = await rawLoopbackRequest({
      port: vitePort,
      path: `${BOOT_SCRIPT_PUBLIC_PATH}?v=12345`,
    });
    expect(benignQueryRes.statusCode).toBe(200);
    expect(daemon.requests[1]?.url).toBe("/boot.js");

    const tokenQueryRes = await rawLoopbackRequest({
      port: vitePort,
      path: `${BOOT_SCRIPT_PUBLIC_PATH}?token=should-never-work`,
    });
    expect(tokenQueryRes.statusCode).toBe(400);
    expect(daemon.requests).toHaveLength(2);

    const headBootRes = await rawLoopbackRequest({
      port: vitePort,
      method: "HEAD",
      path: BOOT_SCRIPT_PUBLIC_PATH,
    });
    expect(headBootRes.statusCode).toBe(200);
    expect(headBootRes.headers["content-type"]).toBe(
      "application/javascript; charset=utf-8"
    );
    expect(headBootRes.body).toBe("");
  });

  it("proxies /__pev/api/* with headers, body, and Set-Cookie forwarding while blocking /mcp and spoofed headers", async () => {
    const daemon = await startMockDaemon((req, res, body) => {
      if (req.url?.startsWith("/api/session/bootstrap")) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Set-Cookie", [
          "pev_session=sess_token_abc; HttpOnly; SameSite=Strict; Path=/__pev",
          "pev_hint=1; SameSite=Strict; Path=/__pev",
        ]);
        res.end(
          JSON.stringify({
            ok: true,
            csrfToken: "csrf-token-999",
            echoBody: JSON.parse(body),
          })
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
    cleanupTasks.push(() => daemon.close());

    const projectDir = await createTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
    });
    cleanupTasks.push(() =>
      fs.rm(projectDir, { recursive: true, force: true })
    );

    const server = await createServer({
      root: projectDir,
      configFile: false,
      logLevel: "silent",
      server: {
        host: "127.0.0.1",
        port: 0,
        // Even if the user disables Vite's own allowedHosts check, Point. Edit. Verify. still defends Host!
        allowedHosts: true,
      },
      plugins: [
        pevVitePlugin({
          daemonPort: daemon.port,
          proxySecret: "shared-proxy-secret-42",
        }),
      ],
    });
    await server.listen();
    cleanupTasks.push(() => server.close());

    const vitePort = getVitePort(server);
    const payload = JSON.stringify({
      tabId: "tab-1",
      label: "按钮 🚀",
    });

    const bootstrapRes = await rawLoopbackRequest({
      port: vitePort,
      method: "POST",
      path: "/__pev/api/session/bootstrap?mode=init",
      headers: {
        Host: `localhost:${vitePort}`,
        Origin: `http://localhost:${vitePort}`,
        Referer: `http://localhost:${vitePort}/dashboard`,
        Cookie: "existing=1",
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
        "X-PEV-CSRF": "client-csrf-1",
        "Sec-Fetch-Site": "same-origin",
        // Spoofed headers must NEVER reach the Daemon:
        "X-Forwarded-For": "10.0.0.99",
        "X-Forwarded-Host": "evil.com",
        "X-Forwarded-Proto": "https",
        "X-Real-IP": "10.0.0.99",
        "X-PEV-Proxy-Secret": "forged-secret",
        "X-PEV-Vite-Origin": "https://evil.com",
      },
      body: payload,
    });

    expect(bootstrapRes.statusCode).toBe(200);
    expect(bootstrapRes.headers["content-type"]).toContain("application/json");
    expect(bootstrapRes.headers["set-cookie"]).toEqual([
      "pev_session=sess_token_abc; HttpOnly; SameSite=Strict; Path=/__pev",
      "pev_hint=1; SameSite=Strict; Path=/__pev",
    ]);
    expect(JSON.parse(bootstrapRes.body)).toEqual({
      ok: true,
      csrfToken: "csrf-token-999",
      echoBody: { tabId: "tab-1", label: "按钮 🚀" },
    });

    // Verify exact headers received by the mock Daemon
    expect(daemon.requests).toHaveLength(1);
    const forwarded = daemon.requests[0]!;
    expect(forwarded.method).toBe("POST");
    expect(forwarded.url).toBe("/api/session/bootstrap?mode=init");
    expect(forwarded.headers.cookie).toBe("existing=1");
    expect(forwarded.headers.origin).toBe(`http://localhost:${vitePort}`);
    expect(forwarded.headers.referer).toBe(
      `http://localhost:${vitePort}/dashboard`
    );
    expect(forwarded.headers["x-pev-csrf"]).toBe("client-csrf-1");
    expect(forwarded.headers["sec-fetch-site"]).toBe("same-origin");
    expect(forwarded.headers["x-pev-proxy-secret"]).toBe(
      "shared-proxy-secret-42"
    );
    expect(forwarded.headers["x-pev-vite-origin"]).toBe(
      `http://localhost:${vitePort}`
    );
    expect(forwarded.headers["x-forwarded-for"]).toBeUndefined();
    expect(forwarded.headers["x-forwarded-host"]).toBeUndefined();
    expect(forwarded.headers["x-forwarded-proto"]).toBeUndefined();
    expect(forwarded.headers["x-real-ip"]).toBeUndefined();

    // Verify DNS-rebinding Host header is rejected with 403 even when Vite allowedHosts: true
    const evilHostRes = await rawLoopbackRequest({
      port: vitePort,
      path: "/__pev/api/selection",
      headers: {
        Host: "127.0.0.1.evil.com",
      },
    });
    expect(evilHostRes.statusCode).toBe(403);

    // Verify MCP and path-traversal routes NEVER hit the mock Daemon
    const mcpRes = await rawLoopbackRequest({
      port: vitePort,
      path: "/__pev/mcp",
    });
    expect(mcpRes.statusCode).toBe(404);

    const traversalRes = await rawLoopbackRequest({
      port: vitePort,
      path: "/__pev/api/%2e%2e/mcp",
    });
    expect(traversalRes.statusCode).toBe(403);

    expect(daemon.requests).toHaveLength(1);
  });

  it("forwards Sec-Fetch-Site (including cross-site) to upstream Daemon while stripping spoofed X-Forwarded-* headers", async () => {
    const daemon = await startMockDaemon((req, res) => {
      if (req.headers["sec-fetch-site"] === "cross-site") {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            ok: false,
            code: "CSRF_CROSS_SITE",
          })
        );
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ ok: true }));
    });
    cleanupTasks.push(() => daemon.close());

    const projectDir = await createTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
    });
    cleanupTasks.push(() =>
      fs.rm(projectDir, { recursive: true, force: true })
    );

    const server = await createServer({
      root: projectDir,
      configFile: false,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0 },
      plugins: [
        pevVitePlugin({
          daemonPort: daemon.port,
          proxySecret: "sec-fetch-secret",
        }),
      ],
    });
    await server.listen();
    cleanupTasks.push(() => server.close());

    const vitePort = getVitePort(server);
    const crossSiteRes = await rawLoopbackRequest({
      port: vitePort,
      method: "POST",
      path: "/__pev/api/undo",
      headers: {
        Host: `localhost:${vitePort}`,
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
        "X-Forwarded-For": "203.0.113.10",
        "X-Forwarded-Host": "attacker.example",
        "X-Forwarded-Proto": "https",
        "X-Real-IP": "203.0.113.10",
      },
      body: JSON.stringify({ changeId: "chg_1" }),
    });

    expect(crossSiteRes.statusCode).toBe(403);
    expect(JSON.parse(crossSiteRes.body)).toEqual({
      ok: false,
      code: "CSRF_CROSS_SITE",
    });

    expect(daemon.requests).toHaveLength(1);
    const upstream = daemon.requests[0]!;
    expect(upstream.headers["sec-fetch-site"]).toBe("cross-site");
    expect(upstream.headers["x-forwarded-for"]).toBeUndefined();
    expect(upstream.headers["x-forwarded-host"]).toBeUndefined();
    expect(upstream.headers["x-forwarded-proto"]).toBeUndefined();
    expect(upstream.headers["x-real-ip"]).toBeUndefined();
  });

  it("handles Daemon unavailable gracefully (503 on API, safe stub on boot.js) without spawning a Daemon", async () => {
    const prevPort = process.env.PEV_DAEMON_PORT;
    const prevSecret = process.env.PEV_DAEMON_PROXY_SECRET;
    delete process.env.PEV_DAEMON_PORT;
    delete process.env.PEV_DAEMON_PROXY_SECRET;
    cleanupTasks.push(async () => {
      if (prevPort === undefined) {
        delete process.env.PEV_DAEMON_PORT;
      } else {
        process.env.PEV_DAEMON_PORT = prevPort;
      }
      if (prevSecret === undefined) {
        delete process.env.PEV_DAEMON_PROXY_SECRET;
      } else {
        process.env.PEV_DAEMON_PROXY_SECRET = prevSecret;
      }
    });

    const projectDir = await createTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
    });
    cleanupTasks.push(() =>
      fs.rm(projectDir, { recursive: true, force: true })
    );

    // Case A: daemonPort unset
    const serverUnset = await createServer({
      root: projectDir,
      configFile: false,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0 },
      plugins: [pevVitePlugin()],
    });
    await serverUnset.listen();
    cleanupTasks.push(() => serverUnset.close());

    const unsetPort = getVitePort(serverUnset);
    const apiUnset = await rawLoopbackRequest({
      port: unsetPort,
      path: "/__pev/api/selection",
    });
    expect(apiUnset.statusCode).toBe(503);
    expect(JSON.parse(apiUnset.body)).toEqual({
      ok: false,
      code: "DAEMON_UNAVAILABLE",
      message: "Point. Edit. Verify. Daemon is not running. Start with 'pev dev'.",
    });

    const bootUnset = await rawLoopbackRequest({
      port: unsetPort,
      path: BOOT_SCRIPT_PUBLIC_PATH,
    });
    expect(bootUnset.statusCode).toBe(200);
    expect(bootUnset.headers["content-type"]).toBe(
      "application/javascript; charset=utf-8"
    );
    expect(bootUnset.headers["x-pev-daemon-status"]).toBe("unavailable");
    expect(bootUnset.body).toContain(
      "Daemon is not running. Start with 'pev dev'."
    );

    // Case B: daemonPort points to an unreachable closed loopback port
    const closedPort = await allocateClosedLoopbackPort();
    const serverUnreachable = await createServer({
      root: projectDir,
      configFile: false,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0 },
      plugins: [pevVitePlugin({ daemonPort: closedPort })],
    });
    await serverUnreachable.listen();
    cleanupTasks.push(() => serverUnreachable.close());

    const unreachableVitePort = getVitePort(serverUnreachable);
    const apiUnreachable = await rawLoopbackRequest({
      port: unreachableVitePort,
      path: "/__pev/api/selection",
    });
    expect(apiUnreachable.statusCode).toBe(503);
    expect(JSON.parse(apiUnreachable.body)).toMatchObject({
      ok: false,
      code: "DAEMON_UNAVAILABLE",
    });

    const bootUnreachable = await rawLoopbackRequest({
      port: unreachableVitePort,
      path: BOOT_SCRIPT_PUBLIC_PATH,
    });
    expect(bootUnreachable.statusCode).toBe(200);
    expect(bootUnreachable.headers["x-pev-daemon-status"]).toBe(
      "unavailable"
    );
    expect(bootUnreachable.body).toContain(
      "Daemon is not running. Start with 'pev dev'."
    );
  });

  it("resolves PEV_DAEMON_PORT and PEV_DAEMON_PROXY_SECRET from env when options omit them", async () => {
    const daemon = await startMockDaemon((req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          secret: req.headers["x-pev-proxy-secret"],
        })
      );
    });
    cleanupTasks.push(() => daemon.close());

    const prevPort = process.env.PEV_DAEMON_PORT;
    const prevSecret = process.env.PEV_DAEMON_PROXY_SECRET;
    process.env.PEV_DAEMON_PORT = String(daemon.port);
    process.env.PEV_DAEMON_PROXY_SECRET = "env-secret-777";
    cleanupTasks.push(async () => {
      if (prevPort === undefined) {
        delete process.env.PEV_DAEMON_PORT;
      } else {
        process.env.PEV_DAEMON_PORT = prevPort;
      }
      if (prevSecret === undefined) {
        delete process.env.PEV_DAEMON_PROXY_SECRET;
      } else {
        process.env.PEV_DAEMON_PROXY_SECRET = prevSecret;
      }
    });

    const projectDir = await createTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
    });
    cleanupTasks.push(() =>
      fs.rm(projectDir, { recursive: true, force: true })
    );

    const server = await createServer({
      root: projectDir,
      configFile: false,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0 },
      plugins: [pevVitePlugin()],
    });
    await server.listen();
    cleanupTasks.push(() => server.close());

    const res = await rawLoopbackRequest({
      port: getVitePort(server),
      path: "/__pev/api/health",
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ secret: "env-secret-777" });
  });

  it("injects decoupled boot.js + hmr-bridge.js scripts with optional cspNonce, zero URL tokens, and live Vite import.meta.hot bridge", async () => {
    const projectDir = await createTempProject({
      "index.html": `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Point. Edit. Verify. Test</title>
  </head>
  <body>
    <div id="app"></div>
  </body>
</html>`,
    });
    cleanupTasks.push(() =>
      fs.rm(projectDir, { recursive: true, force: true })
    );

    const server = await createServer({
      root: projectDir,
      configFile: false,
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0 },
      plugins: [
        pevVitePlugin({
          cspNonce: "csp-nonce-abc123",
        }),
      ],
    });
    await server.listen();
    cleanupTasks.push(() => server.close());

    const vitePort = getVitePort(server);
    const htmlRes = await rawLoopbackRequest({
      port: vitePort,
      path: "/",
    });

    expect(htmlRes.statusCode).toBe(200);
    const html = htmlRes.body;

    // Both scripts injected cleanly with cspNonce and zero URL query tokens
    expect(html).toContain(
      `<script type="module" src="${BOOT_SCRIPT_PUBLIC_PATH}" nonce="csp-nonce-abc123"></script>`
    );
    expect(html).toContain(
      `<script type="module" src="${HMR_BRIDGE_PUBLIC_PATH}" nonce="csp-nonce-abc123"></script>`
    );
    expect(html).not.toMatch(/__pev\/(?:boot|hmr-bridge)\.js\?/);

    // boot.js is prepended inside <head>, hmr-bridge.js is placed inside <body>
    const headEnd = html.indexOf("</head>");
    const bodyStart = html.indexOf("<body>");
    const bootIdx = html.indexOf(BOOT_SCRIPT_PUBLIC_PATH);
    const bridgeIdx = html.indexOf(HMR_BRIDGE_PUBLIC_PATH);
    expect(bootIdx).toBeGreaterThan(-1);
    expect(bootIdx).toBeLessThan(headEnd);
    expect(bridgeIdx).toBeGreaterThan(bodyStart);

    // Virtual HMR bridge enters Vite's module graph and receives import.meta.hot injection
    const bridgeRes = await rawLoopbackRequest({
      port: vitePort,
      path: HMR_BRIDGE_PUBLIC_PATH,
    });
    expect(bridgeRes.statusCode).toBe(200);
    expect(bridgeRes.headers["content-type"]).toContain("javascript");
    expect(bridgeRes.body).toContain("createHotContext");
    expect(bridgeRes.body).toContain(HMR_BRIDGE_EVENT_NAME);
    expect(bridgeRes.body).toContain(HMR_BRIDGE_READY_EVENT_NAME);
    expect(bridgeRes.body).toContain("pevHmrBridge");
    expect(bridgeRes.body).not.toContain("proxySecret");
    expect(bridgeRes.body).not.toContain("localStorage");
  });

  it("hmr-bridge generated module normalizes all 6 Vite HMR events and survives version mismatches cleanly", () => {
    const code = generateHmrBridgeCode();
    // Transform `import.meta.hot` and `export {};` for deterministic unit execution.
    const runnable = code
      .replace(/import\.meta\.hot/g, "__hot")
      .replace(/export\s*\{\s*\};?/g, "");

    const listeners = new Map<string, Array<(payload?: unknown) => void>>();
    const disposedCallbacks: Array<() => void> = [];
    const mockHot = {
      on(event: string, cb: (payload?: unknown) => void) {
        if (event === "vite:ws:connect") {
          // Simulate an incompatible/unsupported hook throwing in some Vite version
          const arr = listeners.get(event) ?? [];
          arr.push(cb);
          listeners.set(event, arr);
          return;
        }
        const arr = listeners.get(event) ?? [];
        arr.push(cb);
        listeners.set(event, arr);
      },
      off(event: string, cb: (payload?: unknown) => void) {
        const arr = listeners.get(event) ?? [];
        listeners.set(
          event,
          arr.filter((fn) => fn !== cb)
        );
      },
      dispose(cb: () => void) {
        disposedCallbacks.push(cb);
      },
    };

    const dispatched: Array<{ type: string; detail?: unknown }> = [];
    const mockDocument = {
      documentElement: { dataset: {} as Record<string, string> },
      dispatchEvent(ev: { type: string; detail?: unknown }) {
        dispatched.push(ev);
        return true;
      },
    };
    class MockCustomEvent {
      readonly type: string;
      readonly detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    }

    const runner = new Function(
      "__hot",
      "document",
      "CustomEvent",
      runnable
    ) as (
      hot: typeof mockHot,
      doc: typeof mockDocument,
      ce: typeof MockCustomEvent
    ) => void;

    runner(mockHot, mockDocument, MockCustomEvent);

    expect(mockDocument.documentElement.dataset.pevHmrBridge).toBe("ready");
    expect(
      dispatched.some((e) => e.type === HMR_BRIDGE_READY_EVENT_NAME)
    ).toBe(true);

    // Emit each Vite HMR event
    listeners.get("vite:beforeUpdate")?.[0]?.({
      type: "update",
      updates: [{ path: "/src/App.tsx", acceptedPath: "/src/App.tsx" }],
    });
    listeners.get("vite:afterUpdate")?.[0]?.({
      type: "update",
      updates: [{ path: "/src/App.tsx" }],
    });
    listeners.get("vite:error")?.[0]?.({
      type: "error",
      err: {
        message: "Unexpected token",
        stack: "SyntaxError: ...",
        id: "/src/App.tsx",
      },
    });
    listeners.get("vite:beforeFullReload")?.[0]?.({
      type: "full-reload",
      path: "/index.html",
    });
    listeners.get("vite:ws:disconnect")?.[0]?.();
    listeners.get("vite:ws:connect")?.[0]?.();

    const hmrEvents = dispatched
      .filter((e) => e.type === HMR_BRIDGE_EVENT_NAME)
      .map((e) => e.detail as HmrBridgeEvent);

    expect(hmrEvents.map((e) => e.kind)).toEqual([
      "before_update",
      "after_update",
      "compile_error",
      "before_full_reload",
      "ws_disconnect",
      "ws_connect",
    ]);
    expect(hmrEvents[0]?.files).toEqual(["/src/App.tsx"]);
    expect(hmrEvents[2]?.errorMessage).toBe("Unexpected token");
    expect(hmrEvents[2]?.id).toBe("/src/App.tsx");
    expect(hmrEvents[3]?.files).toEqual(["/index.html"]);

    // Verify dispose unregisters cleanly
    expect(disposedCallbacks).toHaveLength(1);
    disposedCallbacks[0]?.();
    expect(listeners.get("vite:beforeUpdate")).toEqual([]);

    // Verify version-guard resilience when hot.on throws or payloads are malformed
    const brokenHot = {
      on(event: string, cb: (payload?: unknown) => void) {
        if (event === "vite:beforeUpdate") {
          throw new Error("Simulated Vite version incompatibility");
        }
        cb(null);
        cb({ updates: "not-an-array" });
        cb({ err: { message: 12345 } });
      },
    };
    const fallbackDoc = {
      documentElement: { dataset: {} as Record<string, string> },
      dispatchEvent: () => true,
    };
    expect(() =>
      runner(brokenHot as unknown as typeof mockHot, fallbackDoc, MockCustomEvent)
    ).not.toThrow();
    expect(fallbackDoc.documentElement.dataset.pevHmrBridge).toBe("ready");
  });

  it("instruments native HTML tags in /src/App.tsx (not custom components) and supports Vue SFCs while skipping ?raw & node_modules", async () => {
    const appSource = `function MyButton(props: { label: string }) {
  return <span className="custom-inner">{props.label}</span>;
}

export function App() {
  return (
    <div className="p-4">
      <button type="button">Click me</button>
      <MyButton label="Custom" />
    </div>
  );
}
`;

    const projectDir = await createTempProject({
      "index.html": `<!doctype html>
<html>
  <head><title>Instrument Test</title></head>
  <body><script type="module" src="/src/App.tsx"></script></body>
</html>`,
      "src/jsx-runtime.js": JSX_RUNTIME_STUB,
      "src/App.tsx": appSource,
    });
    cleanupTasks.push(() =>
      fs.rm(projectDir, { recursive: true, force: true })
    );

    const jsxStubPath = path.join(projectDir, "src", "jsx-runtime.js");
    const plugin = pevVitePlugin();
    const server = await createServer({
      root: projectDir,
      configFile: false,
      logLevel: "silent",
      resolve: {
        alias: {
          "react/jsx-dev-runtime": jsxStubPath,
          "react/jsx-runtime": jsxStubPath,
        },
      },
      server: { host: "127.0.0.1", port: 0 },
      plugins: [plugin],
    });
    await server.listen();
    cleanupTasks.push(() => server.close());

    const vitePort = getVitePort(server);
    const appRes = await rawLoopbackRequest({
      port: vitePort,
      path: "/src/App.tsx",
    });

    expect(appRes.statusCode).toBe(200);
    const transformedJs = appRes.body;

    // Extract all encoded data-pev-loc payloads emitted by Vite's transform
    const locMatches = [
      ...transformedJs.matchAll(
        new RegExp(`["']${PEV_LOC_ATTR}["']\\s*:\\s*["'](v1:[A-Za-z0-9_-]+)["']`, "g")
      ),
    ];
    // <span> inside MyButton, <div>, and <button> = 3 native tags (NOT <MyButton>)
    expect(locMatches).toHaveLength(3);

    const decodedPayloads = locMatches.map((m) => decodePevLoc(m[1]!));
    for (const payload of decodedPayloads) {
      expect(payload).not.toBeNull();
      expect(payload?.fw).toBe("react");
      expect(payload?.f).toBe("src/App.tsx");
    }

    // Confirm the sliced source ranges correspond exclusively to <span>, <div>, <button>
    const slicedTags = decodedPayloads.map((p) =>
      appSource.slice(p!.r[0], p!.r[1])
    );
    expect(slicedTags.some((s) => s.startsWith("<span"))).toBe(true);
    expect(slicedTags.some((s) => s.startsWith("<div"))).toBe(true);
    expect(slicedTags.some((s) => s.startsWith("<button"))).toBe(true);
    expect(slicedTags.some((s) => s.startsWith("<MyButton"))).toBe(false);

    // Verify `?raw` skips instrumentation cleanly
    const rawRes = await rawLoopbackRequest({
      port: vitePort,
      path: "/src/App.tsx?raw",
    });
    expect(rawRes.statusCode).toBe(200);
    expect(rawRes.body).not.toContain(PEV_LOC_ATTR);

    // Verify Vue SFC instrumentation + skips directly via plugin transform hook
    const transformHook =
      typeof plugin.transform === "function"
        ? plugin.transform
        : plugin.transform?.handler;
    expect(transformHook).toBeDefined();

    const vueCode = `<template>
  <section class="card">
    <p>Hello Vue</p>
    <CustomChild />
  </section>
</template>
<script setup lang="ts">
const count = 1;
</script>`;
    const vueFile = path.join(projectDir, "src", "Card.vue");
    const vueTransformed = await transformHook?.call(
      {} as never,
      vueCode,
      vueFile
    );
    expect(vueTransformed).not.toBeNull();
    if (vueTransformed && typeof vueTransformed === "object" && "code" in vueTransformed) {
      expect(vueTransformed.code).toContain(`<section ${PEV_LOC_ATTR}="v1:`);
      expect(vueTransformed.code).toContain(`<p ${PEV_LOC_ATTR}="v1:`);
      expect(vueTransformed.code).toContain("<CustomChild />");
      expect(vueTransformed.code).not.toContain(`<CustomChild ${PEV_LOC_ATTR}`);
    }

    // Skip ?vue sub-request, node_modules, virtual module, and outside projectRoot
    expect(
      await transformHook?.call(
        {} as never,
        vueCode,
        `${vueFile}?vue&type=template`
      )
    ).toBeNull();
    expect(
      await transformHook?.call(
        {} as never,
        appSource,
        path.join(projectDir, "node_modules", "pkg", "index.tsx")
      )
    ).toBeNull();
    expect(
      await transformHook?.call(
        {} as never,
        appSource,
        "\0virtual:something.tsx"
      )
    ).toBeNull();
    expect(
      await transformHook?.call(
        {} as never,
        appSource,
        path.resolve(projectDir, "..", "outside.tsx")
      )
    ).toBeNull();

    // Verify enableReact: false and enableVue: false options cleanly disable instrumentation
    const disabledPlugin = pevVitePlugin({
      enableReact: false,
      enableVue: false,
    });
    const configResolved =
      typeof disabledPlugin.configResolved === "function"
        ? disabledPlugin.configResolved
        : disabledPlugin.configResolved?.handler;
    configResolved?.call(
      {} as never,
      { root: projectDir, command: "serve" } as never
    );
    const disabledTransform =
      typeof disabledPlugin.transform === "function"
        ? disabledPlugin.transform
        : disabledPlugin.transform?.handler;
    expect(
      await disabledTransform?.call(
        {} as never,
        appSource,
        path.join(projectDir, "src", "App.tsx")
      )
    ).toBeNull();
    expect(
      await disabledTransform?.call({} as never, vueCode, vueFile)
    ).toBeNull();
  });

  it("Production Build Zero-Leak Scan: vite.build() emits ZERO data-pev-loc, /__pev, hmr-bridge, or pev traces", async () => {
    const projectDir = await createTempProject({
      "index.html": `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Prod Build Test</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>`,
      "src/jsx-runtime.js": JSX_RUNTIME_STUB,
      "src/styles.css": `.card { padding: 16px; color: #111; }`,
      "src/App.tsx": `export function App() {
  return (
    <main className="card">
      <h1>Production App</h1>
      <button type="button">Submit</button>
    </main>
  );
}
`,
      "src/main.tsx": `import "./styles.css";
import { App } from "./App.tsx";
console.log(typeof App);
`,
    });
    cleanupTasks.push(() =>
      fs.rm(projectDir, { recursive: true, force: true })
    );

    const jsxStubPath = path.join(projectDir, "src", "jsx-runtime.js");
    const plugin = pevVitePlugin({
      daemonPort: 41234,
      proxySecret: "never-leak-this",
      cspNonce: "prod-nonce",
    });

    // Mandatory Vite contract: plugin only applies during serve.
    expect(plugin.apply).toBe("serve");

    await build({
      root: projectDir,
      configFile: false,
      logLevel: "silent",
      resolve: {
        alias: {
          "react/jsx-dev-runtime": jsxStubPath,
          "react/jsx-runtime": jsxStubPath,
        },
      },
      plugins: [plugin],
      build: {
        outDir: "dist",
        emptyOutDir: true,
        minify: false,
      },
    });

    const distDir = path.join(projectDir, "dist");
    const emittedFiles = await collectFilesRecursive(distDir);
    expect(emittedFiles.length).toBeGreaterThanOrEqual(2);

    const forbiddenPatterns = [
      /data-pev-loc/i,
      /data-pev-/i,
      /\/__pev/i,
      /hmr-bridge/i,
      /pev/i,
    ];

    for (const file of emittedFiles) {
      const content = await fs.readFile(file, "utf8");
      for (const pattern of forbiddenPatterns) {
        expect(
          content,
          `Unexpected match ${pattern} in emitted build artifact ${path.relative(distDir, file)}`
        ).not.toMatch(pattern);
      }
    }
  });
});
