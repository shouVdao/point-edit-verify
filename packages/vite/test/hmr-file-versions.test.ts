import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type HmrContext, type ViteDevServer } from "vite";
import type { HmrBridgeEvent } from "@pev/protocol";
import { PEV_LOC_ATTR } from "@pev/core";
import {
  HMR_BRIDGE_EVENT_NAME,
  HMR_FILE_VERSIONS_EVENT,
  generateHmrBridgeCode,
  pevVitePlugin,
} from "../src/index.js";

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function createBridgeHarness() {
  const code = generateHmrBridgeCode();
  const runnable = code
    .replace(/import\.meta\.hot/g, "__hot")
    .replace(/export\s*\{\s*\};?/g, "");

  const listeners = new Map<string, Array<(payload?: unknown) => void>>();
  const disposeCallbacks: Array<() => void> = [];

  const mockHot = {
    on(event: string, cb: (payload?: unknown) => void) {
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
      disposeCallbacks.push(cb);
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

  const emitHot = (event: string, payload?: unknown) => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      fn(payload);
    }
  };

  const getHmrEvents = (): HmrBridgeEvent[] =>
    dispatched
      .filter((e) => e.type === HMR_BRIDGE_EVENT_NAME)
      .map((e) => e.detail as HmrBridgeEvent);

  return {
    code,
    listeners,
    disposeCallbacks,
    emitHot,
    getHmrEvents,
  };
}

function getHookFn<T extends (...args: never[]) => unknown>(
  hook: T | { handler: T } | undefined
): T {
  const fn = typeof hook === "function" ? hook : hook?.handler;
  if (!fn) {
    throw new Error("Expected Vite plugin hook to be defined.");
  }
  return fn;
}

function rawLoopbackGet(port: number, urlPath: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: urlPath,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

describe("hmr-bridge file-version binding (S2)", () => {
  it("contains zero node: references and zero secrets", () => {
    const code = generateHmrBridgeCode();
    expect(code).toContain(HMR_FILE_VERSIONS_EVENT);
    expect(code).not.toContain("node:");
    expect(code).not.toContain("proxySecret");
    expect(code).not.toContain("localStorage");
    expect(code).not.toContain("sessionStorage");
  });

  it("matches exact (file, timestamp) hash over newer latestVersionByFile when versions arrive rapidly or out-of-order", () => {
    const { emitHot, getHmrEvents, listeners, disposeCallbacks } =
      createBridgeHarness();

    expect(listeners.get(HMR_FILE_VERSIONS_EVENT)?.length).toBe(1);

    const h1 = sha256Hex("export const v = 1;\n");
    const h2 = sha256Hex("export const v = 2;\n");
    const t1 = 1700000001000;
    const t2 = 1700000002000;

    // Both versions arrive before the delayed T1 afterUpdate fires
    emitHot(HMR_FILE_VERSIONS_EVENT, {
      files: { "src/App.tsx": h1 },
      timestamp: t1,
    });
    emitHot(HMR_FILE_VERSIONS_EVENT, {
      files: { "src/App.tsx": h2 },
      timestamp: t2,
    });

    // Delayed afterUpdate for T1 MUST receive H1, NOT H2!
    emitHot("vite:afterUpdate", {
      type: "update",
      updates: [
        {
          type: "js-update",
          path: "/src/App.tsx",
          acceptedPath: "/src/App.tsx",
          timestamp: t1,
        },
      ],
    });

    // Subsequent afterUpdate for T2 receives H2 (including query/hash normalization)
    emitHot("vite:afterUpdate", {
      type: "update",
      updates: [
        {
          type: "js-update",
          path: "/src/App.tsx?t=1700000002000#section",
          acceptedPath: "/src/App.tsx",
          timestamp: t2,
        },
      ],
    });

    // Out-of-order version delivery: T4 arrives before T3
    const h3 = sha256Hex("export const v = 3;\n");
    const h4 = sha256Hex("export const v = 4;\n");
    const t3 = 1700000003000;
    const t4 = 1700000004000;

    emitHot(HMR_FILE_VERSIONS_EVENT, {
      files: { "/src\\Other.tsx?t=999": h4.toUpperCase() },
      timestamp: t4,
    });
    emitHot(HMR_FILE_VERSIONS_EVENT, {
      files: { "src/Other.tsx": h3 },
      timestamp: t3,
    });

    emitHot("vite:afterUpdate", {
      type: "update",
      updates: [{ path: "/src/Other.tsx", timestamp: t3 }],
    });
    emitHot("vite:afterUpdate", {
      type: "update",
      updates: [{ path: "/src/Other.tsx", timestamp: t4 }],
    });

    const events = getHmrEvents();
    expect(events).toHaveLength(4);
    expect(events[0]?.fileHashes).toEqual({ "src/App.tsx": h1 });
    expect(events[1]?.fileHashes).toEqual({ "src/App.tsx": h2 });
    expect(events[2]?.fileHashes).toEqual({ "src/Other.tsx": h3 });
    expect(events[3]?.fileHashes).toEqual({ "src/Other.tsx": h4 });

    // Cleanly unregisters custom listener on dispose
    expect(disposeCallbacks).toHaveLength(1);
    disposeCallbacks[0]?.();
    expect(listeners.get(HMR_FILE_VERSIONS_EVENT)).toEqual([]);
  });

  it("NEVER falls back to latestVersionByFile when timestamp is missing or unmatched, while preserving exact (file, timestamp) hits and acceptedPath resolution", () => {
    const { emitHot, getHmrEvents } = createBridgeHarness();

    const hApp = sha256Hex("app-latest");
    const hUtil = sha256Hex("util-latest");
    const hExact = sha256Hex("app-exact-ts100");
    const hNewer = sha256Hex("app-newer-ts200");

    // Broadcast untimestamped hash for App.tsx and timestamped hash for utils.ts
    emitHot(HMR_FILE_VERSIONS_EVENT, {
      files: { "src/App.tsx": hApp },
    });
    emitHot(HMR_FILE_VERSIONS_EVENT, {
      files: { "src/utils.ts": hUtil },
      timestamp: 5555,
    });

    // No timestamp on update item + acceptedPath fallback: MUST NOT promote latestVersionByFile
    emitHot("vite:afterUpdate", {
      type: "update",
      updates: [
        { path: "/src/App.tsx" },
        { acceptedPath: "/src/utils.ts?t=9999" },
      ],
    });

    // Broadcast newer (App.tsx, timestamp=200, H2), then emit older timestamp=100 update:
    // MUST NOT attach H2 (no fallback to latestVersionByFile)!
    emitHot(HMR_FILE_VERSIONS_EVENT, {
      files: { "src/App.tsx": hNewer },
      timestamp: 200,
    });
    emitHot("vite:afterUpdate", {
      type: "update",
      updates: [{ path: "/src/App.tsx", timestamp: 100 }],
    });

    // Exact (App.tsx, timestamp=100, H1) hit STILL binds H1 strictly
    emitHot(HMR_FILE_VERSIONS_EVENT, {
      files: { "src/App.tsx": hExact },
      timestamp: 100,
    });
    emitHot("vite:afterUpdate", {
      type: "update",
      updates: [{ path: "/src/App.tsx", timestamp: 100 }],
    });

    // Wildcard update MUST NEVER attach any hash or pollute unverifiedFiles
    emitHot("vite:afterUpdate", {
      type: "update",
      updates: [{ path: "*", timestamp: 200 }],
    });

    const events = getHmrEvents();
    expect(events).toHaveLength(4);
    expect(events[0]?.fileHashes).toBeUndefined();
    expect((events[0] as HmrBridgeEvent & { unverifiedFiles?: string[] }).unverifiedFiles).toEqual([
      "src/App.tsx",
      "src/utils.ts",
    ]);
    expect(events[1]?.fileHashes).toBeUndefined();
    expect((events[1] as HmrBridgeEvent & { unverifiedFiles?: string[] }).unverifiedFiles).toEqual([
      "src/App.tsx",
    ]);
    expect(events[2]?.fileHashes).toEqual({
      "src/App.tsx": hExact,
    });
    expect((events[2] as HmrBridgeEvent & { unverifiedFiles?: string[] }).unverifiedFiles).toBeUndefined();
    expect(events[3]?.fileHashes).toBeUndefined();
  });

  it("clears version tables and disables stale emissions on dispose even without hot.off, and starts fresh on bridge rebuild", () => {
    const code = generateHmrBridgeCode();
    const runnable = code
      .replace(/import\.meta\.hot/g, "__hot")
      .replace(/export\s*\{\s*\};?/g, "");

    const listeners = new Map<string, Array<(payload?: unknown) => void>>();
    const disposeCallbacks: Array<() => void> = [];
    // Deliberately omit `off` to simulate a client where listeners linger after dispose
    const hotWithoutOff = {
      on(event: string, cb: (payload?: unknown) => void) {
        const arr = listeners.get(event) ?? [];
        arr.push(cb);
        listeners.set(event, arr);
      },
      dispose(cb: () => void) {
        disposeCallbacks.push(cb);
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
    const runner = new Function("__hot", "document", "CustomEvent", runnable) as (
      hot: typeof hotWithoutOff,
      doc: typeof mockDocument,
      ce: typeof MockCustomEvent
    ) => void;
    runner(hotWithoutOff, mockDocument, MockCustomEvent);

    const h1 = sha256Hex("before-dispose");
    for (const fn of listeners.get(HMR_FILE_VERSIONS_EVENT) ?? []) {
      fn({ files: { "src/App.tsx": h1 }, timestamp: 300 });
    }
    disposeCallbacks[0]?.();

    // Even if lingering listener is invoked after dispose, NO stale event or hash may be emitted
    for (const fn of listeners.get("vite:afterUpdate") ?? []) {
      fn({ updates: [{ path: "/src/App.tsx", timestamp: 300 }] });
    }
    for (const fn of listeners.get("vite:beforeFullReload") ?? []) {
      fn({ path: "/src/App.tsx" });
    }
    expect(dispatched.filter((e) => e.type === HMR_BRIDGE_EVENT_NAME)).toHaveLength(0);

    // Rebuilt bridge instance starts with an empty version table (no cross-instance leak)
    const rebuilt = createBridgeHarness();
    rebuilt.emitHot("vite:afterUpdate", {
      updates: [{ path: "/src/App.tsx", timestamp: 300 }],
    });
    const rebuiltEvent = rebuilt.getHmrEvents()[0];
    expect(rebuiltEvent?.fileHashes).toBeUndefined();
    expect(
      (rebuiltEvent as HmrBridgeEvent & { unverifiedFiles?: string[] }).unverifiedFiles
    ).toEqual(["src/App.tsx"]);
  });

  it("attaches fileHashes on before_full_reload for specific paths and omits fileHashes for wildcard '*'", () => {
    const { emitHot, getHmrEvents } = createBridgeHarness();

    const hIndex = sha256Hex("<!doctype html><html></html>");
    const hStar = sha256Hex("must-never-bind-wildcard");

    emitHot(HMR_FILE_VERSIONS_EVENT, {
      files: {
        "index.html": hIndex,
        "*": hStar,
      },
      timestamp: 1001,
    });

    emitHot("vite:beforeFullReload", {
      type: "full-reload",
      path: "/index.html",
    });
    emitHot("vite:beforeFullReload", {
      type: "full-reload",
      path: "*",
    });
    emitHot("vite:beforeFullReload", {
      type: "full-reload",
      path: "/*",
    });
    emitHot("vite:beforeFullReload", {
      type: "full-reload",
      path: "/src/unknown.tsx",
    });

    const events = getHmrEvents();
    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({
      kind: "before_full_reload",
      files: ["/index.html"],
      fileHashes: { "index.html": hIndex },
    });
    expect(events[1]).toMatchObject({
      kind: "before_full_reload",
      files: ["*"],
    });
    expect(events[1]?.fileHashes).toBeUndefined();
    expect(events[2]).toMatchObject({
      kind: "before_full_reload",
      files: ["/*"],
    });
    expect(events[2]?.fileHashes).toBeUndefined();
    expect(events[3]).toMatchObject({
      kind: "before_full_reload",
      files: ["/src/unknown.tsx"],
    });
    expect(events[3]?.fileHashes).toBeUndefined();
  });

  it("ignores invalid hashes, unsafe keys, and bounds stored version entries to 256", () => {
    const { emitHot, getHmrEvents } = createBridgeHarness();

    // Invalid hash values and unsafe keys must be ignored cleanly
    emitHot(HMR_FILE_VERSIONS_EVENT, {
      files: {
        "src/bad-short.ts": "deadbeef",
        "src/bad-chars.ts": "z".repeat(64),
        __proto__: sha256Hex("proto"),
        constructor: sha256Hex("ctor"),
        prototype: sha256Hex("prototype"),
      },
      timestamp: 100,
    });

    emitHot("vite:afterUpdate", {
      type: "update",
      updates: [
        { path: "/src/bad-short.ts", timestamp: 100 },
        { path: "/src/bad-chars.ts", timestamp: 100 },
      ],
    });
    expect(getHmrEvents()[0]?.fileHashes).toBeUndefined();

    // Insert 260 distinct files/timestamps; oldest 4 should be evicted (> 256)
    const hashes: string[] = [];
    for (let i = 0; i < 260; i++) {
      const h = sha256Hex(`file-${i}`);
      hashes.push(h);
      emitHot(HMR_FILE_VERSIONS_EVENT, {
        files: { [`src/f${i}.ts`]: h },
        timestamp: 10_000 + i,
      });
    }

    emitHot("vite:afterUpdate", {
      type: "update",
      updates: [
        { path: "/src/f0.ts", timestamp: 10_000 },
        { path: "/src/f259.ts", timestamp: 10_259 },
      ],
    });

    const latestEvent = getHmrEvents().at(-1);
    expect(latestEvent?.fileHashes).toEqual({
      "src/f259.ts": hashes[259],
    });
    expect(latestEvent?.fileHashes?.["src/f0.ts"]).toBeUndefined();
  });
});

describe("pevVitePlugin file-version emission (S2)", () => {
  const cleanupTasks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      const task = cleanupTasks.pop();
      if (task) {
        await task();
      }
    }
  });

  it("emits exact raw pre-instrumentation SHA-256 in handleHotUpdate and transform while skipping node_modules, __pev, and out-of-root files", async () => {
    const projectRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "pev-vite-s2-unit-")
    );
    cleanupTasks.push(() =>
      fs.rm(projectRoot, { recursive: true, force: true })
    );

    const plugin = pevVitePlugin();
    expect(plugin.apply).toBe("serve");
    expect(plugin.enforce).toBe("pre");

    const wsSend = vi.fn();
    const httpServer = new EventEmitter();
    const mockServer = {
      ws: { send: wsSend },
      httpServer,
      middlewares: { use: vi.fn() },
    } as unknown as ViteDevServer;

    getHookFn(plugin.configResolved).call(
      {} as never,
      { root: projectRoot, command: "serve" } as never
    );
    getHookFn(plugin.configureServer).call({} as never, mockServer);

    const handleHotUpdate = getHookFn(plugin.handleHotUpdate);
    const transform = getHookFn(plugin.transform);

    // 1. handleHotUpdate on a contained project file (with CRLF + CJK + Emoji)
    const hotTsxContent =
      'export function Banner() {\r\n  return <p>你好 🚀</p>;\r\n}\r\n';
    const hotFile = path.join(projectRoot, "src", "Banner.tsx");
    const hotResult = await handleHotUpdate.call({} as never, {
      file: hotFile,
      timestamp: 1700000100000,
      modules: [],
      read: async () => hotTsxContent,
      server: mockServer,
    } as unknown as HmrContext);

    expect(hotResult).toBeUndefined();
    expect(wsSend).toHaveBeenCalledTimes(1);
    expect(wsSend).toHaveBeenLastCalledWith({
      type: "custom",
      event: HMR_FILE_VERSIONS_EVENT,
      data: {
        files: { "src/Banner.tsx": sha256Hex(hotTsxContent) },
        timestamp: 1700000100000,
      },
    });

    // 2. handleHotUpdate skips deleted/unreadable files without throwing or emitting fake hashes
    wsSend.mockClear();
    const unreadableResult = await handleHotUpdate.call({} as never, {
      file: path.join(projectRoot, "src", "Deleted.tsx"),
      timestamp: 1700000100001,
      modules: [],
      read: async () => {
        throw new Error("ENOENT: no such file");
      },
      server: mockServer,
    } as unknown as HmrContext);
    expect(unreadableResult).toBeUndefined();
    expect(wsSend).not.toHaveBeenCalled();

    // 3. handleHotUpdate skips node_modules, /__pev/, and outside projectRoot without calling read()
    const forbiddenRead = vi.fn(async () => "should-not-read");
    for (const skipFile of [
      path.join(projectRoot, "node_modules", "pkg", "index.js"),
      path.join(projectRoot, "__pev", "boot.js"),
      path.resolve(projectRoot, "..", "outside-s2.ts"),
    ]) {
      const res = await handleHotUpdate.call({} as never, {
        file: skipFile,
        timestamp: 1700000100002,
        modules: [],
        read: forbiddenRead,
        server: mockServer,
      } as unknown as HmrContext);
      expect(res).toBeUndefined();
    }
    expect(forbiddenRead).not.toHaveBeenCalled();
    expect(wsSend).not.toHaveBeenCalled();

    // 4. transform on .tsx emits exact PRE-instrumentation raw SHA-256 AND instruments code
    const rawAppTsx = `export function App() {\n  return <button type="button">Save</button>;\n}\n`;
    const appPath = path.join(projectRoot, "src", "App.tsx");
    const tsxTransformResult = await transform.call(
      {} as never,
      rawAppTsx,
      `${appPath}?t=1700000200000`
    );

    expect(tsxTransformResult).not.toBeNull();
    expect(
      tsxTransformResult &&
        typeof tsxTransformResult === "object" &&
        "code" in tsxTransformResult
    ).toBe(true);
    const instrumentedCode = (tsxTransformResult as { code: string }).code;
    expect(instrumentedCode).toContain(PEV_LOC_ATTR);
    expect(sha256Hex(instrumentedCode)).not.toBe(sha256Hex(rawAppTsx));

    expect(wsSend).toHaveBeenCalledTimes(1);
    expect(wsSend).toHaveBeenLastCalledWith({
      type: "custom",
      event: HMR_FILE_VERSIONS_EVENT,
      data: {
        files: { "src/App.tsx": sha256Hex(rawAppTsx) },
        timestamp: 1700000200000,
      },
    });

    // 5. transform on non-JSX .ts and .css emits raw SHA-256 while returning null (output untouched)
    wsSend.mockClear();
    const rawUtilTs = "export const add = (a: number, b: number) => a + b;\n";
    const utilPath = path.join(projectRoot, "src", "math.ts");
    expect(
      await transform.call(
        {} as never,
        rawUtilTs,
        `${utilPath}?t=1700000300000`
      )
    ).toBeNull();
    expect(wsSend).toHaveBeenLastCalledWith({
      type: "custom",
      event: HMR_FILE_VERSIONS_EVENT,
      data: {
        files: { "src/math.ts": sha256Hex(rawUtilTs) },
        timestamp: 1700000300000,
      },
    });

    const rawCss = ".btn { color: red; }\n";
    const cssPath = path.join(projectRoot, "src", "styles.css");
    expect(await transform.call({} as never, rawCss, cssPath)).toBeNull();
    expect(wsSend).toHaveBeenLastCalledWith({
      type: "custom",
      event: HMR_FILE_VERSIONS_EVENT,
      data: {
        files: { "src/styles.css": sha256Hex(rawCss) },
      },
    });

    // 6. transform skips virtual modules, disallowed queries, node_modules, /__pev/, and outside files
    wsSend.mockClear();
    expect(
      await transform.call({} as never, rawUtilTs, "\0virtual:mod.ts")
    ).toBeNull();
    expect(
      await transform.call({} as never, rawAppTsx, `${appPath}?raw`)
    ).toBeNull();
    expect(
      await transform.call(
        {} as never,
        rawUtilTs,
        path.join(projectRoot, "node_modules", "lib", "index.ts")
      )
    ).toBeNull();
    expect(
      await transform.call(
        {} as never,
        rawUtilTs,
        path.join(projectRoot, "__pev", "helper.ts")
      )
    ).toBeNull();
    expect(
      await transform.call(
        {} as never,
        rawUtilTs,
        path.resolve(projectRoot, "..", "outside-transform.ts")
      )
    ).toBeNull();
    expect(wsSend).not.toHaveBeenCalled();

    // 7. After httpServer close, devServer reference is detached cleanly
    httpServer.emit("close");
    await transform.call({} as never, rawUtilTs, utilPath);
    expect(wsSend).not.toHaveBeenCalled();
  });

  it("handles aliased/canonical projectRoot paths (e.g. Windows 8.3 RUNNER~1 or macOS /var->/private/var) in handleHotUpdate and transform while still rejecting out-of-root paths", async () => {
    const container = await fs.mkdtemp(
      path.join(os.tmpdir(), "pev-vite-alias-root-")
    );
    cleanupTasks.push(() =>
      fs.rm(container, { recursive: true, force: true })
    );

    const realRoot = path.join(container, "real-project");
    const aliasRoot = path.join(container, "alias-project");
    await fs.mkdir(path.join(realRoot, "src"), { recursive: true });
    await fs.writeFile(
      path.join(realRoot, "src", "Label.ts"),
      'export const label = "v2";\n',
      "utf8"
    );
    await fs.symlink(
      realRoot,
      aliasRoot,
      process.platform === "win32" ? "junction" : "dir"
    );

    const plugin = pevVitePlugin();
    const wsSend = vi.fn();
    const mockServer = {
      ws: { send: wsSend },
      httpServer: new EventEmitter(),
      middlewares: { use: vi.fn() },
    } as unknown as ViteDevServer;

    // Vite resolves config.root to canonical realRoot, while caller passes aliasRoot paths
    getHookFn(plugin.configResolved).call(
      {} as never,
      { root: realRoot, command: "serve" } as never
    );
    getHookFn(plugin.configureServer).call({} as never, mockServer);

    const handleHotUpdate = getHookFn(plugin.handleHotUpdate);
    const transform = getHookFn(plugin.transform);

    const hotContent = 'export const label = "v2";\n';
    await handleHotUpdate.call({} as never, {
      file: path.join(aliasRoot, "src", "Label.ts"),
      timestamp: 1700000900000,
      modules: [],
      read: async () => hotContent,
      server: mockServer,
    } as unknown as HmrContext);

    expect(wsSend).toHaveBeenCalledWith({
      type: "custom",
      event: HMR_FILE_VERSIONS_EVENT,
      data: {
        files: { "src/Label.ts": sha256Hex(hotContent) },
        timestamp: 1700000900000,
      },
    });

    // Transform an unsaved Vue SFC path under aliasRoot (parent `src/` exists, Card.vue does not)
    const vueSource = `<template><section><p>Aliased</p></section></template>`;
    const transformed = await transform.call(
      {} as never,
      vueSource,
      path.join(aliasRoot, "src", "Card.vue")
    );
    expect(transformed).not.toBeNull();
    expect((transformed as { code: string }).code).toContain(PEV_LOC_ATTR);

    // Out-of-root file via aliasRoot/.. MUST still be rejected
    wsSend.mockClear();
    expect(
      await transform.call(
        {} as never,
        vueSource,
        path.join(aliasRoot, "..", "outside.vue")
      )
    ).toBeNull();
    expect(wsSend).not.toHaveBeenCalled();
  });

  it("broadcasts exact raw-file SHA-256 through real Vite 8 dev server transform + handleHotUpdate", async () => {
    const appSource = `import { label } from "./label.ts";
export function App() {
  return <main><h1>{label}</h1></main>;
}
`;
    const labelSource = `export const label = "v1";\n`;
    const jsxRuntimeStub = `export function jsx(type, props) { return { type, props }; }
export const jsxs = jsx;
export const jsxDEV = jsx;
export const Fragment = Symbol("Fragment");
`;

    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "pev-vite-s2-real-")
    );
    cleanupTasks.push(() =>
      fs.rm(projectDir, { recursive: true, force: true })
    );

    const writeProjectFile = async (rel: string, content: string) => {
      const abs = path.join(projectDir, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, "utf8");
      return abs;
    };

    await writeProjectFile(
      "index.html",
      `<!doctype html><html><body><script type="module" src="/src/App.tsx"></script></body></html>`
    );
    const jsxStubPath = await writeProjectFile(
      "src/jsx-runtime.js",
      jsxRuntimeStub
    );
    await writeProjectFile("src/App.tsx", appSource);
    const labelAbsPath = await writeProjectFile("src/label.ts", labelSource);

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

    const sentPayloads: Array<unknown> = [];
    const origSend = server.ws.send.bind(server.ws);
    vi.spyOn(server.ws, "send").mockImplementation(((...args: unknown[]) => {
      sentPayloads.push(args[0]);
      return (origSend as (...a: unknown[]) => unknown)(...args);
    }) as typeof server.ws.send);

    const addr = server.httpServer?.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected Vite TCP port");
    }

    const appRes = await rawLoopbackGet(addr.port, "/src/App.tsx");
    expect(appRes.statusCode).toBe(200);
    expect(appRes.body).toContain(PEV_LOC_ATTR);

    const labelRes = await rawLoopbackGet(addr.port, "/src/label.ts");
    expect(labelRes.statusCode).toBe(200);
    expect(labelRes.body).toContain('"v1"');

    const getVersionBroadcasts = () =>
      sentPayloads.filter(
        (
          p
        ): p is {
          type: string;
          event: string;
          data: { files: Record<string, string>; timestamp?: number };
        } =>
          Boolean(
            p &&
              typeof p === "object" &&
              (p as { type?: unknown }).type === "custom" &&
              (p as { event?: unknown }).event === HMR_FILE_VERSIONS_EVENT
          )
      );

    // Initial load broadcasts exact pre-instrumentation raw SHA-256 for both .tsx and .ts
    expect(getVersionBroadcasts()).toContainEqual({
      type: "custom",
      event: HMR_FILE_VERSIONS_EVENT,
      data: {
        files: { "src/App.tsx": sha256Hex(appSource) },
      },
    });
    expect(getVersionBroadcasts()).toContainEqual({
      type: "custom",
      event: HMR_FILE_VERSIONS_EVENT,
      data: {
        files: { "src/label.ts": sha256Hex(labelSource) },
      },
    });

    // Simulate real HMR update: disk writes v2, handleHotUpdate emits (T1, H2),
    // Vite invalidates module with lastHMRTimestamp=T1, then disk changes to v3
    // BEFORE browser fetches `/src/label.ts?t=T1` — transform MUST emit (T1, H3)!
    const hmrTs = 1700000600000;
    const updatedLabelV2 = `export const label = "v2";\n`;
    await fs.writeFile(labelAbsPath, updatedLabelV2, "utf8");
    const handleHotUpdate = getHookFn(plugin.handleHotUpdate);
    await handleHotUpdate.call({} as never, {
      file: labelAbsPath,
      timestamp: hmrTs,
      modules: [],
      read: () => fs.readFile(labelAbsPath, "utf8"),
      server,
    } as unknown as HmrContext);

    expect(getVersionBroadcasts()).toContainEqual({
      type: "custom",
      event: HMR_FILE_VERSIONS_EVENT,
      data: {
        files: { "src/label.ts": sha256Hex(updatedLabelV2) },
        timestamp: hmrTs,
      },
    });

    const labelMod = await server.moduleGraph.getModuleByUrl("/src/label.ts");
    expect(labelMod).toBeDefined();
    server.moduleGraph.invalidateModule(labelMod!, undefined, hmrTs, true);

    const updatedLabelV3 = `export const label = "v3-served";\n`;
    await fs.writeFile(labelAbsPath, updatedLabelV3, "utf8");

    const refetchedLabelRes = await rawLoopbackGet(
      addr.port,
      `/src/label.ts?t=${hmrTs}`
    );
    expect(refetchedLabelRes.statusCode).toBe(200);
    expect(refetchedLabelRes.body).toContain('"v3-served"');

    expect(getVersionBroadcasts()).toContainEqual({
      type: "custom",
      event: HMR_FILE_VERSIONS_EVENT,
      data: {
        files: { "src/label.ts": sha256Hex(updatedLabelV3) },
        timestamp: hmrTs,
      },
    });
  });
});
