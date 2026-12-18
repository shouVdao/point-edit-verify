import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { decodePevLoc, pevLocToAnchor, sha256 } from "@pev/core";
import {
  PEV_CSRF_HEADER,
  PevDaemon,
  packEvidenceBundleFromDisk,
  type McpIngestCheckReportResult,
} from "@pev/daemon";
import { DaemonMcpHttpClient } from "@pev/mcp";
import type {
  ApplyPlanResult,
  ExternalVerificationSession,
  PlanResult,
  RuntimeInstance,
  SelectionSnapshot,
  SessionBootstrapResponse,
  UndoResult,
  VerificationEvidence,
} from "@pev/protocol";
import {
  BOOT_SCRIPT_PUBLIC_PATH,
  HMR_BRIDGE_PUBLIC_PATH,
  pevVitePlugin,
} from "@pev/vite";

const EXAMPLE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

const tempDirs: string[] = [];
const daemons: PevDaemon[] = [];
const viteServers: ViteDevServer[] = [];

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

async function cloneFullstackWithVite(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pev-fullstack-vite-"));
  tempDirs.push(dir);
  for (const sub of [".agent", "contracts", "server", "src", "test"]) {
    await cp(path.join(EXAMPLE_ROOT, sub), path.join(dir, sub), {
      recursive: true,
    });
  }
  for (const file of ["index.html", "package.json", "tsconfig.json"]) {
    await cp(path.join(EXAMPLE_ROOT, file), path.join(dir, file));
  }
  await linkExampleNodeModules(
    path.join(EXAMPLE_ROOT, "node_modules"),
    path.join(dir, "node_modules")
  );
  return dir;
}

function loopbackRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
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

async function collectFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectFilesRecursive(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

afterEach(async () => {
  while (viteServers.length > 0) {
    await viteServers.pop()!.close();
  }
  while (daemons.length > 0) {
    await daemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 80,
    });
  }
});

describe("examples/fullstack-checkout-probe: Real Vite T1 Browser Point-Edit-Verify + Zero-Leak Build + M1 Bundle Slice", () => {
  it("runs T1 (PayButton px-4 -> px-8 -> L1 undo) through real Vite + PevDaemon proxy with data-pev-loc instrumentation and zero production leakage", async () => {
    const root = await cloneFullstackWithVite();

    const daemon = new PevDaemon({
      projectRoot: root,
      modes: {
        headlessContext: true,
        contractAndTestEvidence: true,
      },
    });
    daemons.push(daemon);
    const reg = await daemon.start();

    const viteServer = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [
        pevVitePlugin({
          daemonPort: reg.port,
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
    viteServers.push(viteServer);
    await viteServer.listen();
    const vitePort = (viteServer.httpServer!.address() as AddressInfo).port;
    const viteOrigin = `http://127.0.0.1:${vitePort}`;
    daemon.setVitePort(vitePort);

    // 1. HTML entry injects /__pev/boot.js & /__pev/hmr-bridge.js, and /__pev/boot.js serves self-contained overlay script
    const htmlRes = await loopbackRequest({ port: vitePort, path: "/" });
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.body).toContain(BOOT_SCRIPT_PUBLIC_PATH);
    expect(htmlRes.body).toContain(HMR_BRIDGE_PUBLIC_PATH);

    const bootRes = await loopbackRequest({
      port: vitePort,
      path: BOOT_SCRIPT_PUBLIC_PATH,
    });
    expect(bootRes.statusCode).toBe(200);
    expect(bootRes.body.length).toBeGreaterThan(1000);
    expect(bootRes.body).not.toMatch(/["']node:[a-z0-9/_-]+["']/i);

    // 2. Real Vite transform instruments <button id="checkout-pay-btn"> in PayButton.tsx with data-pev-loc
    const transformed = await viteServer.transformRequest(
      "/src/features/checkout/PayButton.tsx"
    );
    expect(transformed?.code).toBeDefined();
    const locMatch = /"data-pev-loc"\s*:\s*"([^"]+)"/.exec(transformed!.code);
    expect(locMatch?.[1]).toBeTruthy();

    const decoded = decodePevLoc(locMatch![1]!);
    expect(decoded).not.toBeNull();
    const payBtnRel = "src/features/checkout/PayButton.tsx";
    const originalPayBtn = await readFile(path.join(root, payBtnRel), "utf8");
    const anchor = pevLocToAnchor(decoded!);

    // 3. Bootstrap browser session through Vite same-origin /__pev proxy
    const bsRes = await loopbackRequest({
      port: vitePort,
      method: "POST",
      path: "/__pev/api/session/bootstrap",
      headers: { Origin: viteOrigin },
    });
    expect(bsRes.statusCode).toBe(200);
    const cookiePair = (bsRes.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    const bs = JSON.parse(bsRes.body) as SessionBootstrapResponse;
    const browserHeaders = {
      "Content-Type": "application/json",
      Origin: viteOrigin,
      Cookie: cookiePair,
      [PEV_CSRF_HEADER]: bs.csrfToken,
    };

    await loopbackRequest({
      port: vitePort,
      method: "POST",
      path: "/__pev/api/tabs/heartbeat",
      headers: browserHeaders,
      body: JSON.stringify({
        tabId: "tab-t1",
        documentId: "doc-t1",
        pageGeneration: 1,
        url: `${viteOrigin}/checkout`,
      }),
    });

    // 4. Select PayButton -> verifies metadata-only featureContext (no raw Skill content exposed to browser!)
    const instance: RuntimeInstance = {
      instanceId: "inst-pay-btn",
      sourceId: anchor.sourceId,
      tabId: "tab-t1",
      documentId: "doc-t1",
      ownerChain: [{ component: "PayButton", file: payBtnRel }],
      propsShape: { orderId: "string", amount: "number" },
      rect: {
        x: 20,
        y: 20,
        width: 120,
        height: 40,
        top: 20,
        right: 140,
        bottom: 60,
        left: 20,
      },
    };
    const selRes = await loopbackRequest({
      port: vitePort,
      method: "POST",
      path: "/__pev/api/selection",
      headers: browserHeaders,
      body: JSON.stringify({ anchor, instance, observedInstances: 1 }),
    });
    expect(selRes.statusCode).toBe(200);
    const selJson = JSON.parse(selRes.body) as { selection: SelectionSnapshot };
    expect(selJson.selection.capability.canPlan).toBe(true);
    expect(selJson.selection.capability.operations).toContain("replace_class_token");
    expect(selJson.selection.featureContext?.invariants.map((i) => i.id)).toContain(
      "inventory-deduct-once"
    );
    expect(selRes.body).not.toContain("## Why & Invariants");

    // 5. T1 Fast-Path Plan & Apply: px-4 -> px-8 (0 LLM tokens!)
    const planRes = await loopbackRequest({
      port: vitePort,
      method: "POST",
      path: "/__pev/api/plan",
      headers: browserHeaders,
      body: JSON.stringify({
        anchor: selJson.selection.anchor,
        observedInstances: 1,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-8",
        },
      }),
    });
    expect(planRes.statusCode).toBe(200);
    const planJson = JSON.parse(planRes.body) as PlanResult;
    expect(planJson.ok).toBe(true);
    if (!planJson.ok) return;

    const applyRes = await loopbackRequest({
      port: vitePort,
      method: "POST",
      path: "/__pev/api/apply",
      headers: browserHeaders,
      body: JSON.stringify({
        plan: planJson.plan,
        baseline: {
          changeId: planJson.plan.changeId,
          tabId: "tab-t1",
          documentId: "doc-t1",
          pageGeneration: 1,
          capturedAt: new Date().toISOString(),
          expectedFiles: [payBtnRel],
          viewport: { width: 1280, height: 800 },
          existingFingerprints: [],
        },
      }),
    });
    expect(applyRes.statusCode).toBe(200);
    const applyJson = JSON.parse(applyRes.body) as {
      ok: true;
      apply: ApplyPlanResult;
    };
    expect(applyJson.apply.ok).toBe(true);

    const updatedPayBtn = await readFile(path.join(root, payBtnRel), "utf8");
    expect(updatedPayBtn).toContain('className="px-8 py-2 bg-indigo-600 text-white rounded"');

    // 6. Browser HMR observation confirms checks_passed
    const obsRes = await loopbackRequest({
      port: vitePort,
      method: "POST",
      path: "/__pev/api/verify/observe",
      headers: browserHeaders,
      body: JSON.stringify({
        changeId: planJson.plan.changeId,
        observation: {
          tabId: "tab-t1",
          documentId: "doc-t1",
          pageGeneration: 1,
          observedAt: new Date().toISOString(),
          updateApplied: true,
          appliedFiles: [`/${payBtnRel}?t=1`],
          crossedFullReload: false,
          events: [],
        },
      }),
    });
    expect(obsRes.statusCode).toBe(200);
    const verJson = JSON.parse(obsRes.body) as {
      ok: true;
      evidence: VerificationEvidence;
    };
    expect(verJson.evidence.status).toBe("checks_passed");
    expect(verJson.evidence.fileAttribution).toBe("matched");

    // 7. L1 Undo restores exact original PayButton.tsx
    const undoRes = await loopbackRequest({
      port: vitePort,
      method: "POST",
      path: "/__pev/api/undo",
      headers: browserHeaders,
      body: JSON.stringify({ changeId: planJson.plan.changeId }),
    });
    expect(undoRes.statusCode).toBe(200);
    const undoJson = JSON.parse(undoRes.body) as UndoResult;
    expect(undoJson.ok).toBe(true);
    expect(await readFile(path.join(root, payBtnRel), "utf8")).toBe(originalPayBtn);

    // 8. Production build zero-leak scan (apply: "serve")
    const outDir = path.join(root, "dist-prod-check");
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [pevVitePlugin(), react(), tailwindcss()],
      build: { outDir, emptyOutDir: true },
    });
    const prodFiles = await collectFilesRecursive(outDir);
    expect(prodFiles.length).toBeGreaterThanOrEqual(2);
    for (const file of prodFiles) {
      const content = await readFile(file, "utf8");
      expect(content).not.toContain("data-pev-loc");
      expect(content).not.toContain("/__pev/boot.js");
      expect(content).not.toContain("/__pev/hmr-bridge.js");
    }

    // 9. M1 atomic evidence bundle + 2-arg MCP ingestion + post-edit hash splice interception
    const mcp = new DaemonMcpHttpClient({
      port: reg.port,
      mcpToken: daemon.mcpToken,
    });
    const extSession = JSON.parse(
      (
        (
          await mcp.callTool(
            "pev_begin_external_verify",
            {
              watchedFiles: [
                "server/checkout-service.ts",
                "contracts/checkout.openapi.json",
              ],
            },
            1
          )
        ).result as { content: Array<{ text: string }> }
      ).content[0]!.text
    ) as ExternalVerificationSession;

    const svcStat = await stat(path.join(root, "server", "checkout-service.ts"));
    const cStat = await stat(path.join(root, "contracts", "checkout.openapi.json"));
    const startMs = Math.ceil(Math.max(svcStat.mtimeMs, cStat.mtimeMs)) + 500;
    const vitestJson = {
      success: true,
      startTime: startMs,
      testResults: [
        {
          name: path.join(root, "test", "payment-idempotency.test.ts"),
          startTime: startMs + 10,
          endTime: startMs + 90,
          assertionResults: [
            {
              fullName:
                "Checkout HTTP API & Inventory Idempotency payment.idempotency.deduct-once: deducts inventory exactly once",
              title: "payment.idempotency.deduct-once",
              status: "passed",
              failureMessages: [],
            },
          ],
        },
      ],
    };
    await mkdir(path.join(root, ".pev", "reports"), { recursive: true });
    await writeFile(
      path.join(root, ".pev", "reports", "vitest.json"),
      JSON.stringify(vitestJson),
      "utf8"
    );
    const packed = await packEvidenceBundleFromDisk({
      projectRoot: root,
      reportFile: ".pev/reports/vitest.json",
      files: ["server/checkout-service.ts", "contracts/checkout.openapi.json"],
      contractFile: "contracts/checkout.openapi.json",
      outFile: ".pev/reports/bundle.json",
      reportedAt: new Date(startMs + 150).toISOString(),
    });
    expect(packed.ok).toBe(true);

    const ingested = JSON.parse(
      (
        (
          await mcp.callTool(
            "pev_ingest_check_report",
            {
              changeId: extSession.verificationId,
              evidenceBundleFile: ".pev/reports/bundle.json",
            },
            2
          )
        ).result as { content: Array<{ text: string }> }
      ).content[0]!.text
    ) as McpIngestCheckReportResult;
    expect(ingested.ingested.attributionStatus).toBe("verified_match");
    expect(
      ingested.verification.summaryDimensions?.dimensions.find(
        (d) => d.dimension === "invariants"
      )?.state
    ).toBe("passed");

    // Mutate service after test start -> recompute hash + splice old vitestJson -> MUST be stale_report_timestamp!
    const svcPath = path.join(root, "server", "checkout-service.ts");
    await writeFile(
      svcPath,
      `${await readFile(svcPath, "utf8")}\n// edited after tests\n`,
      "utf8"
    );
    const afterEditSec = (startMs + 2_000) / 1000;
    await utimes(svcPath, afterEditSec, afterEditSec);

    const spliced = JSON.parse(
      (
        (
          await mcp.callTool(
            "pev_ingest_check_report",
            {
              changeId: extSession.verificationId,
              source: "vitest_json",
              worktreeRoot: root,
              fileHashes: {
                "server/checkout-service.ts": sha256(await readFile(svcPath, "utf8")),
                "contracts/checkout.openapi.json": sha256(
                  await readFile(
                    path.join(root, "contracts", "checkout.openapi.json"),
                    "utf8"
                  )
                ),
              },
              reportedAt: new Date(startMs + 2_500).toISOString(),
              vitestJson,
            },
            3
          )
        ).result as { content: Array<{ text: string }> }
      ).content[0]!.text
    ) as McpIngestCheckReportResult;
    expect(spliced.ingested.attributionStatus).toBe("stale_report_timestamp");
    expect(spliced.verification.summaryDimensions?.overallVerdict).toBe("inconclusive");
  }, 30_000);
});
