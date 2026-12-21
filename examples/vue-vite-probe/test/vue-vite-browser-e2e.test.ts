import { existsSync } from "node:fs";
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
} from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";
import { build, createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { PevDaemon } from "@pev/daemon";
import { DaemonMcpHttpClient } from "@pev/mcp";
import type { SelectionSnapshot, VerificationEvidence } from "@pev/protocol";
import { pevVitePlugin } from "@pev/vite";

const EXAMPLE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const ACTION_CARD_REL = "src/components/ActionCard.vue";

const tempDirs: string[] = [];
const daemons: PevDaemon[] = [];
const viteServers: ViteDevServer[] = [];
const browsers: Browser[] = [];
const contexts: BrowserContext[] = [];

function resolveBrowserExecutable(): string {
  const configured = process.env.PEV_BROWSER_EXECUTABLE;
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    configured,
    localAppData
      ? path.join(localAppData, "Google/Chrome/Application/chrome.exe")
      : undefined,
    localAppData
      ? path.join(localAppData, "Microsoft/Edge/Application/msedge.exe")
      : undefined,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  try {
    const playwrightBundled = chromium.executablePath();
    if (playwrightBundled && existsSync(playwrightBundled)) {
      return playwrightBundled;
    }
  } catch {
    // Fall through to actionable error below.
  }

  throw new Error(
    "Vue 3 real-browser E2E requires Chrome, Chromium, or Edge. " +
      "Install one or set PEV_BROWSER_EXECUTABLE to its executable path."
  );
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

async function cloneVueWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pev-vue-real-browser-"));
  tempDirs.push(dir);
  await cp(path.join(EXAMPLE_ROOT, "src"), path.join(dir, "src"), {
    recursive: true,
  });
  for (const file of ["index.html", "package.json", "tsconfig.json"]) {
    await cp(path.join(EXAMPLE_ROOT, file), path.join(dir, file));
  }
  await linkExampleNodeModules(
    path.join(EXAMPLE_ROOT, "node_modules"),
    path.join(dir, "node_modules")
  );
  return dir;
}

async function collectFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectFilesRecursive(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function parseMcpPayload<T>(rpcResponse: { result?: unknown }): T {
  const result = rpcResponse.result as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0]!.text) as T;
}

afterEach(async () => {
  while (contexts.length > 0) {
    await contexts.pop()!.close().catch(() => undefined);
  }
  while (browsers.length > 0) {
    await browsers.pop()!.close().catch(() => undefined);
  }
  while (viteServers.length > 0) {
    await viteServers.pop()!.close().catch(() => undefined);
  }
  while (daemons.length > 0) {
    await daemons.pop()!.stop().catch(() => undefined);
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

describe("Vue 3 + Vite 8 real Chromium E2E (Point -> Plan -> Apply -> HMR Verify -> L1 Undo + Zero Leak)", () => {
  it(
    "completes real Chromium Overlay pick, Vue 3 static fast-path class edit, HMR verification, L1 undo, dynamic downgrade, and zero-warning multi-root rendering",
    async () => {
      const root = await cloneVueWorkspace();
      const actionCardPath = path.join(root, ACTION_CARD_REL);
      const originalSfc = await readFile(actionCardPath, "utf8");

      const daemon = new PevDaemon({ projectRoot: root });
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
          vue(),
        ],
        server: { host: "127.0.0.1", port: 0, strictPort: false },
      });
      viteServers.push(viteServer);
      await viteServer.listen();
      const vitePort = (viteServer.httpServer!.address() as AddressInfo).port;
      daemon.setVitePort(vitePort);
      const viteOrigin = `http://127.0.0.1:${vitePort}`;

      const mcpClient = new DaemonMcpHttpClient({
        port: reg.port,
        mcpToken: reg.mcpToken,
      });

      const browser = await chromium.launch({
        executablePath: resolveBrowserExecutable(),
        headless: true,
      });
      browsers.push(browser);
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      contexts.push(context);
      const page: Page = await context.newPage();

      const pageErrors: string[] = [];
      const consoleLogs: string[] = [];
      const failedResponses: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      page.on("console", (msg) => consoleLogs.push(`[${msg.type()}] ${msg.text()}`));
      page.on("response", (res) => {
        if (res.status() >= 400) {
          failedResponses.push(`${res.status()} ${res.url()}`);
        }
      });

      await page.goto(viteOrigin, { waitUntil: "load" });
      try {
        await expect
          .poll(
            () => page.evaluate(() => document.querySelector("pev-overlay-root") !== null),
            { timeout: 10_000 }
          )
          .toBe(true);
      } catch (err) {
        throw new Error(
          `pev-overlay-root did not mount. pageErrors=${JSON.stringify(pageErrors)} consoleLogs=${JSON.stringify(consoleLogs)} failedResponses=${JSON.stringify(failedResponses)} html=${await page.content()}`,
          { cause: err }
        );
      }
      await expect
        .poll(() => daemon.getConnectedTabIds().length, { timeout: 15_000 })
        .toBe(1);

      // 1. Verify ZERO Vue runtime warnings even with multi-root & inheritAttrs:false components
      const vueWarnings = await page.evaluate(
        () => window.__PEV_VUE_WARNINGS__ ?? []
      );
      expect(vueWarnings).toEqual([]);
      expect(pageErrors).toEqual([]);

      // Verify native button received data-pev-loc
      const btnLoc = await page.locator("#vue-primary-btn").getAttribute("data-pev-loc");
      expect(btnLoc).toBeTruthy();

      // 2. Activate PEV pick mode via real Overlay Shadow DOM button and click #vue-primary-btn
      await page.locator('button[data-pev-action="toggle-pick"]').click();
      await page.locator("#vue-primary-btn").click();

      // Wait for selection to reach Daemon and inspect via read-only MCP
      let selection: SelectionSnapshot | null = null;
      await expect
        .poll(
          async () => {
            const res = await mcpClient.callTool("pev_get_selection", {});
            selection = parseMcpPayload<SelectionSnapshot | null>(res);
            return selection?.anchor.file ?? null;
          },
          { timeout: 10_000 }
        )
        .toBe(ACTION_CARD_REL);

      expect(selection).not.toBeNull();
      expect(selection!.capability.canPlan).toBe(true);
      expect(selection!.capability.operations).toContain("replace_class_token");
      expect(selection!.capability.operations).toContain("replace_style_property");
      expect(selection!.capability.operations).toContain("replace_text");

      // Owner chain & sanitized propsShape (NEVER leaks raw secret value!)
      const ownerNames = selection!.instance.ownerChain.map((f) => f.component);
      expect(ownerNames.some((n) => n.includes("ActionCard"))).toBe(true);
      expect(selection!.instance.propsShape).toMatchObject({
        label: "string",
        apiSecret: "string",
      });
      const serializedSelection = JSON.stringify(selection);
      expect(serializedSelection).not.toContain("SUPER_SECRET_VUE_TOKEN_999");

      // 3. Execute Vue 3 static fast-path class edit (px-4 -> px-8) directly in the real Overlay Drawer!
      await page.locator('input[data-pev-input="class-prev"]').fill("px-4");
      await page.locator('input[data-pev-input="class-next"]').fill("px-8");
      await page.locator('button[data-pev-action="apply-class"]').click();

      // Wait for real Vite HMR to update the live button class in Chromium AND Overlay verification to reach checks_passed
      await expect
        .poll(
          () => page.locator("#vue-primary-btn").getAttribute("class"),
          { timeout: 15_000 }
        )
        .toContain("px-8");

      await expect
        .poll(
          () =>
            page
              .locator('[data-pev-verification-status="checks_passed"]')
              .count(),
          { timeout: 15_000 }
        )
        .toBe(1);

      // Verify minimal localized patch on disk (zero drift to <script setup> and <style scoped>)
      const patchedSfc = await readFile(actionCardPath, "utf8");
      expect(patchedSfc).toContain('class="px-8 py-2 rounded bg-blue-600 text-white"');
      expect(patchedSfc).toContain('const active = ref(true);');
      expect(patchedSfc).toContain("<style scoped>");

      // Confirm via MCP journal + verification (poll until post-write journal commit flushes under heavy parallel load)
      let journalData: {
        entries: Array<{ changeId: string; status: string; file: string }>;
      } = { entries: [] };
      await expect
        .poll(
          async () => {
            const journalRes = await mcpClient.callTool("pev_get_journal", {});
            journalData = parseMcpPayload<{
              entries: Array<{ changeId: string; status: string; file: string }>;
            }>(journalRes);
            return {
              count: journalData.entries.length,
              status: journalData.entries[0]?.status ?? null,
            };
          },
          { timeout: 10_000, interval: 50 }
        )
        .toEqual({ count: 1, status: "committed" });
      const changeId = journalData.entries[0]!.changeId;

      const verifyRes = await mcpClient.callTool("pev_get_verification", { changeId });
      const verifyEvidence = parseMcpPayload<VerificationEvidence>(verifyRes);
      expect(verifyEvidence.status).toBe("checks_passed");
      expect(verifyEvidence.summaryDimensions?.manualReviewRequired).toBe(true);

      // 4. Trigger L1 Undo from real Overlay Drawer and confirm exact byte restoration + HMR update
      await page.locator('button[data-pev-action="undo-last"]').click();
      await expect
        .poll(() => readFile(actionCardPath, "utf8"), { timeout: 10_000 })
        .toBe(originalSfc);
      await expect
        .poll(
          () => page.locator("#vue-primary-btn").getAttribute("class"),
          { timeout: 15_000 }
        )
        .toContain("px-4");

      // 5. Pick dynamic Vue element (:class + {{ statusText }}) -> MUST honestly downgrade (canPlan === false)
      await page.locator('button[data-pev-action="toggle-pick"]').click();
      await page.locator("#vue-dynamic-badge").click();

      let dynamicSelection: SelectionSnapshot | null = null;
      await expect
        .poll(
          async () => {
            const res = await mcpClient.callTool("pev_get_selection", {});
            dynamicSelection = parseMcpPayload<SelectionSnapshot | null>(res);
            return dynamicSelection?.anchor.fingerprint.includes("tag=span") ?? false;
          },
          { timeout: 10_000 }
        )
        .toBe(true);

      expect(dynamicSelection!.capability.canPlan).toBe(false);
      await expect
        .poll(() => page.locator('[data-pev-section="agent-handoff"]').count(), {
          timeout: 5_000,
        })
        .toBe(1);

      // Zero Vue warnings and zero page errors across the entire lifecycle
      expect(
        await page.evaluate(() => window.__PEV_VUE_WARNINGS__ ?? [])
      ).toEqual([]);
      expect(pageErrors).toEqual([]);
    },
    30_000
  );

  it("emits ZERO data-pev-* or /__pev traces in real Vue 3 production vite.build output", async () => {
    const root = await cloneVueWorkspace();
    const outDir = path.join(root, "dist");

    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [pevVitePlugin(), vue()],
      build: {
        outDir,
        emptyOutDir: true,
      },
    });

    const files = await collectFilesRecursive(outDir);
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = await readFile(file, "utf8");
      expect(content).not.toContain("data-pev-loc");
      expect(content).not.toContain("data-pev-");
      expect(content).not.toContain("/__pev/boot.js");
      expect(content).not.toContain("/__pev/hmr-bridge.js");
    }
  });
});
