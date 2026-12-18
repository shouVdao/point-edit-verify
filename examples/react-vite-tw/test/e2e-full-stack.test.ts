import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodePevLoc,
  pevLocToAnchor,
  sha256,
} from "@pev/core";
import {
  PEV_CSRF_HEADER,
  PEV_PROXY_SECRET_HEADER,
  PevDaemon,
} from "@pev/daemon";
import {
  createStdioMcpBridge,
  type JsonRpcResponse,
} from "@pev/mcp";
import type {
  ApplyPlanResult,
  DaemonRegistration,
  PlanResult,
  RuntimeBaseline,
  RuntimeInstance,
  RuntimeObservation,
  SelectionSnapshot,
  SessionBootstrapResponse,
  SourceAnchor,
  StaticImpactReport,
  TransactionJournalEntry,
  UndoResult,
  VerificationEvidence,
  WriteAuditReport,
} from "@pev/protocol";
import {
  BOOT_SCRIPT_PUBLIC_PATH,
  HMR_BRIDGE_PUBLIC_PATH,
  pevVitePlugin,
} from "@pev/vite";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE_ROOT = path.resolve(TEST_DIR, "..");

const EXAMPLE_FILES_TO_COPY: readonly string[] = [
  "index.html",
  "package.json",
  "src/index.css",
  "src/main.tsx",
  "src/App.tsx",
  "src/components/HeroCard.tsx",
  "src/components/SharedList.tsx",
  "src/components/PortalAndFragment.tsx",
  "src/components/UnicodeCrlfCard.tsx",
  "src/components/DynamicBoundaryCard.tsx",
];

interface RawHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface FullStackHarness {
  tempProjectDir: string;
  daemon: PevDaemon;
  registration: DaemonRegistration;
  viteServer: ViteDevServer;
  vitePort: number;
  viteOrigin: string;
  close: () => Promise<void>;
}

interface AuthenticatedBrowserSession {
  cookiePair: string;
  setCookieHeaders: string[];
  csrfToken: string;
  bootstrap: SessionBootstrapResponse;
  headers: Record<string, string>;
}

function loopbackRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawHttpResponse> {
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

function getViteListeningPort(server: ViteDevServer): number {
  const addr = server.httpServer?.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Vite dev server is not listening on a TCP port.");
  }
  return addr.port;
}

function extractSetCookiePair(setCookies: string[]): string {
  const sessionCookie = setCookies.find((header) =>
    header.startsWith("pev_session=")
  );
  if (!sessionCookie) {
    throw new Error("Missing pev_session Set-Cookie header.");
  }
  const [pair] = sessionCookie.split(";");
  return (pair ?? "").trim();
}

function extractAnchorsFromServedJs(jsCode: string): SourceAnchor[] {
  const anchors: SourceAnchor[] = [];
  const regex = /"data-pev-loc"\s*:\s*"(v1:[A-Za-z0-9_-]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(jsCode)) !== null) {
    const rawLoc = match[1];
    if (!rawLoc) {
      continue;
    }
    const payload = decodePevLoc(rawLoc);
    expect(payload, `Expected valid data-pev-loc payload for ${rawLoc}`).not.toBeNull();
    if (payload) {
      anchors.push(pevLocToAnchor(payload));
    }
  }
  return anchors;
}

function findAnchorMatchingSnippet(
  anchors: readonly SourceAnchor[],
  sourceText: string,
  predicate: (slice: string) => boolean,
  description: string
): SourceAnchor {
  const found = anchors.find((anchor) =>
    predicate(sourceText.slice(anchor.range[0], anchor.range[1]))
  );
  if (!found) {
    throw new Error(`Could not find SourceAnchor matching: ${description}`);
  }
  return found;
}

function makeRuntimeInstance(
  sourceId: string,
  componentName: string,
  file: string,
  tabId = "tab-e2e-1",
  documentId = "doc-e2e-1"
): RuntimeInstance {
  return {
    instanceId: `inst-${sourceId.slice(0, 8)}`,
    sourceId,
    tabId,
    documentId,
    ownerChain: [
      { component: "App", file: "src/App.tsx" },
      { component: componentName, file },
    ],
    propsShape: {
      onLaunch: "function",
      active: "boolean",
    },
    rect: {
      x: 24,
      y: 48,
      width: 320,
      height: 44,
      top: 48,
      right: 344,
      bottom: 92,
      left: 24,
    },
  };
}

async function linkExampleNodeModules(
  sourceDir: string,
  destDir: string
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    if (entry.name === ".bin" || entry.name.startsWith(".vite")) continue;
    const sourcePath = path.join(sourceDir, entry.name);
    if (entry.name.startsWith("@")) {
      const destScope = path.join(destDir, entry.name);
      await mkdir(destScope, { recursive: true });
      for (const scoped of await readdir(sourcePath, { withFileTypes: true })) {
        const scopedPath = path.join(sourcePath, scoped.name);
        if (!(await stat(scopedPath)).isDirectory()) continue;
        await symlink(
          await realpath(scopedPath),
          path.join(destScope, scoped.name),
          process.platform === "win32" ? "junction" : "dir"
        );
      }
      continue;
    }
    if (!(await stat(sourcePath)).isDirectory()) continue;
    await symlink(
      await realpath(sourcePath),
      path.join(destDir, entry.name),
      process.platform === "win32" ? "junction" : "dir"
    );
  }
}

async function copyExampleProjectToTemp(prefix: string): Promise<{
  tempDir: string;
}> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), prefix));

  // Create .git/info/exclude so daemon lockfile hygiene works cleanly in isolation.
  await mkdir(path.join(tempDir, ".git", "info"), { recursive: true });
  await writeFile(
    path.join(tempDir, ".git", "info", "exclude"),
    "# isolated temp git exclude\n",
    "utf8"
  );

  // Copy exact raw bytes (preserving CRLF in UnicodeCrlfCard.tsx!).
  for (const relPath of EXAMPLE_FILES_TO_COPY) {
    const srcAbs = path.join(EXAMPLE_ROOT, relPath);
    const dstAbs = path.join(tempDir, relPath);
    await mkdir(path.dirname(dstAbs), { recursive: true });
    const rawBytes = await readFile(srcAbs);
    await writeFile(dstAbs, rawBytes);
  }

  const sourceNodeModules = path.join(EXAMPLE_ROOT, "node_modules");
  // Link each package using its absolute physical target. An outer junction
  // over a pnpm node_modules directory breaks relative package symlinks on
  // Windows when accessed through the temp path.
  await linkExampleNodeModules(sourceNodeModules, path.join(tempDir, "node_modules"));

  return { tempDir };
}

async function startRealFullStack(prefix: string): Promise<FullStackHarness> {
  const { tempDir } = await copyExampleProjectToTemp(prefix);
  const viteCacheDir = await mkdtemp(
    path.join(os.tmpdir(), "pev-vite-cache-")
  );

  // Real PevDaemon with default real @pev/overlay dist/boot.js loader!
  const daemon = new PevDaemon({
    projectRoot: tempDir,
    requireProxySecret: true,
    hmrTimeoutMs: 5_000,
  });

  let viteServer: ViteDevServer | null = null;

  try {
    const registration = await daemon.start();

    viteServer = await createServer({
      root: tempDir,
      cacheDir: viteCacheDir,
      configFile: false,
      logLevel: "silent",
      optimizeDeps: {
        noDiscovery: true,
      },
      plugins: [
        pevVitePlugin({
          daemonPort: registration.port,
          proxySecret: daemon.proxySecret,
        }),
        react(),
        tailwindcss(),
      ],
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: false,
      },
    });

    await viteServer.listen();
    const vitePort = getViteListeningPort(viteServer);
    daemon.setVitePort(vitePort);
    const viteOrigin = `http://127.0.0.1:${vitePort}`;

    const close = async (): Promise<void> => {
      if (viteServer) {
        await viteServer.close().catch(() => {});
        viteServer = null;
      }
      await daemon.stop().catch(() => {});
      await rm(tempDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
      await rm(viteCacheDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    };

    return {
      tempProjectDir: tempDir,
      daemon,
      registration,
      viteServer,
      vitePort,
      viteOrigin,
      close,
    };
  } catch (error) {
    if (viteServer) {
      await viteServer.close().catch(() => {});
    }
    await daemon.stop().catch(() => {});
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    await rm(viteCacheDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function bootstrapBrowserSession(
  vitePort: number,
  viteOrigin: string
): Promise<AuthenticatedBrowserSession> {
  const res = await loopbackRequest({
    port: vitePort,
    method: "POST",
    path: "/__pev/api/session/bootstrap",
    headers: {
      Origin: viteOrigin,
      "Content-Type": "application/json",
    },
    body: "{}",
  });

  expect(res.statusCode).toBe(200);
  const rawSetCookie = res.headers["set-cookie"];
  const setCookieHeaders = Array.isArray(rawSetCookie)
    ? rawSetCookie
    : rawSetCookie
      ? [rawSetCookie]
      : [];

  expect(setCookieHeaders.length).toBeGreaterThanOrEqual(1);
  const sessionCookie = setCookieHeaders.find((c) =>
    c.startsWith("pev_session=")
  );
  expect(sessionCookie).toBeDefined();
  expect(sessionCookie).toContain("HttpOnly");
  expect(sessionCookie).toContain("SameSite=Strict");
  expect(sessionCookie).toContain("Path=/__pev");

  const bootstrap = JSON.parse(res.body) as SessionBootstrapResponse;
  expect(bootstrap.ok).toBe(true);
  expect(bootstrap.csrfToken.length).toBeGreaterThan(20);

  const cookiePair = extractSetCookiePair(setCookieHeaders);
  return {
    cookiePair,
    setCookieHeaders,
    csrfToken: bootstrap.csrfToken,
    bootstrap,
    headers: {
      "Content-Type": "application/json",
      Origin: viteOrigin,
      Cookie: cookiePair,
      [PEV_CSRF_HEADER]: bootstrap.csrfToken,
    },
  };
}

class StdioMcpTestClient {
  private readonly input = new PassThrough();
  private readonly output = new PassThrough();
  private readonly rl: readline.Interface;
  private readonly bridge: ReturnType<typeof createStdioMcpBridge>;
  private readonly pending = new Map<
    number,
    (response: JsonRpcResponse) => void
  >();
  private nextId = 1;

  constructor(cwd: string) {
    this.bridge = createStdioMcpBridge({
      cwd,
      input: this.input,
      output: this.output,
    });
    this.rl = readline.createInterface({
      input: this.output,
      crlfDelay: Infinity,
      terminal: false,
    });
    this.rl.on("line", (line) => {
      if (line.trim().length === 0) {
        return;
      }
      const parsed = JSON.parse(line) as JsonRpcResponse;
      if (typeof parsed.id === "number") {
        const resolver = this.pending.get(parsed.id);
        if (resolver) {
          this.pending.delete(parsed.id);
          resolver(parsed);
        }
      }
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const payload = {
      jsonrpc: "2.0" as const,
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for MCP stdio response to "${method}" (id=${id}).`));
      }, 10_000);

      this.pending.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });

      this.input.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async close(): Promise<void> {
    this.input.end();
    this.bridge.close();
    await this.bridge.closed;
    this.rl.close();
  }
}

describe("Point. Edit. Verify. Full-Stack E2E (Real Daemon + Real Vite 8 + Real Overlay + Real MCP)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it("executes the full closed loop: Boot -> Instrument -> Auth -> Selection -> Plan -> Apply -> Zero-Drift -> Verify -> L1 Undo (HeroCard + CRLF/CJK/Emoji)", async () => {
    const harness = await startRealFullStack("pev-e2e-loop-");
    cleanups.push(() => harness.close());

    // 1. GET / injects /__pev/boot.js & /__pev/hmr-bridge.js with ZERO URL tokens
    const indexRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/",
    });
    expect(indexRes.statusCode).toBe(200);
    expect(indexRes.body).toContain(
      `<script type="module" src="${BOOT_SCRIPT_PUBLIC_PATH}">`
    );
    expect(indexRes.body).toContain(
      `<script type="module" src="${HMR_BRIDGE_PUBLIC_PATH}">`
    );
    expect(indexRes.body).not.toMatch(
      /\/__pev\/(?:boot|hmr-bridge)\.js\?[^"']*(?:token|secret|csrf|auth|session)=/i
    );

    // 2. GET /__pev/boot.js serves REAL bundled @pev/overlay dist/boot.js (>100KB IIFE)
    const bootRes = await loopbackRequest({
      port: harness.vitePort,
      path: BOOT_SCRIPT_PUBLIC_PATH,
    });
    expect(bootRes.statusCode, `boot.js error body: ${bootRes.body}`).toBe(200);
    expect(bootRes.headers["content-type"]).toBe(
      "application/javascript; charset=utf-8"
    );
    expect(bootRes.headers["x-pev-daemon-status"]).toBe("available");
    expect(bootRes.body.length).toBeGreaterThan(100_000);

    // 3. GET /src/components/HeroCard.tsx and PortalAndFragment.tsx return native-only instrumented JS
    const heroModuleRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/src/components/HeroCard.tsx",
    });
    expect(heroModuleRes.statusCode).toBe(200);
    expect(heroModuleRes.body).toContain('"data-pev-loc"');

    const heroFilePath = path.join(
      harness.tempProjectDir,
      "src/components/HeroCard.tsx"
    );
    const heroOriginalContent = await readFile(heroFilePath, "utf8");
    const heroOriginalHash = sha256(heroOriginalContent);

    const heroAnchors = extractAnchorsFromServedJs(heroModuleRes.body);
    expect(heroAnchors.length).toBeGreaterThanOrEqual(5);
    const ctaButtonAnchor = findAnchorMatchingSnippet(
      heroAnchors,
      heroOriginalContent,
      (slice) =>
        slice.startsWith("<button") && slice.includes("Launch Workspace"),
      "HeroCard CTA button"
    );
    expect(ctaButtonAnchor.file).toBe("src/components/HeroCard.tsx");
    expect(ctaButtonAnchor.fileHash).toBe(heroOriginalHash);
    expect(ctaButtonAnchor.confidence).toBe("exact_ast");

    // Verify native-only instrumentation on PortalAndFragment.tsx (custom <SectionFrame> & <> untouched)
    const portalModuleRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/src/components/PortalAndFragment.tsx",
    });
    expect(portalModuleRes.statusCode).toBe(200);
    const portalSource = await readFile(
      path.join(
        harness.tempProjectDir,
        "src/components/PortalAndFragment.tsx"
      ),
      "utf8"
    );
    const portalAnchors = extractAnchorsFromServedJs(portalModuleRes.body);
    expect(portalAnchors.length).toBeGreaterThanOrEqual(5);
    for (const anchor of portalAnchors) {
      const snippet = portalSource.slice(anchor.range[0], anchor.range[1]);
      expect(snippet).toMatch(/^<[a-z]/);
      expect(snippet.startsWith("<SectionFrame")).toBe(false);
    }

    // 4. Authenticate via same-origin Vite proxy POST /__pev/api/session/bootstrap
    const session = await bootstrapBrowserSession(
      harness.vitePort,
      harness.viteOrigin
    );
    expect(session.bootstrap.projectId).toBe(harness.registration.projectId);

    // 5. Register tab heartbeat
    const hbRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/tabs/heartbeat",
      headers: session.headers,
      body: JSON.stringify({
        tabId: "tab-e2e-1",
        documentId: "doc-e2e-1",
        pageGeneration: 1,
        url: `${harness.viteOrigin}/`,
      }),
    });
    expect(hbRes.statusCode).toBe(200);
    expect(JSON.parse(hbRes.body)).toEqual({
      ok: true,
      connectedTabIds: ["tab-e2e-1"],
    });

    // 6. POST /__pev/api/selection verifies observedInstances: 1 AND staticReferrers >= 1 (App.tsx -> HeroCard.tsx)
    const selectionRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/selection",
      headers: session.headers,
      body: JSON.stringify({
        anchor: ctaButtonAnchor,
        instance: makeRuntimeInstance(
          ctaButtonAnchor.sourceId,
          "HeroCard",
          "src/components/HeroCard.tsx"
        ),
        observedInstances: 1,
      }),
    });
    expect(selectionRes.statusCode).toBe(200);
    const selectionPayload = JSON.parse(selectionRes.body) as {
      ok: true;
      selection: SelectionSnapshot;
      impact: StaticImpactReport;
    };
    expect(selectionPayload.selection.capability.canPlan).toBe(true);
    expect(selectionPayload.selection.capability.scope).toBe("instance");
    expect(selectionPayload.selection.capability.observedInstances).toBe(1);
    expect(
      selectionPayload.selection.capability.staticReferrers
    ).toBeGreaterThanOrEqual(1);
    expect(selectionPayload.impact.referrers).toContain("src/App.tsx");

    // 7. replace_class_token on HeroCard.tsx -> Plan -> Apply -> Assert ZERO bytes changed outside targetRange
    const heroChangeId = "chg_e2e_hero_cta";
    const heroPlanRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: session.headers,
      body: JSON.stringify({
        changeId: heroChangeId,
        anchor: ctaButtonAnchor,
        observedInstances: 1,
        payload: {
          operation: "replace_class_token",
          previousToken: "bg-indigo-600",
          nextToken: "bg-emerald-600",
        },
      }),
    });
    expect(heroPlanRes.statusCode).toBe(200);
    const heroPlanResult = JSON.parse(heroPlanRes.body) as PlanResult;
    expect(heroPlanResult.ok).toBe(true);
    if (!heroPlanResult.ok) {
      throw new Error(`Expected HeroCard plan to succeed: ${heroPlanResult.message}`);
    }

    const heroBaseline: RuntimeBaseline = {
      changeId: heroChangeId,
      tabId: "tab-e2e-1",
      documentId: "doc-e2e-1",
      pageGeneration: 1,
      capturedAt: new Date().toISOString(),
      expectedFiles: ["src/components/HeroCard.tsx"],
      viewport: { width: 1440, height: 900 },
      existingFingerprints: ["preexisting-console-warning-fp"],
    };

    const heroApplyRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/apply",
      headers: session.headers,
      body: JSON.stringify({
        plan: heroPlanResult.plan,
        baseline: heroBaseline,
      }),
    });
    expect(heroApplyRes.statusCode).toBe(200);
    const heroApplyPayload = JSON.parse(heroApplyRes.body) as {
      apply: ApplyPlanResult;
      verification: VerificationEvidence | null;
    };
    expect(heroApplyPayload.apply.ok).toBe(true);
    expect(heroApplyPayload.verification?.status).toBe("waiting_for_runtime");

    const heroAfterContent = await readFile(heroFilePath, "utf8");
    const [heroStart, heroEnd] = heroPlanResult.plan.targetRange;
    const heroReplacement = heroPlanResult.plan.replacement;

    // Exact prefix & suffix byte equality outside targetRange
    expect(heroAfterContent.slice(0, heroStart)).toBe(
      heroOriginalContent.slice(0, heroStart)
    );
    expect(
      heroAfterContent.slice(heroStart, heroStart + heroReplacement.length)
    ).toBe(heroReplacement);
    expect(heroAfterContent.slice(heroStart + heroReplacement.length)).toBe(
      heroOriginalContent.slice(heroEnd)
    );
    expect(heroAfterContent).toContain("bg-emerald-600");
    expect(heroAfterContent).not.toContain("bg-indigo-600");

    // 8. Verify checks_passed (with honesty summary and pre-existing baseline noise ignored)
    const cleanObservation: RuntimeObservation = {
      tabId: "tab-e2e-1",
      documentId: "doc-e2e-1",
      pageGeneration: 1,
      observedAt: new Date().toISOString(),
      updateApplied: true,
      crossedFullReload: false,
      events: [
        {
          kind: "console_error",
          fingerprint: "preexisting-console-warning-fp",
          message: "Pre-existing baseline noise must not trigger regression",
          timestamp: new Date().toISOString(),
        },
      ],
    };
    const passVerifyRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/verify/observe",
      headers: session.headers,
      body: JSON.stringify({
        changeId: heroChangeId,
        observation: cleanObservation,
      }),
    });
    expect(passVerifyRes.statusCode).toBe(200);
    const passVerifyPayload = JSON.parse(passVerifyRes.body) as {
      ok: true;
      evidence: VerificationEvidence;
    };
    expect(passVerifyPayload.evidence.status).toBe("checks_passed");
    expect(passVerifyPayload.evidence.newErrors).toEqual([]);
    expect(passVerifyPayload.evidence.suspectedLayoutAnomalies).toEqual([]);
    expect(passVerifyPayload.evidence.summary.toLowerCase()).toContain(
      "manual visual review"
    );

    // 9. Verify regression_detected separates hard runtime error from suspected_layout_anomaly cleanly
    const regressionObservation: RuntimeObservation = {
      tabId: "tab-e2e-1",
      documentId: "doc-e2e-1",
      pageGeneration: 1,
      observedAt: new Date().toISOString(),
      updateApplied: true,
      crossedFullReload: false,
      events: [
        {
          kind: "uncaught_exception",
          fingerprint: "new-runtime-typeerror-fp",
          message: "TypeError: Cannot read properties of undefined",
          timestamp: new Date().toISOString(),
        },
        {
          kind: "suspected_layout_anomaly",
          fingerprint: "new-overflow-anomaly-fp",
          message: "Horizontal overflow detected on CTA container",
          elementSelector: "section > button",
          timestamp: new Date().toISOString(),
        },
      ],
    };
    const regressVerifyRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/verify/observe",
      headers: session.headers,
      body: JSON.stringify({
        changeId: heroChangeId,
        observation: regressionObservation,
      }),
    });
    expect(regressVerifyRes.statusCode).toBe(200);
    const regressVerifyPayload = JSON.parse(regressVerifyRes.body) as {
      ok: true;
      evidence: VerificationEvidence;
    };
    expect(regressVerifyPayload.evidence.status).toBe("regression_detected");
    expect(regressVerifyPayload.evidence.newErrors).toHaveLength(1);
    expect(regressVerifyPayload.evidence.newErrors[0]?.kind).toBe(
      "uncaught_exception"
    );
    expect(
      regressVerifyPayload.evidence.suspectedLayoutAnomalies
    ).toHaveLength(1);
    expect(
      regressVerifyPayload.evidence.suspectedLayoutAnomalies[0]?.kind
    ).toBe("suspected_layout_anomaly");

    // 10. L1 Undo restores HeroCard.tsx to exact original SHA-256 bytes
    const heroUndoRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/undo",
      headers: session.headers,
      body: JSON.stringify({ changeId: heroChangeId }),
    });
    expect(heroUndoRes.statusCode).toBe(200);
    const heroUndoResult = JSON.parse(heroUndoRes.body) as UndoResult;
    expect(heroUndoResult.ok).toBe(true);
    if (heroUndoResult.ok) {
      expect(heroUndoResult.restoredHash).toBe(heroOriginalHash);
    }
    const heroRestoredContent = await readFile(heroFilePath, "utf8");
    expect(sha256(heroRestoredContent)).toBe(heroOriginalHash);
    expect(heroRestoredContent).toBe(heroOriginalContent);

    // 11. replace_text on CRLF + CJK + Emoji + JSX comment UnicodeCrlfCard.tsx
    const unicodeFilePath = path.join(
      harness.tempProjectDir,
      "src/components/UnicodeCrlfCard.tsx"
    );
    const unicodeOriginalBytes = await readFile(unicodeFilePath);
    const unicodeOriginalContent = unicodeOriginalBytes.toString("utf8");
    const unicodeOriginalHash = sha256(unicodeOriginalContent);

    expect(unicodeOriginalContent).toContain("\r\n");
    expect(unicodeOriginalContent.replace(/\r\n/g, "")).not.toContain("\n");
    expect(unicodeOriginalContent).toContain("中文排版与锚点验证");
    expect(unicodeOriginalContent).toContain("🚀✨");
    expect(unicodeOriginalContent).toContain("{/* preserve outer bytes */}");

    const unicodeModuleRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/src/components/UnicodeCrlfCard.tsx",
    });
    expect(unicodeModuleRes.statusCode).toBe(200);
    const unicodeAnchors = extractAnchorsFromServedJs(unicodeModuleRes.body);
    const unicodeHeadingAnchor = findAnchorMatchingSnippet(
      unicodeAnchors,
      unicodeOriginalContent,
      (slice) =>
        slice.startsWith("<h3") && slice.includes("中文排版与锚点验证"),
      "UnicodeCrlfCard CJK/Emoji heading"
    );

    const unicodeChangeId = "chg_e2e_unicode_crlf";
    const unicodePlanRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: session.headers,
      body: JSON.stringify({
        changeId: unicodeChangeId,
        anchor: unicodeHeadingAnchor,
        observedInstances: 1,
        payload: {
          operation: "replace_text",
          nextText: "中文锚点局部写回通过 🎯✨",
        },
      }),
    });
    expect(unicodePlanRes.statusCode).toBe(200);
    const unicodePlanResult = JSON.parse(unicodePlanRes.body) as PlanResult;
    expect(unicodePlanResult.ok).toBe(true);
    if (!unicodePlanResult.ok) {
      throw new Error(
        `Expected UnicodeCrlfCard plan to succeed: ${unicodePlanResult.message}`
      );
    }

    const unicodeApplyRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/apply",
      headers: session.headers,
      body: JSON.stringify({
        plan: unicodePlanResult.plan,
      }),
    });
    expect(unicodeApplyRes.statusCode).toBe(200);
    const unicodeApplyPayload = JSON.parse(unicodeApplyRes.body) as {
      apply: ApplyPlanResult;
    };
    expect(unicodeApplyPayload.apply.ok).toBe(true);

    const unicodeAfterBytes = await readFile(unicodeFilePath);
    const unicodeAfterContent = unicodeAfterBytes.toString("utf8");
    const [uStart, uEnd] = unicodePlanResult.plan.targetRange;
    const uReplacement = unicodePlanResult.plan.replacement;

    // Exact prefix & suffix preservation + CRLF preservation + JSX comments untouched
    expect(
      Buffer.from(unicodeAfterContent.slice(0, uStart), "utf8").equals(
        Buffer.from(unicodeOriginalContent.slice(0, uStart), "utf8")
      )
    ).toBe(true);
    expect(
      Buffer.from(
        unicodeAfterContent.slice(uStart + uReplacement.length),
        "utf8"
      ).equals(Buffer.from(unicodeOriginalContent.slice(uEnd), "utf8"))
    ).toBe(true);
    expect(unicodeAfterContent).toContain("中文锚点局部写回通过 🎯✨");
    expect(unicodeAfterContent).toContain("{/* preserve outer bytes */}");
    expect(unicodeAfterContent).toContain("\r\n");
    expect(unicodeAfterContent.replace(/\r\n/g, "")).not.toContain("\n");

    // Undo UnicodeCrlfCard back to exact original CRLF bytes
    const unicodeUndoRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/undo",
      headers: session.headers,
      body: JSON.stringify({ changeId: unicodeChangeId }),
    });
    expect(unicodeUndoRes.statusCode).toBe(200);
    const unicodeUndoResult = JSON.parse(unicodeUndoRes.body) as UndoResult;
    expect(unicodeUndoResult.ok).toBe(true);

    const unicodeRestoredBytes = await readFile(unicodeFilePath);
    expect(unicodeRestoredBytes.equals(unicodeOriginalBytes)).toBe(true);
    expect(sha256(unicodeRestoredBytes.toString("utf8"))).toBe(
      unicodeOriginalHash
    );
  });

  it("Probe 1 (Compile-Error Survival & Crash Rescue Undo): serves /__pev/boot.js (200 OK) and executes L1 undo even when host TSX fails to compile", async () => {
    const harness = await startRealFullStack("pev-probe1-crash-");
    cleanups.push(() => harness.close());

    const session = await bootstrapBrowserSession(
      harness.vitePort,
      harness.viteOrigin
    );

    const heroFilePath = path.join(
      harness.tempProjectDir,
      "src/components/HeroCard.tsx"
    );
    const heroOriginal = await readFile(heroFilePath, "utf8");
    const heroOriginalHash = sha256(heroOriginal);

    const heroModuleRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/src/components/HeroCard.tsx",
    });
    expect(heroModuleRes.statusCode).toBe(200);
    const heroAnchors = extractAnchorsFromServedJs(heroModuleRes.body);
    const ctaButtonAnchor = findAnchorMatchingSnippet(
      heroAnchors,
      heroOriginal,
      (slice) =>
        slice.startsWith("<button") && slice.includes("Launch Workspace"),
      "HeroCard CTA button for Probe 1"
    );

    // 1. Apply an edit to HeroCard.tsx so there is a live committed L1 transaction to rescue-undo
    const rescueChangeId = "chg_probe1_rescue";
    const planRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: session.headers,
      body: JSON.stringify({
        changeId: rescueChangeId,
        anchor: ctaButtonAnchor,
        observedInstances: 1,
        payload: {
          operation: "replace_class_token",
          previousToken: "bg-indigo-600",
          nextToken: "bg-rose-600",
        },
      }),
    });
    const planJson = JSON.parse(planRes.body) as PlanResult;
    expect(planJson.ok).toBe(true);
    if (!planJson.ok) {
      throw new Error(planJson.message);
    }

    const applyRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/apply",
      headers: session.headers,
      body: JSON.stringify({ plan: planJson.plan }),
    });
    expect(applyRes.statusCode).toBe(200);
    const applyJson = JSON.parse(applyRes.body) as { apply: ApplyPlanResult };
    expect(applyJson.apply.ok).toBe(true);
    expect(await readFile(heroFilePath, "utf8")).toContain("bg-rose-600");

    // 2. Break another host TSX file with a severe syntax error
    const brokenFilePath = path.join(
      harness.tempProjectDir,
      "src/components/SharedList.tsx"
    );
    await writeFile(
      brokenFilePath,
      "export function SharedList() { return <ul><li><span>; }\n",
      "utf8"
    );

    // 3. Verify Vite fails to compile the broken TSX file (status >= 400)
    const brokenCompileRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/src/components/SharedList.tsx",
    });
    expect(brokenCompileRes.statusCode).toBeGreaterThanOrEqual(400);

    // 4. YET /__pev/boot.js STILL returns 200 OK outside the broken module graph!
    const bootRes = await loopbackRequest({
      port: harness.vitePort,
      path: BOOT_SCRIPT_PUBLIC_PATH,
    });
    expect(bootRes.statusCode, `boot.js error body: ${bootRes.body}`).toBe(200);
    expect(bootRes.headers["content-type"]).toBe(
      "application/javascript; charset=utf-8"
    );
    expect(bootRes.body.length).toBeGreaterThan(100_000);

    // 5. AND authenticated POST /__pev/api/undo STILL rescues HeroCard.tsx cleanly!
    const undoRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/undo",
      headers: session.headers,
      body: JSON.stringify({ changeId: rescueChangeId }),
    });
    expect(undoRes.statusCode).toBe(200);
    const undoJson = JSON.parse(undoRes.body) as UndoResult;
    expect(undoJson.ok).toBe(true);
    if (undoJson.ok) {
      expect(undoJson.restoredHash).toBe(heroOriginalHash);
    }
    expect(sha256(await readFile(heroFilePath, "utf8"))).toBe(heroOriginalHash);
  });

  it("Probe 2 (Shared-Source, Responsive Intent & Dynamic Degradation): enforces shared confirmation, explicit breakpoint intent, and honest dynamic handoff", async () => {
    const harness = await startRealFullStack("pev-probe2-boundaries-");
    cleanups.push(() => harness.close());

    const session = await bootstrapBrowserSession(
      harness.vitePort,
      harness.viteOrigin
    );

    // A. Shared-Source (.map() <li> in SharedList.tsx with observedInstances: 3)
    const sharedSource = await readFile(
      path.join(harness.tempProjectDir, "src/components/SharedList.tsx"),
      "utf8"
    );
    const sharedModuleRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/src/components/SharedList.tsx",
    });
    expect(sharedModuleRes.statusCode).toBe(200);
    const sharedAnchors = extractAnchorsFromServedJs(sharedModuleRes.body);
    const listItemAnchor = findAnchorMatchingSnippet(
      sharedAnchors,
      sharedSource,
      (slice) => slice.startsWith("<li"),
      "SharedList .map() <li> element"
    );

    // Selection reports scope: "shared_source" and observedInstances: 3
    const sharedSelectionRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/selection",
      headers: session.headers,
      body: JSON.stringify({
        anchor: listItemAnchor,
        instance: makeRuntimeInstance(
          listItemAnchor.sourceId,
          "SharedList",
          "src/components/SharedList.tsx"
        ),
        observedInstances: 3,
      }),
    });
    expect(sharedSelectionRes.statusCode).toBe(200);
    const sharedSelection = JSON.parse(sharedSelectionRes.body) as {
      ok: true;
      selection: SelectionSnapshot;
    };
    expect(sharedSelection.selection.capability.scope).toBe("shared_source");
    expect(sharedSelection.selection.capability.observedInstances).toBe(3);

    // Unconfirmed plan -> SHARED_SOURCE_CONFIRMATION_REQUIRED
    const unconfirmedPlanRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: session.headers,
      body: JSON.stringify({
        changeId: "chg_shared_unconfirmed",
        anchor: listItemAnchor,
        observedInstances: 3,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        },
      }),
    });
    expect(unconfirmedPlanRes.statusCode).toBe(200);
    const unconfirmedPlan = JSON.parse(unconfirmedPlanRes.body) as PlanResult;
    expect(unconfirmedPlan.ok).toBe(false);
    if (!unconfirmedPlan.ok) {
      expect(unconfirmedPlan.code).toBe("SHARED_SOURCE_CONFIRMATION_REQUIRED");
    }

    // Confirmed plan -> succeeds with scope: "shared_source"
    const confirmedPlanRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: session.headers,
      body: JSON.stringify({
        changeId: "chg_shared_confirmed",
        anchor: listItemAnchor,
        observedInstances: 3,
        confirmSharedSource: true,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        },
      }),
    });
    expect(confirmedPlanRes.statusCode).toBe(200);
    const confirmedPlan = JSON.parse(confirmedPlanRes.body) as PlanResult;
    expect(confirmedPlan.ok).toBe(true);
    if (confirmedPlan.ok) {
      expect(confirmedPlan.plan.scope).toBe("shared_source");
      expect(confirmedPlan.plan.observedInstances).toBe(3);
      expect(confirmedPlan.plan.replacement).toContain("px-6");
    }

    // B. Responsive Intent on HeroCard.tsx heading (`text-xl md:text-2xl font-bold tracking-tight`)
    const heroSource = await readFile(
      path.join(harness.tempProjectDir, "src/components/HeroCard.tsx"),
      "utf8"
    );
    const heroModuleRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/src/components/HeroCard.tsx",
    });
    expect(heroModuleRes.statusCode).toBe(200);
    const heroAnchors = extractAnchorsFromServedJs(heroModuleRes.body);
    const responsiveHeadingAnchor = findAnchorMatchingSnippet(
      heroAnchors,
      heroSource,
      (slice) =>
        slice.startsWith("<h2") && slice.includes("text-xl md:text-2xl"),
      "HeroCard responsive <h2> heading"
    );

    const missingIntentRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: session.headers,
      body: JSON.stringify({
        changeId: "chg_resp_missing_intent",
        anchor: responsiveHeadingAnchor,
        observedInstances: 1,
        payload: {
          operation: "replace_class_token",
          previousToken: "text-xl",
          nextToken: "text-3xl",
        },
      }),
    });
    expect(missingIntentRes.statusCode).toBe(200);
    const missingIntent = JSON.parse(missingIntentRes.body) as PlanResult;
    expect(missingIntent.ok).toBe(false);
    if (!missingIntent.ok) {
      expect(missingIntent.code).toBe("RESPONSIVE_INTENT_REQUIRED");
      expect(missingIntent.handoffToAgentRecommended).toBe(false);
    }

    const withOverrideIntentRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: session.headers,
      body: JSON.stringify({
        changeId: "chg_resp_lg_override",
        anchor: responsiveHeadingAnchor,
        observedInstances: 1,
        payload: {
          operation: "replace_class_token",
          nextToken: "text-3xl",
          responsiveIntent: "add_breakpoint_override",
          breakpointPrefix: "lg",
        },
      }),
    });
    expect(withOverrideIntentRes.statusCode).toBe(200);
    const withOverrideIntent = JSON.parse(
      withOverrideIntentRes.body
    ) as PlanResult;
    expect(withOverrideIntent.ok).toBe(true);
    if (withOverrideIntent.ok) {
      expect(withOverrideIntent.plan.replacement).toContain("text-xl");
      expect(withOverrideIntent.plan.replacement).toContain("md:text-2xl");
      expect(withOverrideIntent.plan.replacement).toContain("lg:text-3xl");
    }

    // C. Dynamic Degradation on DynamicBoundaryCard.tsx (ternary, cn(...), {...props}, {count} items)
    const dynamicSource = await readFile(
      path.join(
        harness.tempProjectDir,
        "src/components/DynamicBoundaryCard.tsx"
      ),
      "utf8"
    );
    const dynamicModuleRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/src/components/DynamicBoundaryCard.tsx",
    });
    expect(dynamicModuleRes.statusCode).toBe(200);
    const dynamicAnchors = extractAnchorsFromServedJs(dynamicModuleRes.body);

    const ternaryAnchor = findAnchorMatchingSnippet(
      dynamicAnchors,
      dynamicSource,
      (slice) =>
        slice.startsWith("<div") &&
        !slice.slice(1).includes("<div") &&
        /active\s*\?/.test(slice) &&
        slice.includes("Ternary className target"),
      "DynamicBoundaryCard ternary className <div>"
    );
    const cnHelperAnchor = findAnchorMatchingSnippet(
      dynamicAnchors,
      dynamicSource,
      (slice) =>
        slice.startsWith("<span") &&
        slice.includes("Custom cn() helper target"),
      "DynamicBoundaryCard cn() helper <span>"
    );
    const spreadButtonAnchor = findAnchorMatchingSnippet(
      dynamicAnchors,
      dynamicSource,
      (slice) =>
        slice.startsWith("<button") && slice.includes("{...props}"),
      "DynamicBoundaryCard spread props <button>"
    );
    const dynamicTextAnchor = findAnchorMatchingSnippet(
      dynamicAnchors,
      dynamicSource,
      (slice) => slice.startsWith("<span") && slice.includes("{count} items"),
      "DynamicBoundaryCard {count} items <span>"
    );

    const dynamicCases = [
      {
        name: "ternary className",
        anchor: ternaryAnchor,
        payload: {
          operation: "replace_class_token" as const,
          nextToken: "bg-indigo-600",
        },
      },
      {
        name: "custom cn() helper",
        anchor: cnHelperAnchor,
        payload: {
          operation: "replace_class_token" as const,
          nextToken: "px-6",
        },
      },
      {
        name: "spread props wrapper",
        anchor: spreadButtonAnchor,
        payload: {
          operation: "replace_class_token" as const,
          nextToken: "bg-indigo-600",
        },
      },
      {
        name: "dynamic text interpolation",
        anchor: dynamicTextAnchor,
        payload: {
          operation: "replace_text" as const,
          nextText: "static items",
        },
      },
    ];

    for (const testCase of dynamicCases) {
      const res = await loopbackRequest({
        port: harness.vitePort,
        method: "POST",
        path: "/__pev/api/plan",
        headers: session.headers,
        body: JSON.stringify({
          changeId: `chg_dyn_${testCase.name.replace(/[^a-z0-9]/gi, "_")}`,
          anchor: testCase.anchor,
          observedInstances: 1,
          payload: testCase.payload,
        }),
      });
      expect(res.statusCode).toBe(200);
      const result = JSON.parse(res.body) as PlanResult;
      expect(result.ok, `Expected ${testCase.name} to be rejected`).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("DYNAMIC_EXPRESSION");
        expect(result.handoffToAgentRecommended).toBe(true);
      }
    }
  });

  it("connects real @pev/mcp stdio bridge to the live Daemon via .pev/daemon.json and serves all 5 MCP tools", async () => {
    const harness = await startRealFullStack("pev-e2e-mcp-stdio-");
    cleanups.push(() => harness.close());

    const session = await bootstrapBrowserSession(
      harness.vitePort,
      harness.viteOrigin
    );

    // Populate real state in Daemon: tab heartbeat, selection, committed edit, and verification observation
    await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/tabs/heartbeat",
      headers: session.headers,
      body: JSON.stringify({
        tabId: "tab-mcp-1",
        documentId: "doc-mcp-1",
        pageGeneration: 1,
        url: `${harness.viteOrigin}/`,
      }),
    });

    const heroSource = await readFile(
      path.join(harness.tempProjectDir, "src/components/HeroCard.tsx"),
      "utf8"
    );
    const heroModuleRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/src/components/HeroCard.tsx",
    });
    const heroAnchors = extractAnchorsFromServedJs(heroModuleRes.body);
    const ctaButtonAnchor = findAnchorMatchingSnippet(
      heroAnchors,
      heroSource,
      (slice) =>
        slice.startsWith("<button") && slice.includes("Launch Workspace"),
      "HeroCard CTA button for MCP test"
    );

    await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/selection",
      headers: session.headers,
      body: JSON.stringify({
        anchor: ctaButtonAnchor,
        instance: makeRuntimeInstance(
          ctaButtonAnchor.sourceId,
          "HeroCard",
          "src/components/HeroCard.tsx",
          "tab-mcp-1",
          "doc-mcp-1"
        ),
        observedInstances: 1,
      }),
    });

    const mcpChangeId = "chg_mcp_verified_1";
    const planRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: session.headers,
      body: JSON.stringify({
        changeId: mcpChangeId,
        anchor: ctaButtonAnchor,
        observedInstances: 1,
        payload: {
          operation: "replace_class_token",
          previousToken: "bg-indigo-600",
          nextToken: "bg-sky-600",
        },
      }),
    });
    const planJson = JSON.parse(planRes.body) as PlanResult;
    expect(planJson.ok).toBe(true);
    if (!planJson.ok) {
      throw new Error(planJson.message);
    }

    await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/apply",
      headers: session.headers,
      body: JSON.stringify({
        plan: planJson.plan,
        baseline: {
          changeId: mcpChangeId,
          tabId: "tab-mcp-1",
          documentId: "doc-mcp-1",
          pageGeneration: 1,
          capturedAt: new Date().toISOString(),
          expectedFiles: ["src/components/HeroCard.tsx"],
          viewport: { width: 1280, height: 800 },
          existingFingerprints: [],
        } satisfies RuntimeBaseline,
      }),
    });

    await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/verify/observe",
      headers: session.headers,
      body: JSON.stringify({
        changeId: mcpChangeId,
        observation: {
          tabId: "tab-mcp-1",
          documentId: "doc-mcp-1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          crossedFullReload: false,
          events: [],
        } satisfies RuntimeObservation,
      }),
    });

    // Connect real @pev/mcp stdio bridge using tempProjectDir (.pev/daemon.json discovery!)
    const mcp = new StdioMcpTestClient(harness.tempProjectDir);
    cleanups.push(() => mcp.close());

    // 1. initialize
    const initResp = await mcp.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "pev-e2e-test", version: "0.1.0" },
    });
    expect(initResp.error).toBeUndefined();
    const initResult = initResp.result as {
      protocolVersion: string;
      capabilities: { tools: Record<string, unknown> };
      serverInfo: { name: string; version: string };
    };
    expect(initResult.protocolVersion).toBe("2025-03-26");
    expect(initResult.serverInfo.name).toBe("pev-mcp");

    // 2. tools/list
    const listResp = await mcp.request("tools/list");
    expect(listResp.error).toBeUndefined();
    const listResult = listResp.result as {
      tools: Array<{ name: string }>;
    };
    const toolNames = listResult.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      "pev_audit_changes",
      "pev_begin_external_verify",
      "pev_get_feature_context",
      "pev_get_impact",
      "pev_get_journal",
      "pev_get_selection",
      "pev_get_verification",
      "pev_ingest_check_report",
    ]);

    // 3. pev_get_selection
    const selResp = await mcp.request("tools/call", {
      name: "pev_get_selection",
      arguments: {},
    });
    expect(selResp.error).toBeUndefined();
    const selResult = selResp.result as {
      structuredContent: { selection: SelectionSnapshot };
    };
    expect(selResult.structuredContent.selection.anchor.file).toBe(
      "src/components/HeroCard.tsx"
    );
    expect(selResult.structuredContent.selection.capability.observedInstances).toBe(1);

    // 4. pev_get_impact
    const impactResp = await mcp.request("tools/call", {
      name: "pev_get_impact",
      arguments: { file: "src/components/HeroCard.tsx" },
    });
    expect(impactResp.error).toBeUndefined();
    const impactResult = impactResp.result as {
      structuredContent: StaticImpactReport;
    };
    expect(impactResult.structuredContent.file).toBe(
      "src/components/HeroCard.tsx"
    );
    expect(impactResult.structuredContent.referrers).toContain("src/App.tsx");
    expect(impactResult.structuredContent.count).toBeGreaterThanOrEqual(1);

    // 5. pev_get_verification
    const verifyResp = await mcp.request("tools/call", {
      name: "pev_get_verification",
      arguments: { changeId: mcpChangeId },
    });
    expect(verifyResp.error).toBeUndefined();
    const verifyResult = verifyResp.result as {
      structuredContent: VerificationEvidence;
    };
    expect(verifyResult.structuredContent.changeId).toBe(mcpChangeId);
    expect(verifyResult.structuredContent.status).toBe("checks_passed");

    // 6. pev_get_journal
    const journalResp = await mcp.request("tools/call", {
      name: "pev_get_journal",
      arguments: { limit: 10 },
    });
    expect(journalResp.error).toBeUndefined();
    const journalResult = journalResp.result as {
      structuredContent: { entries: TransactionJournalEntry[] };
    };
    expect(
      journalResult.structuredContent.entries.some(
        (entry) =>
          entry.changeId === mcpChangeId && entry.status === "committed"
      )
    ).toBe(true);

    // 7. pev_audit_changes
    const auditResp = await mcp.request("tools/call", {
      name: "pev_audit_changes",
      arguments: { allowedFiles: ["src/components/HeroCard.tsx"] },
    });
    expect(auditResp.error).toBeUndefined();
    const auditResult = auditResp.result as {
      structuredContent: WriteAuditReport;
    };
    expect(auditResult.structuredContent.permissionLayer).toBe("write_audit");
    expect(auditResult.structuredContent.passed).toBe(true);
    expect(auditResult.structuredContent.findings).toEqual([]);
  });

  it("enforces the full-stack Security Negative Matrix across Vite middleware and Daemon", async () => {
    const harness = await startRealFullStack("pev-e2e-security-");
    cleanups.push(() => harness.close());

    const session = await bootstrapBrowserSession(
      harness.vitePort,
      harness.viteOrigin
    );

    const heroSource = await readFile(
      path.join(harness.tempProjectDir, "src/components/HeroCard.tsx"),
      "utf8"
    );
    const heroModuleRes = await loopbackRequest({
      port: harness.vitePort,
      path: "/src/components/HeroCard.tsx",
    });
    const heroAnchor = extractAnchorsFromServedJs(heroModuleRes.body)[0]!;
    expect(heroAnchor).toBeDefined();
    expect(heroSource.length).toBeGreaterThan(0);

    const planBody = JSON.stringify({
      changeId: "chg_sec_negative",
      anchor: heroAnchor,
      observedInstances: 1,
      payload: {
        operation: "replace_class_token",
        previousToken: "bg-slate-900",
        nextToken: "bg-zinc-900",
      },
    });

    // 1. Evil Origin on /__pev/api/session/bootstrap -> 403
    const evilBootstrapRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/session/bootstrap",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(evilBootstrapRes.statusCode).toBe(403);

    // 2. Evil Origin on /__pev/api/plan (even with valid cookie + CSRF!) -> 403
    const evilPlanRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: {
        ...session.headers,
        Origin: "https://evil.example",
      },
      body: planBody,
    });
    expect(evilPlanRes.statusCode).toBe(403);

    // 3. Missing X-PEV-CSRF -> 403
    const missingCsrfRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: {
        "Content-Type": "application/json",
        Origin: harness.viteOrigin,
        Cookie: session.cookiePair,
      },
      body: planBody,
    });
    expect(missingCsrfRes.statusCode).toBe(403);

    // 4. Wrong X-PEV-CSRF -> 403
    const wrongCsrfRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: {
        ...session.headers,
        [PEV_CSRF_HEADER]: "forged-csrf-token-invalid",
      },
      body: planBody,
    });
    expect(wrongCsrfRes.statusCode).toBe(403);

    // 5. Authorization: Bearer <mcpToken> rejected (403) on /__pev/api/* (and directly on Daemon /api/*)
    const bearerViaViteRes = await loopbackRequest({
      port: harness.vitePort,
      method: "GET",
      path: "/__pev/api/selection",
      headers: {
        Origin: harness.viteOrigin,
        Authorization: `Bearer ${harness.registration.mcpToken}`,
      },
    });
    expect(bearerViaViteRes.statusCode).toBe(403);

    const bearerDirectDaemonRes = await loopbackRequest({
      port: harness.registration.port,
      method: "GET",
      path: "/api/selection",
      headers: {
        ...session.headers,
        [PEV_PROXY_SECRET_HEADER]: harness.daemon.proxySecret,
        Authorization: `Bearer ${harness.registration.mcpToken}`,
      },
    });
    expect(bearerDirectDaemonRes.statusCode).toBe(403);
    expect(bearerDirectDaemonRes.body).toContain("Bearer");

    // 6. /__pev/mcp blocked (404) on Vite middleware
    const mcpViaViteRes = await loopbackRequest({
      port: harness.vitePort,
      method: "POST",
      path: "/__pev/mcp",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${harness.registration.mcpToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
    });
    expect(mcpViaViteRes.statusCode).toBe(404);

    // 7. Path traversal /__pev/api/impact?file=../../etc/passwd rejected (403)
    const traversalRes = await loopbackRequest({
      port: harness.vitePort,
      method: "GET",
      path: "/__pev/api/impact?file=../../etc/passwd",
      headers: session.headers,
    });
    expect(traversalRes.statusCode).toBe(403);
    expect(JSON.parse(traversalRes.body)).toMatchObject({
      ok: false,
      code: "PATH_OUT_OF_ROOT",
    });

    // 8. URL query token on /__pev/boot.js rejected (400)
    const urlTokenRes = await loopbackRequest({
      port: harness.vitePort,
      method: "GET",
      path: `${BOOT_SCRIPT_PUBLIC_PATH}?token=never-in-url`,
    });
    expect(urlTokenRes.statusCode).toBe(400);
  });
});
