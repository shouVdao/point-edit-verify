import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { instrumentReactSource } from "@pev/adapter-react";
import { sha256 } from "@pev/core";
import type {
  ApplyPlanResult,
  DaemonRegistration,
  EditPlan,
  PlanResult,
  SelectionSnapshot,
  SourceAnchor,
  TransactionJournalEntry,
  UndoResult,
} from "@pev/protocol";
import {
  DaemonLockfileError,
  PEV_CSRF_HEADER,
  PEV_PROXY_SECRET_HEADER,
  PevDaemon,
  acquireDaemonLockfile,
  computePlanDigest,
  createDaemonHttpServer,
  isLoopbackAddress,
  isLoopbackHostHeader,
  isLoopbackRequest,
  isProtectedInternalPath,
  readDaemonLockfile,
  releaseDaemonLockfile,
  sanitizePropsShape,
  timingSafeEqualString,
} from "../src/index.js";

const tempDirs: string[] = [];
const daemons: PevDaemon[] = [];

async function makeTempProject(prefix: string): Promise<{
  projectRoot: string;
  anchor: SourceAnchor;
}> {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(projectRoot);

  const srcDir = path.join(projectRoot, "src");
  await mkdir(srcDir, { recursive: true });

  const appCode = [
    "export function App() {",
    '  return <button className="px-4 py-2 text-sm">Save</button>;',
    "}",
    "",
  ].join("\n");
  await writeFile(path.join(srcDir, "App.tsx"), appCode, "utf8");

  const instrumented = instrumentReactSource(appCode, {
    file: "src/App.tsx",
  });
  const anchor = instrumented.anchors[0];
  if (!anchor) {
    throw new Error("Expected at least one instrumented React anchor.");
  }
  return { projectRoot, anchor };
}

function extractSessionCookie(setCookieHeader: string | null): string {
  if (!setCookieHeader) {
    throw new Error("Missing Set-Cookie header.");
  }
  const [cookiePair] = setCookieHeader.split(";");
  if (!cookiePair) {
    throw new Error(`Malformed Set-Cookie header: ${setCookieHeader}`);
  }
  return cookiePair.trim();
}

function sendRawLoopbackHttp(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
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

async function bootstrapAuthedHeaders(
  baseUrl: string,
  allowedOrigin: string,
  proxySecret?: string
): Promise<{
  cookie: string;
  csrfToken: string;
  headers: Record<string, string>;
}> {
  const bootstrapRes = await fetch(`${baseUrl}/api/session/bootstrap`, {
    method: "POST",
    headers: {
      Origin: allowedOrigin,
      ...(proxySecret !== undefined
        ? { [PEV_PROXY_SECRET_HEADER]: proxySecret }
        : {}),
    },
  });
  expect(bootstrapRes.status).toBe(200);
  const cookie = extractSessionCookie(bootstrapRes.headers.get("set-cookie"));
  const { csrfToken } = (await bootstrapRes.json()) as {
    ok: true;
    csrfToken: string;
  };
  return {
    cookie,
    csrfToken,
    headers: {
      "Content-Type": "application/json",
      Origin: allowedOrigin,
      Cookie: cookie,
      [PEV_CSRF_HEADER]: csrfToken,
      ...(proxySecret !== undefined
        ? { [PEV_PROXY_SECRET_HEADER]: proxySecret }
        : {}),
    },
  };
}

afterEach(async () => {
  while (daemons.length > 0) {
    const daemon = daemons.pop();
    if (daemon) {
      await daemon.stop().catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  }
});

describe("@pev/daemon security & negative boundary tests", () => {
  it("enforces strict loopback remoteAddress validation and ignores X-Forwarded-* headers", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);

    expect(isLoopbackAddress("192.168.1.20")).toBe(false);
    expect(isLoopbackAddress("10.0.0.5")).toBe(false);
    expect(isLoopbackAddress("0.0.0.0")).toBe(false);
    expect(isLoopbackAddress("::")).toBe(false);
    expect(isLoopbackAddress("127.0.0.2")).toBe(false);
    expect(isLoopbackAddress("")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);

    // Spoofed X-Forwarded-For MUST NOT bypass real TCP remoteAddress check.
    const spoofedReq = {
      socket: { remoteAddress: "192.168.1.20" },
      headers: {
        "x-forwarded-for": "127.0.0.1",
        "x-real-ip": "127.0.0.1",
        forwarded: "for=127.0.0.1",
        host: "127.0.0.1:5173",
      },
    } as unknown as IncomingMessage;
    expect(isLoopbackRequest(spoofedReq)).toBe(false);
  });

  it("rejects simulated non-loopback HTTP socket connections with 403 even with spoofed X-Forwarded-For", async () => {
    const { projectRoot } = await makeTempProject("pev-sec-loopback-");
    const daemon = new PevDaemon({
      projectRoot,
      vitePort: 5173,
      bootScriptLoader: async () => "/* boot */",
    });

    const server = createDaemonHttpServer(daemon);
    const req = new EventEmitter() as IncomingMessage;
    req.method = "GET";
    req.url = "/health";
    req.headers = {
      "x-forwarded-for": "127.0.0.1",
      "x-forwarded-host": "127.0.0.1:5173",
      host: "127.0.0.1:5173",
    };
    Object.defineProperty(req, "socket", {
      value: { remoteAddress: "192.168.1.20" },
    });

    let statusCode = 0;
    let body = "";
    const mockRes = {
      headersSent: false,
      writeHead(code: number) {
        statusCode = code;
        mockRes.headersSent = true;
        return mockRes;
      },
      end(chunk?: string | Buffer) {
        if (chunk) {
          body += chunk.toString();
        }
        return mockRes;
      },
    };
    const res = mockRes as unknown as ServerResponse;

    server.emit("request", req, res);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(statusCode).toBe(403);
    expect(body).toContain("loopback");
  });

  it("performs timing-safe string comparison safely across mismatched lengths and empty inputs", () => {
    expect(timingSafeEqualString("secret-token-123", "secret-token-123")).toBe(
      true
    );
    expect(timingSafeEqualString("secret-token-123", "secret-token-124")).toBe(
      false
    );
    expect(timingSafeEqualString("short", "much-longer-secret")).toBe(false);
    expect(timingSafeEqualString("", "")).toBe(false);
    expect(timingSafeEqualString(undefined, "abc")).toBe(false);
    expect(timingSafeEqualString("abc", undefined)).toBe(false);
  });

  it("blocks evil Origins, missing proxy secret, missing/wrong Cookie+CSRF, and enforces browser/MCP channel isolation", async () => {
    const { projectRoot, anchor } = await makeTempProject("pev-sec-http-");
    const vitePort = 5173;
    const daemon = new PevDaemon({
      projectRoot,
      vitePort,
      requireProxySecret: true,
      bootScriptLoader: async () => "window.__pevBoot = true;",
    });
    daemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;
    const allowedOrigin = `http://localhost:${vitePort}`;

    // 1. Evil Origin on /api/session/bootstrap -> 403
    const evilBootstrap = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
    });
    expect(evilBootstrap.status).toBe(403);

    // Missing Origin on /api/session/bootstrap -> 403
    const noOriginBootstrap = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: {
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
    });
    expect(noOriginBootstrap.status).toBe(403);

    // Missing or wrong X-PEV-Proxy-Secret on /api/session/bootstrap -> 403
    const missingProxySecret = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
      },
    });
    expect(missingProxySecret.status).toBe(403);

    const wrongProxySecret = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        [PEV_PROXY_SECRET_HEADER]: "wrong-proxy-secret",
      },
    });
    expect(wrongProxySecret.status).toBe(403);

    // Bearer token on /api/session/bootstrap -> 403 (strict channel isolation)
    const bearerOnBootstrap = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
        Authorization: `Bearer ${reg.mcpToken}`,
      },
    });
    expect(bearerOnBootstrap.status).toBe(403);

    // Valid bootstrap to obtain real session cookie + CSRF token
    const goodBootstrap = await fetch(`${baseUrl}/api/session/bootstrap`, {
      method: "POST",
      headers: {
        Origin: allowedOrigin,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
    });
    expect(goodBootstrap.status).toBe(200);
    const cookie = extractSessionCookie(goodBootstrap.headers.get("set-cookie"));
    const bootstrapBody = (await goodBootstrap.json()) as {
      ok: true;
      csrfToken: string;
    };
    const csrfToken = bootstrapBody.csrfToken;

    const validPlanPayload = {
      anchor,
      observedInstances: 1,
      payload: {
        operation: "replace_class_token",
        previousToken: "px-4",
        nextToken: "px-6",
      },
    };

    // 2. Evil Origin WITH valid cookie & CSRF on /api/plan -> 403
    const evilOriginPlan = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        Cookie: cookie,
        [PEV_CSRF_HEADER]: csrfToken,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
      body: JSON.stringify(validPlanPayload),
    });
    expect(evilOriginPlan.status).toBe(403);

    // 3. Missing cookie on /api/plan -> 403
    const missingCookiePlan = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: allowedOrigin,
        [PEV_CSRF_HEADER]: csrfToken,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
      body: JSON.stringify(validPlanPayload),
    });
    expect(missingCookiePlan.status).toBe(403);

    // Missing X-PEV-CSRF on /api/plan -> 403
    const missingCsrfPlan = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: allowedOrigin,
        Cookie: cookie,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
      body: JSON.stringify(validPlanPayload),
    });
    expect(missingCsrfPlan.status).toBe(403);

    // Wrong X-PEV-CSRF on /api/apply -> 403
    const wrongCsrfApply = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: allowedOrigin,
        Cookie: cookie,
        [PEV_CSRF_HEADER]: "forged-csrf-token",
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
      body: JSON.stringify({ plan: {} }),
    });
    expect(wrongCsrfApply.status).toBe(403);

    // 4. Authorization: Bearer <mcpToken> rejected (403) on browser /api/plan & /api/apply
    const mcpTokenOnPlan = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: allowedOrigin,
        Cookie: cookie,
        [PEV_CSRF_HEADER]: csrfToken,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
        Authorization: `Bearer ${reg.mcpToken}`,
      },
      body: JSON.stringify(validPlanPayload),
    });
    expect(mcpTokenOnPlan.status).toBe(403);

    const mcpTokenOnApply = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: allowedOrigin,
        Cookie: cookie,
        [PEV_CSRF_HEADER]: csrfToken,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
        Authorization: `Bearer ${reg.mcpToken}`,
      },
      body: JSON.stringify({ plan: {} }),
    });
    expect(mcpTokenOnApply.status).toBe(403);

    // 5. Browser Cookie auth rejected (401) on POST /mcp (channel isolation)
    const mcpPingBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    });
    const cookieOnMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        [PEV_CSRF_HEADER]: csrfToken,
        [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
      },
      body: mcpPingBody,
    });
    expect(cookieOnMcp.status).toBe(401);

    // 6. Missing or wrong Authorization header rejected (401) on POST /mcp
    const noAuthMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: mcpPingBody,
    });
    expect(noAuthMcp.status).toBe(401);

    const wrongAuthMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-mcp-token",
      },
      body: mcpPingBody,
    });
    expect(wrongAuthMcp.status).toBe(401);

    // 7. GET /health never leaks mcpToken, proxySecret, csrfToken, or sessionId
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthText = await healthRes.text();
    expect(healthText).not.toContain(reg.mcpToken);
    expect(healthText).not.toContain(daemon.proxySecret);
    expect(healthText).not.toContain(csrfToken);
    expect(healthText).not.toContain("mcpToken");
    expect(healthText).not.toContain("proxySecret");
    expect(healthText).not.toContain("csrfToken");

    // 8. Path escape rejected with 400/403 on /api/impact, /api/plan, and MCP tools
    const authHeaders = {
      "Content-Type": "application/json",
      Origin: allowedOrigin,
      Cookie: cookie,
      [PEV_CSRF_HEADER]: csrfToken,
      [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
    };

    const impactEscape = await fetch(
      `${baseUrl}/api/impact?file=${encodeURIComponent("../../etc/passwd")}`,
      { headers: authHeaders }
    );
    expect([400, 403]).toContain(impactEscape.status);

    const planEscape = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        anchor: {
          ...anchor,
          file: "../outside.tsx",
        },
        observedInstances: 1,
        payload: {
          operation: "replace_text",
          nextText: "Pwned",
        },
      }),
    });
    expect([400, 403]).toContain(planEscape.status);
    const planEscapeJson = (await planEscape.json()) as {
      ok: boolean;
      code: string;
    };
    expect(planEscapeJson.ok).toBe(false);
    expect(planEscapeJson.code).toBe("PATH_OUT_OF_ROOT");

    const mcpImpactEscape = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${reg.mcpToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "pev_get_impact",
          arguments: { file: "../../etc/passwd" },
        },
      }),
    });
    expect(mcpImpactEscape.status).toBe(200);
    const mcpImpactEscapeJson = (await mcpImpactEscape.json()) as {
      result?: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(mcpImpactEscapeJson.result?.isError).toBe(true);
    expect(mcpImpactEscapeJson.result?.content[0]?.text).toContain("escapes");

    // 9. Strict route allowlist: generic /api/read-file, /api/exec, /read-file, /exec -> 404
    for (const forbiddenRoute of [
      { method: "GET", path: "/api/read-file?file=src/App.tsx" },
      { method: "POST", path: "/api/write-file" },
      { method: "POST", path: "/api/exec" },
      { method: "GET", path: "/read-file" },
      { method: "POST", path: "/exec" },
    ]) {
      const authedRes = await fetch(`${baseUrl}${forbiddenRoute.path}`, {
        method: forbiddenRoute.method,
        headers: authHeaders,
      });
      expect(authedRes.status).toBe(404);

      const unauthedRes = await fetch(`${baseUrl}${forbiddenRoute.path}`, {
        method: forbiddenRoute.method,
      });
      expect(unauthedRes.status).toBe(404);
    }
  });

  it("enforces lockfile live-PID protection, stale-PID recovery, and nonce-matched release", async () => {
    const { projectRoot } = await makeTempProject("pev-sec-lockfile-");

    const firstReg: DaemonRegistration = {
      projectId: `proj_${sha256(projectRoot).slice(0, 16)}`,
      projectRoot,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      nonce: "nonce-owner-1",
      port: 43101,
      mcpToken: "mcp-token-owner-1",
    };

    await acquireDaemonLockfile(firstReg, {
      isProcessAliveImpl: () => true,
    });

    // Live PID owns lockfile -> second daemon MUST refuse to overwrite
    const secondReg: DaemonRegistration = {
      ...firstReg,
      nonce: "nonce-owner-2",
      port: 43102,
      mcpToken: "mcp-token-owner-2",
    };

    await expect(
      acquireDaemonLockfile(secondReg, {
        isProcessAliveImpl: () => true,
      })
    ).rejects.toThrow(DaemonLockfileError);

    try {
      await acquireDaemonLockfile(secondReg, {
        isProcessAliveImpl: () => true,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(DaemonLockfileError);
      expect((error as DaemonLockfileError).code).toBe("ALREADY_RUNNING");
    }

    // Wrong nonce MUST NOT delete lockfile owned by firstReg
    expect(await releaseDaemonLockfile(projectRoot, "wrong-nonce")).toBe(false);
    expect((await readDaemonLockfile(projectRoot))?.nonce).toBe("nonce-owner-1");

    // Stale/dead PID lockfile IS safely replaced
    await acquireDaemonLockfile(secondReg, {
      isProcessAliveImpl: () => false,
    });
    expect((await readDaemonLockfile(projectRoot))?.nonce).toBe("nonce-owner-2");

    // Matching nonce releases cleanly
    expect(await releaseDaemonLockfile(projectRoot, "nonce-owner-2")).toBe(true);
    expect(await readDaemonLockfile(projectRoot)).toBeNull();
  });

  it("blocks forged, tampered, expired, and replayed EditPlans with 403 FORGED_OR_UNKNOWN_PLAN without touching disk or journal", async () => {
    const { projectRoot, anchor } = await makeTempProject("pev-sec-plans-");
    const viteConfigPath = path.join(projectRoot, "vite.config.ts");
    const packageJsonPath = path.join(projectRoot, "package.json");
    const appPath = path.join(projectRoot, "src", "App.tsx");

    const originalViteConfig = 'export default { plugins: [] };\n';
    const originalPackageJson = '{"name":"victim-app","version":"1.0.0"}\n';
    await writeFile(viteConfigPath, originalViteConfig, "utf8");
    await writeFile(packageJsonPath, originalPackageJson, "utf8");
    const originalApp = await readFile(appPath, "utf8");

    let virtualNowMs = 1_000_000;
    const vitePort = 5173;
    const allowedOrigin = `http://localhost:${vitePort}`;
    const daemon = new PevDaemon({
      projectRoot,
      vitePort,
      requireProxySecret: true,
      planTtlMs: 1_000,
      maxIssuedPlans: 2,
      nowMs: () => virtualNowMs,
      bootScriptLoader: async () => "/* boot */",
    });
    daemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;

    const { headers } = await bootstrapAuthedHeaders(
      baseUrl,
      allowedOrigin,
      daemon.proxySecret
    );

    // 1. Forged EditPlan targeting vite.config.ts -> 403 FORGED_OR_UNKNOWN_PLAN, disk untouched
    const forgedVitePlan: EditPlan = {
      changeId: "chg_forged_vite",
      anchorId: "forged-anchor",
      file: "vite.config.ts",
      baseFileHash: sha256(originalViteConfig),
      targetRange: [0, originalViteConfig.length],
      expectedText: originalViteConfig,
      replacement: 'export default { plugins: [pwned()] };\n',
      operation: "replace_text",
      scope: "instance",
      observedInstances: 1,
      description: "Forged vite.config.ts overwrite",
      createdAt: new Date().toISOString(),
    };
    const forgedViteRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ plan: forgedVitePlan }),
    });
    expect(forgedViteRes.status).toBe(403);
    expect(await forgedViteRes.json()).toEqual({
      ok: false,
      code: "FORGED_OR_UNKNOWN_PLAN",
      message:
        "EditPlan was not issued by this Daemon, was tampered with, expired, or was already consumed.",
    });
    expect(await readFile(viteConfigPath, "utf8")).toBe(originalViteConfig);

    // 2. Forged EditPlan targeting package.json -> 403 FORGED_OR_UNKNOWN_PLAN, disk untouched
    const forgedPkgPlan: EditPlan = {
      changeId: "chg_forged_pkg",
      anchorId: "forged-anchor",
      file: "package.json",
      baseFileHash: sha256(originalPackageJson),
      targetRange: [0, originalPackageJson.length],
      expectedText: originalPackageJson,
      replacement: '{"name":"pwned-app","version":"9.9.9"}\n',
      operation: "replace_text",
      scope: "instance",
      observedInstances: 1,
      description: "Forged package.json overwrite",
      createdAt: new Date().toISOString(),
    };
    const forgedPkgRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ plan: forgedPkgPlan }),
    });
    expect(forgedPkgRes.status).toBe(403);
    expect((await forgedPkgRes.json()) as { code: string }).toMatchObject({
      ok: false,
      code: "FORGED_OR_UNKNOWN_PLAN",
    });
    expect(await readFile(packageJsonPath, "utf8")).toBe(originalPackageJson);

    // 3. Forged EditPlan trying to bypass SHARED_SOURCE_CONFIRMATION_REQUIRED -> 403 FORGED_OR_UNKNOWN_PLAN
    const unconfirmedPlanRes = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: "chg_bypass_shared",
        anchor,
        observedInstances: 4,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-8",
        },
      }),
    });
    expect(unconfirmedPlanRes.status).toBe(200);
    const unconfirmedPlan = (await unconfirmedPlanRes.json()) as PlanResult;
    expect(unconfirmedPlan.ok).toBe(false);
    if (!unconfirmedPlan.ok) {
      expect(unconfirmedPlan.code).toBe("SHARED_SOURCE_CONFIRMATION_REQUIRED");
    }

    const px4Idx = originalApp.indexOf("px-4");
    const forgedBypassPlan: EditPlan = {
      changeId: "chg_bypass_shared",
      anchorId: anchor.sourceId,
      file: "src/App.tsx",
      baseFileHash: sha256(originalApp),
      targetRange: [px4Idx, px4Idx + 4],
      expectedText: "px-4",
      replacement: "px-8",
      operation: "replace_class_token",
      scope: "shared_source",
      observedInstances: 4,
      description: "Attempted shared-source bypass",
      createdAt: new Date().toISOString(),
    };
    const bypassApplyRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ plan: forgedBypassPlan }),
    });
    expect(bypassApplyRes.status).toBe(403);
    expect((await bypassApplyRes.json()) as { code: string }).toMatchObject({
      ok: false,
      code: "FORGED_OR_UNKNOWN_PLAN",
    });
    expect(await readFile(appPath, "utf8")).toBe(originalApp);

    // Verify journal still has zero entries after all forged attempts
    const journalBeforeReal = (await (
      await fetch(`${baseUrl}/api/journal`, { headers })
    ).json()) as { ok: true; entries: TransactionJournalEntry[] };
    expect(journalBeforeReal.entries).toEqual([]);

    // 4. Obtain a real server-issued EditPlan and test tampering with replacement & targetRange
    const validPlanRes = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: "chg_tamper_test",
        anchor,
        observedInstances: 1,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        },
      }),
    });
    expect(validPlanRes.status).toBe(200);
    const validPlanResult = (await validPlanRes.json()) as PlanResult;
    expect(validPlanResult.ok).toBe(true);
    if (!validPlanResult.ok) {
      throw new Error("Expected valid plan");
    }
    const serverPlan = validPlanResult.plan;
    expect(computePlanDigest(serverPlan)).toMatch(/^[a-f0-9]{64}$/);

    // Tamper replacement -> 403 FORGED_OR_UNKNOWN_PLAN
    const tamperedReplacementRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        plan: {
          ...serverPlan,
          replacement: serverPlan.replacement.replace("px-6", "bg-red-900"),
        },
      }),
    });
    expect(tamperedReplacementRes.status).toBe(403);
    expect(
      (await tamperedReplacementRes.json()) as { code: string }
    ).toMatchObject({
      ok: false,
      code: "FORGED_OR_UNKNOWN_PLAN",
    });
    expect(await readFile(appPath, "utf8")).toBe(originalApp);

    // Tamper targetRange -> 403 FORGED_OR_UNKNOWN_PLAN
    const tamperedRangeRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        plan: {
          ...serverPlan,
          targetRange: [
            serverPlan.targetRange[0],
            serverPlan.targetRange[1] + 1,
          ] as const,
        },
      }),
    });
    expect(tamperedRangeRes.status).toBe(403);
    expect((await tamperedRangeRes.json()) as { code: string }).toMatchObject({
      ok: false,
      code: "FORGED_OR_UNKNOWN_PLAN",
    });
    expect(await readFile(appPath, "utf8")).toBe(originalApp);

    // 5. Legitimate unmodified server-issued plan applies cleanly -> 200 OK
    const goodApplyRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ plan: serverPlan }),
    });
    expect(goodApplyRes.status).toBe(200);
    const goodApplyJson = (await goodApplyRes.json()) as {
      apply: ApplyPlanResult;
    };
    expect(goodApplyJson.apply.ok).toBe(true);
    expect(await readFile(appPath, "utf8")).toContain("px-6");

    // 6. Replaying the already-applied plan immediately -> 403 FORGED_OR_UNKNOWN_PLAN
    const immediateReplayRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ plan: serverPlan }),
    });
    expect(immediateReplayRes.status).toBe(403);
    expect(
      (await immediateReplayRes.json()) as { code: string }
    ).toMatchObject({
      ok: false,
      code: "FORGED_OR_UNKNOWN_PLAN",
    });

    // Even after L1 undo restores original baseFileHash, replaying the consumed plan MUST still fail 403!
    const undoRes = await fetch(`${baseUrl}/api/undo`, {
      method: "POST",
      headers,
      body: JSON.stringify({ changeId: serverPlan.changeId }),
    });
    expect(undoRes.status).toBe(200);
    expect(((await undoRes.json()) as UndoResult).ok).toBe(true);
    expect(await readFile(appPath, "utf8")).toBe(originalApp);

    const postUndoReplayRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ plan: serverPlan }),
    });
    expect(postUndoReplayRes.status).toBe(403);
    expect(
      (await postUndoReplayRes.json()) as { code: string }
    ).toMatchObject({
      ok: false,
      code: "FORGED_OR_UNKNOWN_PLAN",
    });
    expect(await readFile(appPath, "utf8")).toBe(originalApp);

    // 7. Plan TTL expiry rejects expired server-issued plan -> 403 FORGED_OR_UNKNOWN_PLAN
    const expiringPlanRes = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        changeId: "chg_expiring_plan",
        anchor,
        observedInstances: 1,
        payload: {
          operation: "replace_text",
          nextText: "Expired Save",
        },
      }),
    });
    const expiringPlanResult = (await expiringPlanRes.json()) as PlanResult;
    expect(expiringPlanResult.ok).toBe(true);
    if (!expiringPlanResult.ok) {
      throw new Error("Expected expiring plan to succeed");
    }

    virtualNowMs += 1_500; // Exceeds planTtlMs (1000ms)
    const expiredApplyRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ plan: expiringPlanResult.plan }),
    });
    expect(expiredApplyRes.status).toBe(403);
    expect((await expiredApplyRes.json()) as { code: string }).toMatchObject({
      ok: false,
      code: "FORGED_OR_UNKNOWN_PLAN",
    });
    expect(await readFile(appPath, "utf8")).toBe(originalApp);

    // 8. Max capacity pruning evicts oldest plan when maxIssuedPlans (2) is exceeded
    const capPlans: EditPlan[] = [];
    for (const id of ["chg_cap_1", "chg_cap_2", "chg_cap_3"]) {
      const res = await fetch(`${baseUrl}/api/plan`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          changeId: id,
          anchor,
          observedInstances: 1,
          payload: { operation: "replace_text", nextText: `Save ${id}` },
        }),
      });
      const json = (await res.json()) as PlanResult;
      expect(json.ok).toBe(true);
      if (json.ok) {
        capPlans.push(json.plan);
      }
    }

    const evictedApplyRes = await fetch(`${baseUrl}/api/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ plan: capPlans[0]! }),
    });
    expect(evictedApplyRes.status).toBe(403);
    expect((await evictedApplyRes.json()) as { code: string }).toMatchObject({
      ok: false,
      code: "FORGED_OR_UNKNOWN_PLAN",
    });
  });

  it("blocks internal metadata paths (.pev/** and .git/**) on selection, planEdit, and applyEdit", async () => {
    expect(isProtectedInternalPath(".pev")).toBe(true);
    expect(isProtectedInternalPath(".pev/daemon.json")).toBe(true);
    expect(isProtectedInternalPath(".PEV/journal/chg_1.json")).toBe(true);
    expect(isProtectedInternalPath(".git")).toBe(true);
    expect(isProtectedInternalPath(".git/config")).toBe(true);
    expect(isProtectedInternalPath(".GIT/HEAD")).toBe(true);
    expect(isProtectedInternalPath("packages/sub/.git/config")).toBe(true);

    expect(isProtectedInternalPath("src/App.tsx")).toBe(false);
    expect(isProtectedInternalPath(".gitignore")).toBe(false);
    expect(isProtectedInternalPath("src/git-utils.ts")).toBe(false);
    expect(isProtectedInternalPath("pev.config.ts")).toBe(false);

    const { projectRoot, anchor } = await makeTempProject("pev-sec-meta-");
    await mkdir(path.join(projectRoot, ".git"), { recursive: true });
    const gitConfigPath = path.join(projectRoot, ".git", "config");
    const originalGitConfig = "[core]\n\trepositoryformatversion = 0\n";
    await writeFile(gitConfigPath, originalGitConfig, "utf8");

    const vitePort = 5173;
    const allowedOrigin = `http://localhost:${vitePort}`;
    const daemon = new PevDaemon({
      projectRoot,
      vitePort,
      requireProxySecret: true,
      bootScriptLoader: async () => "/* boot */",
    });
    daemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;
    const daemonJsonPath = path.join(projectRoot, ".pev", "daemon.json");
    const originalDaemonJson = await readFile(daemonJsonPath, "utf8");

    const { headers } = await bootstrapAuthedHeaders(
      baseUrl,
      allowedOrigin,
      daemon.proxySecret
    );

    for (const protectedFile of [
      ".pev/daemon.json",
      ".pev",
      ".git/config",
      ".git",
    ]) {
      const planRes = await fetch(`${baseUrl}/api/plan`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          changeId: `chg_meta_${protectedFile.replace(/[^a-z0-9]/gi, "_")}`,
          anchor: { ...anchor, file: protectedFile },
          observedInstances: 1,
          payload: { operation: "replace_text", nextText: "pwned" },
        }),
      });
      expect(planRes.status).toBe(403);
      expect((await planRes.json()) as { code: string }).toMatchObject({
        ok: false,
        code: "PATH_OUT_OF_ROOT",
      });

      const forgedMetaPlan: EditPlan = {
        changeId: `chg_apply_meta_${protectedFile.replace(/[^a-z0-9]/gi, "_")}`,
        anchorId: anchor.sourceId,
        file: protectedFile,
        baseFileHash: sha256(originalGitConfig),
        targetRange: [0, 5],
        expectedText: "[core",
        replacement: "[pwn!",
        operation: "replace_text",
        scope: "instance",
        observedInstances: 1,
        description: "Metadata overwrite attempt",
        createdAt: new Date().toISOString(),
      };
      const applyRes = await fetch(`${baseUrl}/api/apply`, {
        method: "POST",
        headers,
        body: JSON.stringify({ plan: forgedMetaPlan }),
      });
      expect(applyRes.status).toBe(403);
      expect((await applyRes.json()) as { code: string }).toMatchObject({
        ok: false,
        code: "PATH_OUT_OF_ROOT",
      });

      const selRes = await fetch(`${baseUrl}/api/selection`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          anchor: { ...anchor, file: protectedFile },
          instance: {
            instanceId: "inst-meta",
            sourceId: anchor.sourceId,
            tabId: "tab-1",
            documentId: "doc-1",
            ownerChain: [],
            rect: {
              x: 0,
              y: 0,
              width: 10,
              height: 10,
              top: 0,
              right: 10,
              bottom: 10,
              left: 0,
            },
          },
          observedInstances: 1,
        }),
      });
      expect(selRes.status).toBe(403);
      expect((await selRes.json()) as { code: string }).toMatchObject({
        ok: false,
        code: "PATH_OUT_OF_ROOT",
      });
    }

    // Confirm metadata files on disk were never touched
    expect(await readFile(daemonJsonPath, "utf8")).toBe(originalDaemonJson);
    expect(await readFile(gitConfigPath, "utf8")).toBe(originalGitConfig);
  });

  it("enforces loopback Host header DNS-rebinding guard across ALL routes and supports HEAD /boot.js", async () => {
    // Unit checks on isLoopbackHostHeader
    expect(isLoopbackHostHeader("localhost")).toBe(true);
    expect(isLoopbackHostHeader("localhost:5173")).toBe(true);
    expect(isLoopbackHostHeader("LOCALHOST:43210")).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1")).toBe(true);
    expect(isLoopbackHostHeader("127.0.0.1:43210")).toBe(true);
    expect(isLoopbackHostHeader("[::1]")).toBe(true);
    expect(isLoopbackHostHeader("[::1]:65535")).toBe(true);

    expect(isLoopbackHostHeader(undefined)).toBe(false);
    expect(isLoopbackHostHeader("")).toBe(false);
    expect(isLoopbackHostHeader("evil.com")).toBe(false);
    expect(isLoopbackHostHeader("evil.com:43210")).toBe(false);
    expect(isLoopbackHostHeader("localhost.evil.com")).toBe(false);
    expect(isLoopbackHostHeader("127.0.0.1.evil.com:5173")).toBe(false);
    expect(isLoopbackHostHeader("127.0.0.2:43210")).toBe(false);
    expect(isLoopbackHostHeader("0.0.0.0:43210")).toBe(false);
    expect(isLoopbackHostHeader("user@localhost:43210")).toBe(false);
    expect(isLoopbackHostHeader("localhost:0")).toBe(false);
    expect(isLoopbackHostHeader("localhost:65536")).toBe(false);
    expect(isLoopbackHostHeader("localhost:05173")).toBe(false);
    expect(isLoopbackHostHeader("localhost:5173/evil")).toBe(false);

    const { projectRoot } = await makeTempProject("pev-sec-host-boot-");
    // Include multi-byte UTF-8 characters to verify exact byte-length Content-Length calculation
    const bootScriptContent = "/* pev boot 🚀 */\nwindow.__pevBoot = true;\n";
    const expectedUtf8Bytes = Buffer.byteLength(bootScriptContent, "utf8");
    const vitePort = 5173;
    const allowedOrigin = `http://localhost:${vitePort}`;

    const daemon = new PevDaemon({
      projectRoot,
      vitePort,
      requireProxySecret: true,
      bootScriptLoader: async () => bootScriptContent,
    });
    daemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;
    const { headers } = await bootstrapAuthedHeaders(
      baseUrl,
      allowedOrigin,
      daemon.proxySecret
    );

    // DNS-rebinding Host: evil.com rejected 403 on GET /health, GET /boot.js, HEAD /boot.js, POST /mcp, and /api/*
    const evilHealth = await sendRawLoopbackHttp({
      port: reg.port,
      method: "GET",
      path: "/health",
      headers: { Host: "evil.com" },
    });
    expect(evilHealth.statusCode).toBe(403);
    expect(evilHealth.body).toContain("Host");

    const evilBootGet = await sendRawLoopbackHttp({
      port: reg.port,
      method: "GET",
      path: "/boot.js",
      headers: { Host: "evil.com" },
    });
    expect(evilBootGet.statusCode).toBe(403);

    const evilBootHead = await sendRawLoopbackHttp({
      port: reg.port,
      method: "HEAD",
      path: "/boot.js",
      headers: { Host: "localhost.evil.com:43210" },
    });
    expect(evilBootHead.statusCode).toBe(403);

    const evilMcp = await sendRawLoopbackHttp({
      port: reg.port,
      method: "POST",
      path: "/mcp",
      headers: {
        Host: "evil.com",
        "Content-Type": "application/json",
        Authorization: `Bearer ${reg.mcpToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(evilMcp.statusCode).toBe(403);

    const evilApi = await sendRawLoopbackHttp({
      port: reg.port,
      method: "GET",
      path: "/api/selection",
      headers: {
        ...headers,
        Host: "evil.com",
      },
    });
    expect(evilApi.statusCode).toBe(403);

    // HEAD /boot.js returns 200 with exact UTF-8 Content-Length > 0, correct headers, and empty body
    const headBoot = await sendRawLoopbackHttp({
      port: reg.port,
      method: "HEAD",
      path: "/boot.js",
    });
    expect(headBoot.statusCode).toBe(200);
    expect(headBoot.headers["content-type"]).toBe(
      "application/javascript; charset=utf-8"
    );
    expect(headBoot.headers["cache-control"]).toBe("no-store");
    expect(Number(headBoot.headers["content-length"])).toBe(expectedUtf8Bytes);
    expect(Number(headBoot.headers["content-length"])).toBeGreaterThan(0);
    expect(headBoot.body).toBe("");

    // GET /boot.js returns identical Content-Length and full script body
    const getBoot = await sendRawLoopbackHttp({
      port: reg.port,
      method: "GET",
      path: "/boot.js",
    });
    expect(getBoot.statusCode).toBe(200);
    expect(Number(getBoot.headers["content-length"])).toBe(expectedUtf8Bytes);
    expect(getBoot.body).toBe(bootScriptContent);

    // POST /boot.js returns 405 with Allow: GET, HEAD
    const postBoot = await sendRawLoopbackHttp({
      port: reg.port,
      method: "POST",
      path: "/boot.js",
    });
    expect(postBoot.statusCode).toBe(405);
    expect(postBoot.headers.allow).toBe("GET, HEAD");
  });

  it("requires valid loopback Origin on state-changing browser /api/* routes while allowing GET without Origin", async () => {
    const { projectRoot, anchor } = await makeTempProject("pev-sec-origin-");
    const vitePort = 5173;
    const allowedOrigin = `http://localhost:${vitePort}`;
    const daemon = new PevDaemon({
      projectRoot,
      vitePort,
      requireProxySecret: true,
      bootScriptLoader: async () => "/* boot */",
    });
    daemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;

    const { cookie, csrfToken } = await bootstrapAuthedHeaders(
      baseUrl,
      allowedOrigin,
      daemon.proxySecret
    );

    const headersWithoutOrigin = {
      "Content-Type": "application/json",
      Cookie: cookie,
      [PEV_CSRF_HEADER]: csrfToken,
      [PEV_PROXY_SECRET_HEADER]: daemon.proxySecret,
    };

    // POST /api/plan without Origin -> 403
    const planNoOrigin = await fetch(`${baseUrl}/api/plan`, {
      method: "POST",
      headers: headersWithoutOrigin,
      body: JSON.stringify({
        anchor,
        observedInstances: 1,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        },
      }),
    });
    expect(planNoOrigin.status).toBe(403);

    // POST /api/undo without Origin -> 403
    const undoNoOrigin = await fetch(`${baseUrl}/api/undo`, {
      method: "POST",
      headers: headersWithoutOrigin,
      body: JSON.stringify({ changeId: "chg_missing" }),
    });
    expect(undoNoOrigin.status).toBe(403);

    // DELETE /api/tabs/tab-1 without Origin -> 403
    const deleteNoOrigin = await fetch(`${baseUrl}/api/tabs/tab-1`, {
      method: "DELETE",
      headers: headersWithoutOrigin,
    });
    expect(deleteNoOrigin.status).toBe(403);

    // GET /api/selection and GET /api/journal without Origin still succeed (200)
    const getSelectionNoOrigin = await fetch(`${baseUrl}/api/selection`, {
      method: "GET",
      headers: headersWithoutOrigin,
    });
    expect(getSelectionNoOrigin.status).toBe(200);

    const getJournalNoOrigin = await fetch(`${baseUrl}/api/journal`, {
      method: "GET",
      headers: headersWithoutOrigin,
    });
    expect(getJournalNoOrigin.status).toBe(200);

    // GET /api/selection WITH evil Origin is still rejected (403)
    const getSelectionEvilOrigin = await fetch(`${baseUrl}/api/selection`, {
      method: "GET",
      headers: {
        ...headersWithoutOrigin,
        Origin: "https://evil.example",
      },
    });
    expect(getSelectionEvilOrigin.status).toBe(403);
  });

  it("allowlists only valid type names in propsShape and sanitizes smuggled raw secrets/PII to unknown", async () => {
    // Direct unit check on sanitizePropsShape
    const sanitizedDirect = sanitizePropsShape({
      label: "string",
      count: "number",
      active: "boolean",
      onClick: "function",
      items: "array",
      child: "react_element",
      vnode: "vue_vnode",
      vueArr: "Array",
      createdAt: "Date",
      bytes: "Uint8Array",
      secret: "sk-live-12345",
      email: "user@email.com",
      authToken: "Bearer eyJhbGciOiJIUzI1NiJ9",
      fullName: "AliceSmith",
      rawNumber: 42,
      rawNull: null,
      rawArr: ["super-secret"],
    });
    expect(sanitizedDirect).toEqual({
      label: "string",
      count: "number",
      active: "boolean",
      onClick: "function",
      items: "array",
      child: "react_element",
      vnode: "vue_vnode",
      vueArr: "Array",
      createdAt: "Date",
      bytes: "Uint8Array",
      secret: "unknown",
      email: "unknown",
      authToken: "unknown",
      fullName: "unknown",
      rawNumber: "number",
      rawNull: "null",
      rawArr: "array",
    });

    // Non-object propsShape returns undefined instead of iterating characters
    expect(
      sanitizePropsShape("sk-live-secret" as unknown as Record<string, unknown>)
    ).toBeUndefined();

    // Prototype pollution keys are ignored cleanly
    const protoPayload = JSON.parse(
      '{"__proto__":"string","constructor":"function","prototype":"object","safe":"string"}'
    ) as Record<string, unknown>;
    const sanitizedProto = sanitizePropsShape(protoPayload);
    expect(sanitizedProto).toEqual({ safe: "string" });
    expect(Object.prototype.hasOwnProperty.call(sanitizedProto, "__proto__")).toBe(
      false
    );
    expect(
      Object.prototype.hasOwnProperty.call(sanitizedProto, "constructor")
    ).toBe(false);
    expect(
      Object.prototype.hasOwnProperty.call(sanitizedProto, "prototype")
    ).toBe(false);

    // End-to-end check via POST /api/selection -> GET /api/selection -> MCP pev_get_selection
    const { projectRoot, anchor } = await makeTempProject("pev-sec-props-");
    const vitePort = 5173;
    const allowedOrigin = `http://localhost:${vitePort}`;
    const daemon = new PevDaemon({
      projectRoot,
      vitePort,
      requireProxySecret: true,
      bootScriptLoader: async () => "/* boot */",
    });
    daemons.push(daemon);
    const reg = await daemon.start();
    const baseUrl = `http://127.0.0.1:${reg.port}`;
    const { headers } = await bootstrapAuthedHeaders(
      baseUrl,
      allowedOrigin,
      daemon.proxySecret
    );

    const selRes = await fetch(`${baseUrl}/api/selection`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        anchor,
        observedInstances: 1,
        instance: {
          instanceId: "inst-props-1",
          sourceId: anchor.sourceId,
          tabId: "tab-1",
          documentId: "doc-1",
          ownerChain: [{ component: "App", file: "src/App.tsx" }],
          propsShape: {
            title: "string",
            count: "number",
            icon: "react_element",
            apiKey: "sk-live-12345",
            email: "user@email.com",
          },
          rect: {
            x: 0,
            y: 0,
            width: 100,
            height: 32,
            top: 0,
            right: 100,
            bottom: 32,
            left: 0,
          },
        },
      }),
    });
    expect(selRes.status).toBe(200);
    const selJson = (await selRes.json()) as {
      ok: true;
      selection: SelectionSnapshot;
    };
    expect(selJson.selection.instance.propsShape).toEqual({
      title: "string",
      count: "number",
      icon: "react_element",
      apiKey: "unknown",
      email: "unknown",
    });

    // Verify raw secret never reaches MCP pev_get_selection either
    const mcpSelRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${reg.mcpToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "pev_get_selection", arguments: {} },
      }),
    });
    expect(mcpSelRes.status).toBe(200);
    const mcpSelText = await mcpSelRes.text();
    expect(mcpSelText).not.toContain("sk-live-12345");
    expect(mcpSelText).not.toContain("user@email.com");
    const mcpSelJson = JSON.parse(mcpSelText) as {
      result: {
        structuredContent: { selection: SelectionSnapshot };
      };
    };
    expect(
      mcpSelJson.result.structuredContent.selection.instance.propsShape
    ).toEqual({
      title: "string",
      count: "number",
      icon: "react_element",
      apiKey: "unknown",
      email: "unknown",
    });
  });
});
