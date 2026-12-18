// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HmrBridgeEvent,
  SessionBootstrapResponse,
  UndoResult,
  VerificationEvidence,
} from "@pev/protocol";
import { PevApiClient, PEV_CSRF_HEADER } from "../src/api-client.js";
import { CrashRescueBar } from "../src/crash-rescue.js";
import { PevOverlayApp } from "../src/overlay-app.js";
import { PEV_HMR_EVENT_NAME } from "../src/runtime-observer.js";

const SECRET_CSRF = "csrf-secret-test-9f8e7d6c";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
  document.body.innerHTML = "";
  const leftovers = document.documentElement.querySelectorAll(
    "pev-crash-rescue, pev-overlay-root"
  );
  for (let i = 0; i < leftovers.length; i += 1) {
    leftovers[i]!.remove();
  }
  window.sessionStorage?.clear();
  window.localStorage?.clear();
});

describe("CrashRescueBar (Popover API Top-Layer Survival & L1 Undo)", () => {
  it("mounts as a direct sibling of <body> on <html> with popover='manual' and survives document.body.innerHTML = ''", () => {
    document.body.innerHTML = `<div id="root"><main>App Content</main></div>`;

    const rescue = new CrashRescueBar({ doc: document });
    cleanups.push(() => rescue.destroy());

    const host = rescue.mount();

    // Must be direct child of <html>, sibling of <body>, NEVER inside <body> or #root
    expect(host.tagName.toLowerCase()).toBe("pev-crash-rescue");
    expect(host.parentElement).toBe(document.documentElement);
    expect(document.body.contains(host)).toBe(false);
    expect(host.getAttribute("popover")).toBe("manual");
    expect(host.shadowRoot).not.toBeNull();

    // Simulate catastrophic app root crash wiping <body> completely
    document.body.innerHTML = "";

    // Crash Rescue bar MUST survive intact in document.documentElement
    expect(host.isConnected).toBe(true);
    expect(host.parentElement).toBe(document.documentElement);
    expect(document.documentElement.querySelector("pev-crash-rescue")).toBe(
      host
    );
  });

  it("invokes showPopover() when supported and falls back gracefully when absent or throwing", () => {
    const rescue = new CrashRescueBar({ doc: document });
    cleanups.push(() => rescue.destroy());
    const host = rescue.mount();

    const showSpy = vi.fn();
    const hideSpy = vi.fn();
    Object.defineProperty(host, "showPopover", {
      value: showSpy,
      configurable: true,
    });
    Object.defineProperty(host, "hidePopover", {
      value: hideSpy,
      configurable: true,
    });

    rescue.showCompileError({
      message: "Unexpected token",
      changeId: "chg_popover_1",
    });
    expect(showSpy).toHaveBeenCalledTimes(1);
    expect(rescue.isVisible()).toBe(true);

    rescue.hide();
    expect(hideSpy).toHaveBeenCalledTimes(1);
    expect(rescue.isVisible()).toBe(false);

    // Fallback when showPopover throws (e.g. unsupported top-layer state)
    Object.defineProperty(host, "showPopover", {
      value: () => {
        throw new Error("Popover unsupported");
      },
      configurable: true,
    });
    expect(() =>
      rescue.showCompileError({ message: "Syntax error fallback" })
    ).not.toThrow();
    expect(rescue.isVisible()).toBe(true);
    expect(host.hidden).toBe(false);
  });

  it("responds to 'pev:hmr-event' compile_error and triggers authenticated L1 Undo with CSRF header & same-origin credentials", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });

        if (url === "/__pev/api/session/bootstrap") {
          const res: SessionBootstrapResponse = {
            ok: true,
            csrfToken: SECRET_CSRF,
            projectId: "proj-test",
            viteOrigin: "http://localhost:5173",
          };
          return jsonResponse(res);
        }

        if (url === "/__pev/api/undo") {
          const body = JSON.parse(String(init?.body)) as { changeId: string };
          const res: UndoResult = {
            ok: true,
            changeId: body.changeId,
            file: "src/App.tsx",
            restoredHash: "sha256-restored",
          };
          return jsonResponse(res);
        }

        return jsonResponse({ ok: false }, 404);
      }
    );

    const apiClient = new PevApiClient({ fetchImpl: fetchMock });
    const rescue = new CrashRescueBar({
      doc: document,
      apiClient,
      getActiveChangeId: () => "chg_broken_01",
      autoAttachHmrListener: true,
    });
    cleanups.push(() => rescue.destroy());
    rescue.mount();

    // Wipe body to prove Crash Rescue works even when user's React/Vite app crashed
    document.body.innerHTML = "";

    const hmrEvent: HmrBridgeEvent = {
      kind: "compile_error",
      timestamp: new Date().toISOString(),
      errorMessage: "Expected corresponding JSX closing tag for <button>",
      errorStack: "SyntaxError at src/App.tsx:14:9",
      files: ["src/App.tsx"],
    };

    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, { detail: hmrEvent })
    );

    expect(rescue.isVisible()).toBe(true);
    const shadow = rescue.getShadowRoot()!;
    expect(
      shadow.querySelector('[data-pev-role="rescue-message"]')?.textContent
    ).toContain("Expected corresponding JSX closing tag");
    expect(
      shadow.querySelector('[data-pev-role="rescue-change-id"]')?.textContent
    ).toContain("chg_broken_01");

    const undoBtn = shadow.querySelector(
      'button[data-pev-action="l1-undo"]'
    ) as HTMLButtonElement;
    expect(undoBtn).not.toBeNull();
    expect(undoBtn.disabled).toBe(false);

    undoBtn.click();
    await flushMicrotasks();

    // Verify bootstrap + undo calls with strict credentials and CSRF header
    const undoCall = calls.find((c) => c.url === "/__pev/api/undo");
    expect(undoCall).toBeDefined();
    expect(undoCall!.init?.method).toBe("POST");
    expect(undoCall!.init?.credentials).toBe("same-origin");
    const headers = undoCall!.init?.headers as Record<string, string>;
    expect(headers[PEV_CSRF_HEADER]).toBe(SECRET_CSRF);
    expect(JSON.parse(String(undoCall!.init?.body))).toEqual({
      changeId: "chg_broken_01",
    });

    const feedback = shadow.querySelector(
      '[data-pev-role="rescue-feedback"]'
    );
    expect(feedback?.textContent).toContain("L1 Undo succeeded");
    expect(feedback?.textContent).toContain("src/App.tsx");
  });

  it("displays non-destructive conflict warning on CONCURRENT_MODIFICATION_CONFLICT and tracks ws_disconnect / ws_connect", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "/__pev/api/session/bootstrap") {
        return jsonResponse({
          ok: true,
          csrfToken: SECRET_CSRF,
          projectId: "proj-test",
          viteOrigin: "http://localhost:5173",
        });
      }
      if (url === "/__pev/api/undo") {
        const conflict: UndoResult = {
          ok: false,
          code: "CONCURRENT_MODIFICATION_CONFLICT",
          message: "File hash changed outside Point. Edit. Verify. after edit.",
          currentHash: "hash-user-ide",
          expectedAfterHash: "hash-pev",
        };
        return jsonResponse(conflict, 409);
      }
      return jsonResponse({ ok: false }, 404);
    });

    const apiClient = new PevApiClient({ fetchImpl: fetchMock });
    const rescue = new CrashRescueBar({
      doc: document,
      apiClient,
      getActiveChangeId: () => "chg_conflict_42",
      autoAttachHmrListener: true,
    });
    cleanups.push(() => rescue.destroy());
    rescue.mount();

    // WebSocket disconnect opens connection status bar
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "ws_disconnect",
          timestamp: new Date().toISOString(),
        } satisfies HmrBridgeEvent,
      })
    );
    expect(rescue.isVisible()).toBe(true);
    const shadow = rescue.getShadowRoot()!;
    expect(
      shadow
        .querySelector('[data-pev-role="rescue-connection"]')
        ?.getAttribute("data-connection")
    ).toBe("disconnected");

    // Reconnect clears connection-only bar
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "ws_connect",
          timestamp: new Date().toISOString(),
        } satisfies HmrBridgeEvent,
      })
    );
    expect(rescue.isVisible()).toBe(false);

    // Compile error + conflict undo preserves user edits
    rescue.showCompileError({
      message: "Broken syntax",
      changeId: "chg_conflict_42",
    });

    const result = await rescue.triggerUndo();
    expect(result?.ok).toBe(false);
    const feedback = shadow.querySelector(
      '[data-pev-role="rescue-feedback"]'
    );
    expect(feedback?.getAttribute("data-kind")).toBe("conflict");
    expect(feedback?.textContent).toContain("CONCURRENT_MODIFICATION_CONFLICT");
    expect(feedback?.textContent).toContain("preserved");
  });

  it("reports compile_error RuntimeEvent to /__pev/api/verify/observe when coordinated by PevOverlayApp", async () => {
    const observePayloads: Array<{ changeId: string; observation: unknown }> = [];

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "/__pev/api/session/bootstrap") {
          return jsonResponse({
            ok: true,
            csrfToken: SECRET_CSRF,
            projectId: "proj-test",
            viteOrigin: "http://localhost:5173",
          });
        }
        if (url === "/__pev/api/tabs/heartbeat") {
          return jsonResponse({ ok: true, connectedTabIds: ["tab_1"] });
        }
        if (url === "/__pev/api/journal") {
          return jsonResponse({ ok: true, entries: [] });
        }
        if (url === "/__pev/api/verify/observe") {
          const parsed = JSON.parse(String(init?.body)) as {
            changeId: string;
            observation: { events: Array<{ kind: string; message: string }> };
          };
          observePayloads.push(parsed);
          const evidence: VerificationEvidence = {
            changeId: parsed.changeId,
            status: "regression_detected",
            crossedFullReload: false,
            newErrors: [
              {
                kind: "compile_error",
                fingerprint: "compile_error:abc",
                message: "Unexpected JSX token",
                timestamp: new Date().toISOString(),
              },
            ],
            suspectedLayoutAnomalies: [],
            summary: "Observed 1 new compile error relative to baseline.",
            observedAt: new Date().toISOString(),
          };
          return jsonResponse({ ok: true, evidence });
        }
        return jsonResponse({ ok: true });
      }
    );

    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();

    // Bind an active changeId
    app.runtimeObserver.setActiveChange("chg_compile_fail", ["src/App.tsx"]);
    app.setVerificationEvidence({
      changeId: "chg_compile_fail",
      status: "waiting_for_runtime",
      crossedFullReload: false,
      newErrors: [],
      suspectedLayoutAnomalies: [],
      summary: "Waiting for runtime...",
      observedAt: new Date().toISOString(),
    });

    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "compile_error",
          timestamp: new Date().toISOString(),
          errorMessage: "Unexpected JSX token",
          files: ["src/App.tsx"],
        } satisfies HmrBridgeEvent,
      })
    );
    await flushMicrotasks();

    // Crash Rescue bar is immediately visible
    expect(app.crashRescue.isVisible()).toBe(true);
    // And compile_error RuntimeEvent was posted to daemon verifier
    expect(observePayloads.length).toBe(1);
    expect(observePayloads[0]!.changeId).toBe("chg_compile_fail");
    const obs = observePayloads[0]!.observation as {
      updateApplied: boolean;
      events: Array<{ kind: string; message: string }>;
    };
    expect(obs.updateApplied).toBe(true);
    expect(obs.events.some((e) => e.kind === "compile_error")).toBe(true);
  });
});
