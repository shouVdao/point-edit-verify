// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import type {
  ApplyPlanResult,
  EditCapability,
  EditPlan,
  HmrBridgeEvent,
  PlanResult,
  RuntimeObservation,
  SelectionSnapshot,
  SessionBootstrapResponse,
  StaticImpactReport,
  TransactionJournalEntry,
  UndoResult,
  VerificationEvidence,
  VerificationStatus,
} from "@pev/protocol";
import { PEV_LOC_ATTR, encodePevLoc } from "@pev/core/loc";
import {
  BOOT_SCRIPT_FILENAME,
  CHECKS_PASSED_HONESTY_NOTICE,
  HANDOFF_AGENT_MESSAGE,
  PEV_CSRF_HEADER,
  PEV_HMR_EVENT_NAME,
  PEV_PENDING_RELOAD_STORAGE_KEY,
  PevApiClient,
  PevOverlayApp,
  RuntimeObserver,
  APPROXIMATE_PREVIEW_LABEL,
  detectSuspectedLayoutAnomalies,
  findInspectableElement,
  getBootScriptPath,
  inspectDomElement,
  readBootScript,
} from "../src/index.js";

const SECRET_CSRF = "csrf-ultra-secret-token-77a8b9c0";

interface RecordedFetch {
  url: string;
  method: string;
  headers: Record<string, string>;
  credentials: RequestCredentials | undefined;
  body: unknown;
}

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

function createMockDaemonFetch(options: {
  capabilityOverride?: Partial<EditCapability>;
  staticReferrers?: StaticImpactReport;
  undoResult?: UndoResult;
  journalEntries?: TransactionJournalEntry[];
  verifyStatusOnObserve?: VerificationStatus;
} = {}) {
  const calls: RecordedFetch[] = [];

  const fetchMock = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const body = rawBody ? (JSON.parse(rawBody) as unknown) : undefined;

      calls.push({
        url,
        method,
        headers,
        credentials: init?.credentials,
        body,
      });

      if (url === "/__pev/api/session/bootstrap") {
        const res: SessionBootstrapResponse = {
          ok: true,
          csrfToken: SECRET_CSRF,
          projectId: "proj-pev-demo",
          viteOrigin: "http://localhost:5173",
        };
        return jsonResponse(res);
      }

      if (url === "/__pev/api/tabs/heartbeat") {
        return jsonResponse({ ok: true, connectedTabIds: ["tab_main"] });
      }

      if (url.startsWith("/__pev/api/tabs/") && method === "DELETE") {
        return jsonResponse({ ok: true });
      }

      if (url === "/__pev/api/journal") {
        return jsonResponse({
          ok: true,
          entries: options.journalEntries ?? [],
        });
      }

      if (url === "/__pev/api/selection") {
        const req = body as {
          anchor: SelectionSnapshot["anchor"];
          instance: SelectionSnapshot["instance"];
          observedInstances: number;
        };
        const impact: StaticImpactReport = options.staticReferrers ?? {
          file: req.anchor.file,
          referrers: ["src/pages/Home.tsx", "src/pages/Dashboard.tsx"],
          count: 2,
          scannedFiles: 12,
        };
        const capability: EditCapability = {
          canPlan: req.anchor.confidence === "exact_ast" && req.anchor.framework === "react",
          operations: [
            "replace_class_token",
            "replace_style_property",
            "replace_text",
          ],
          scope: req.observedInstances > 1 ? "shared_source" : "instance",
          observedInstances: req.observedInstances,
          staticReferrers: impact.count,
          ...options.capabilityOverride,
        };
        const selection: SelectionSnapshot = {
          anchor: req.anchor,
          instance: req.instance,
          capability,
          selectedAt: new Date().toISOString(),
        };
        return jsonResponse({ ok: true, selection, impact });
      }

      if (url === "/__pev/api/plan") {
        const req = body as {
          changeId?: string;
          anchor: SelectionSnapshot["anchor"];
          observedInstances: number;
          confirmSharedSource?: boolean;
          payload: { operation: EditPlan["operation"] };
        };
        const changeId = req.changeId ?? "chg_server_1";
        const plan: EditPlan = {
          changeId,
          anchorId: req.anchor.sourceId,
          file: req.anchor.file,
          baseFileHash: req.anchor.fileHash,
          targetRange: req.anchor.range,
          expectedText: "before",
          replacement: "after",
          operation: req.payload.operation,
          scope: req.observedInstances > 1 ? "shared_source" : "instance",
          observedInstances: req.observedInstances,
          description: `Apply ${req.payload.operation}`,
          createdAt: new Date().toISOString(),
        };
        const result: PlanResult = { ok: true, plan };
        return jsonResponse(result);
      }

      if (url === "/__pev/api/apply") {
        const req = body as { plan: EditPlan };
        const entry: TransactionJournalEntry = {
          changeId: req.plan.changeId,
          file: req.plan.file,
          plan: req.plan,
          beforeContent: "before",
          beforeHash: req.plan.baseFileHash,
          afterHash: "sha256-after",
          status: "committed",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        const apply: ApplyPlanResult = {
          ok: true,
          changeId: req.plan.changeId,
          file: req.plan.file,
          beforeHash: req.plan.baseFileHash,
          afterHash: "sha256-after",
          entry,
        };
        const verification: VerificationEvidence = {
          changeId: req.plan.changeId,
          status: "waiting_for_runtime",
          crossedFullReload: false,
          newErrors: [],
          suspectedLayoutAnomalies: [],
          summary: "Patch applied on disk; waiting for runtime confirmation.",
          observedAt: new Date().toISOString(),
        };
        return jsonResponse({ apply, verification });
      }

      if (url === "/__pev/api/verify/observe") {
        const req = body as { changeId: string; observation: RuntimeObservation };
        const status: VerificationStatus = req.observation.timedOut
          ? "hmr_timeout"
          : options.verifyStatusOnObserve ?? "checks_passed";
        const evidence: VerificationEvidence = {
          changeId: req.changeId,
          status,
          tabId: req.observation.tabId,
          documentId: req.observation.documentId,
          crossedFullReload: req.observation.crossedFullReload,
          newErrors: [],
          suspectedLayoutAnomalies: [],
          summary:
            status === "hmr_timeout"
              ? "Timed out waiting for runtime confirmation."
              : "No new runtime errors observed; manual visual review still required.",
          observedAt: new Date().toISOString(),
        };
        return jsonResponse({ ok: true, evidence });
      }

      if (url === "/__pev/api/undo") {
        const req = body as { changeId: string };
        const res: UndoResult = options.undoResult ?? {
          ok: true,
          changeId: req.changeId,
          file: "src/App.tsx",
          restoredHash: "sha256-restored",
        };
        return jsonResponse(res, res.ok ? 200 : 409);
      }

      return jsonResponse({ ok: false, message: `Unhandled ${url}` }, 404);
    }
  );

  return { fetchMock, calls };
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

describe("PevOverlayApp Security, Selection, Shared-Source Gate, Editors & Verification", () => {
  it("keeps csrfToken strictly in private memory — ZERO token leakage on window, localStorage, sessionStorage, DOM attributes, or URLs", async () => {
    const { fetchMock, calls } = createMockDaemonFetch();
    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();

    // Verify bootstrap + heartbeat happened with CSRF header & same-origin credentials
    const heartbeat = calls.find((c) => c.url === "/__pev/api/tabs/heartbeat");
    expect(heartbeat).toBeDefined();
    expect(heartbeat!.credentials).toBe("same-origin");
    expect(heartbeat!.headers[PEV_CSRF_HEADER]).toBe(SECRET_CSRF);

    // 1. ZERO token in any URL query string
    for (const c of calls) {
      expect(c.url).not.toContain(SECRET_CSRF);
      expect(c.url).not.toContain("token=");
      expect(c.url).not.toContain("csrf=");
    }

    // 2. ZERO token on window / globalThis
    const windowKeys = Object.getOwnPropertyNames(window);
    for (const key of windowKeys) {
      if (key.toLowerCase().includes("pev") || key.toLowerCase().includes("csrf")) {
        throw new Error(`Unexpected global property on window: ${key}`);
      }
      try {
        const val = (window as unknown as Record<string, unknown>)[key];
        if (typeof val === "string") {
          expect(val).not.toContain(SECRET_CSRF);
        }
      } catch {
        // Ignore cross-origin / restricted getters
      }
    }

    // 3. ZERO token in localStorage or sessionStorage
    const ls = window.localStorage;
    const ss = window.sessionStorage;
    expect(ls?.length ?? 0).toBe(0);
    expect(ss?.length ?? 0).toBe(0);
    if (ls) {
      for (let i = 0; i < ls.length; i += 1) {
        const k = ls.key(i)!;
        expect(ls.getItem(k)).not.toContain(SECRET_CSRF);
      }
    }
    if (ss) {
      for (let i = 0; i < ss.length; i += 1) {
        const k = ss.key(i)!;
        expect(ss.getItem(k)).not.toContain(SECRET_CSRF);
      }
    }

    // 4. ZERO token in DOM attributes, document HTML, or Shadow DOM HTML
    expect(document.documentElement.outerHTML).not.toContain(SECRET_CSRF);
    expect(app.getShadowRoot()!.innerHTML).not.toContain(SECRET_CSRF);
    expect(app.crashRescue.getShadowRoot()!.innerHTML).not.toContain(SECRET_CSRF);

    // 5. ZERO token exposed via enumerable properties on apiClient
    expect(JSON.stringify(app.apiClient)).not.toContain(SECRET_CSRF);
    expect(Object.keys(app.apiClient)).toEqual([]);

    // 6. Rejects cross-origin basePath
    expect(
      () => new PevApiClient({ basePath: "https://evil.example/__pev/api" })
    ).toThrow(/same-origin/);
  });

  it("decodes data-pev-loc, counts observedInstances, and displays staticReferrers separately", async () => {
    const loc = encodePevLoc({
      v: 1,
      id: "src/components/Hero.tsx:button:100:180",
      fw: "react",
      f: "src/components/Hero.tsx",
      h: "sha256-hero",
      r: [100, 180],
      fp: "jsx=button|idx=0",
    });

    const btn = document.createElement("button");
    btn.setAttribute(PEV_LOC_ATTR, loc);
    btn.className = "px-4 py-2 bg-blue-600 text-white";
    btn.textContent = "Launch";
    document.body.appendChild(btn);

    const { fetchMock } = createMockDaemonFetch({
      staticReferrers: {
        file: "src/components/Hero.tsx",
        referrers: ["src/App.tsx", "src/Landing.tsx", "src/Pricing.tsx"],
        count: 3,
        scannedFiles: 20,
      },
    });

    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();

    // Verify the Point. Edit. Verify. overlay elements are ignored by inspector
    expect(findInspectableElement(app.getHostElement())).toBeNull();
    expect(findInspectableElement(app.crashRescue.getHostElement())).toBeNull();

    await app.selectElement(btn);
    const shadow = app.getShadowRoot()!;

    const observedMetric = shadow.querySelector(
      '[data-pev-metric="observed-instances"]'
    );
    const staticMetric = shadow.querySelector(
      '[data-pev-metric="static-referrers"]'
    );

    expect(observedMetric?.textContent).toContain("Observed instances (this page): 1");
    expect(staticMetric?.textContent).toContain("Static import referrers: 3 files");
    expect(
      shadow.querySelector('[data-pev-role="source-location"]')?.textContent
    ).toContain("src/components/Hero.tsx [100, 180)");
    expect(
      shadow.querySelector('[data-pev-role="confidence-badge"]')?.textContent
    ).toBe("exact_ast");
  });

  it("blocks /__pev/api/plan for shared-source (.map() with 3 DOM instances) until explicit user confirmation checkbox is checked", async () => {
    const sharedLoc = encodePevLoc({
      v: 1,
      id: "src/components/CardList.tsx:li:200:290",
      fw: "react",
      f: "src/components/CardList.tsx",
      h: "sha256-cardlist",
      r: [200, 290],
      fp: "jsx=li|map=items",
    });

    const ul = document.createElement("ul");
    const items: HTMLLIElement[] = [];
    for (let i = 0; i < 3; i += 1) {
      const li = document.createElement("li");
      li.setAttribute(PEV_LOC_ATTR, sharedLoc);
      li.className = "p-4 rounded";
      li.textContent = `Item ${i + 1}`;
      ul.appendChild(li);
      items.push(li);
    }
    document.body.appendChild(ul);

    const { fetchMock, calls } = createMockDaemonFetch();
    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();

    await app.selectElement(items[1]!);
    const shadow = app.getShadowRoot()!;

    // Displays exact Chinese shared-source warning with observed count 3
    const gateWarning = shadow.querySelector(
      '[data-pev-role="shared-source-warning"]'
    );
    expect(gateWarning?.textContent).toContain(
      "修改共享源码，将影响当前观察到的 3 个实例"
    );

    // Apply button is disabled before confirmation
    const applyClassBtn = shadow.querySelector(
      'button[data-pev-action="apply-class"]'
    ) as HTMLButtonElement;
    expect(applyClassBtn.disabled).toBe(true);

    // Even programmatic commitEdit MUST refuse to hit /__pev/api/plan while unconfirmed
    const blockedResult = await app.commitEdit({
      operation: "replace_class_token",
      previousToken: "p-4",
      nextToken: "p-6",
      responsiveIntent: "base",
    });
    expect(blockedResult).toBe(false);
    expect(calls.filter((c) => c.url === "/__pev/api/plan").length).toBe(0);

    // Now user explicitly checks confirmation checkbox
    const checkbox = shadow.querySelector(
      'input[data-pev-input="confirm-shared-source"]'
    ) as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change"));

    const enabledApplyBtn = shadow.querySelector(
      'button[data-pev-action="apply-class"]'
    ) as HTMLButtonElement;
    expect(enabledApplyBtn.disabled).toBe(false);

    // Enter class edit + explicit responsive intent and apply
    const prevInput = shadow.querySelector(
      'input[data-pev-input="class-prev"]'
    ) as HTMLInputElement;
    const nextInput = shadow.querySelector(
      'input[data-pev-input="class-next"]'
    ) as HTMLInputElement;
    const intentSelect = shadow.querySelector(
      'select[data-pev-input="responsive-intent"]'
    ) as HTMLSelectElement;
    const bpSelect = shadow.querySelector(
      'select[data-pev-input="breakpoint-prefix"]'
    ) as HTMLSelectElement;

    prevInput.value = "p-4";
    nextInput.value = "p-6";
    intentSelect.value = "add_breakpoint_override";
    bpSelect.value = "md";

    // Preview uncompiled class first — shows approximate preview badge
    const previewBtn = shadow.querySelector(
      'button[data-pev-action="preview-class"]'
    ) as HTMLButtonElement;
    previewBtn.click();
    const approxBadge = shadow.querySelector(
      '[data-pev-badge="approximate-preview"]'
    ) as HTMLElement;
    expect(approxBadge.hidden).toBe(false);
    expect(approxBadge.textContent).toContain(APPROXIMATE_PREVIEW_LABEL);
    // Still ZERO plan calls during preview!
    expect(calls.filter((c) => c.url === "/__pev/api/plan").length).toBe(0);

    // Click Apply -> submits plan with confirmSharedSource: true & explicit responsiveIntent
    enabledApplyBtn.click();
    await flushMicrotasks();

    const planCalls = calls.filter((c) => c.url === "/__pev/api/plan");
    expect(planCalls.length).toBe(1);
    const planBody = planCalls[0]!.body as Record<string, unknown>;
    expect(planBody.confirmSharedSource).toBe(true);
    expect(planBody.observedInstances).toBe(3);
    expect(planBody.payload).toEqual({
      operation: "replace_class_token",
      previousToken: "p-4",
      nextToken: "p-6",
      responsiveIntent: "add_breakpoint_override",
      breakpointPrefix: "md",
    });

    const applyCalls = calls.filter((c) => c.url === "/__pev/api/apply");
    expect(applyCalls.length).toBe(1);
  });

  it("performs inline style drag approximate preview with ZERO API calls during drag and submits EXACTLY ONE plan + apply on release", async () => {
    const loc = encodePevLoc({
      v: 1,
      id: "src/components/Box.tsx:div:50:120",
      fw: "react",
      f: "src/components/Box.tsx",
      h: "sha256-box",
      r: [50, 120],
      fp: "jsx=div|box",
    });

    const box = document.createElement("div");
    box.setAttribute(PEV_LOC_ATTR, loc);
    box.style.padding = "8px";
    document.body.appendChild(box);

    const { fetchMock, calls } = createMockDaemonFetch();
    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();

    await app.selectElement(box);
    const shadow = app.getShadowRoot()!;
    const slider = shadow.querySelector(
      'input[data-pev-input="style-slider"]'
    ) as HTMLInputElement;
    expect(slider).not.toBeNull();

    // Simulate continuous pointer drag across 5 intermediate values
    slider.dispatchEvent(new Event("pointerdown"));
    for (const val of ["12", "16", "20", "24", "28"]) {
      slider.value = val;
      slider.dispatchEvent(new Event("input"));
      expect(box.style.padding).toBe(`${val}px`);
    }

    // Approximate preview badge is visible during drag
    const approxBadge = shadow.querySelector(
      '[data-pev-badge="approximate-preview"]'
    ) as HTMLElement;
    expect(approxBadge.hidden).toBe(false);
    expect(approxBadge.textContent).toContain("近似预览");

    // CRITICAL: ZERO /plan or /apply calls during drag!
    expect(calls.filter((c) => c.url === "/__pev/api/plan").length).toBe(0);
    expect(calls.filter((c) => c.url === "/__pev/api/apply").length).toBe(0);

    // Release pointer (and browser immediately fires 'change' right after 'pointerup')
    slider.dispatchEvent(new Event("pointerup"));
    slider.dispatchEvent(new Event("change"));
    await flushMicrotasks();

    // CRITICAL: EXACTLY ONE /plan and ONE /apply call!
    const planCalls = calls.filter((c) => c.url === "/__pev/api/plan");
    const applyCalls = calls.filter((c) => c.url === "/__pev/api/apply");
    expect(planCalls.length).toBe(1);
    expect(applyCalls.length).toBe(1);
    expect((planCalls[0]!.body as { payload: unknown }).payload).toEqual({
      operation: "replace_style_property",
      property: "padding",
      nextValue: "28px",
    });
  });

  it("renders all 8 verification states, separates newErrors from suspectedLayoutAnomalies, and displays human visual confirmation reminder for checks_passed", async () => {
    const { fetchMock } = createMockDaemonFetch();
    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    app.setDrawerOpen(true);
    await app.ready();

    const shadow = app.getShadowRoot()!;
    const allStatuses: VerificationStatus[] = [
      "no_browser_connected",
      "multiple_tabs",
      "waiting_for_runtime",
      "hmr_timeout",
      "applied_unverified",
      "regression_detected",
      "checks_passed",
      "inconclusive",
    ];

    for (const status of allStatuses) {
      app.setVerificationEvidence({
        changeId: `chg_${status}`,
        status,
        crossedFullReload: status === "checks_passed",
        newErrors:
          status === "regression_detected"
            ? [
                {
                  kind: "uncaught_exception",
                  fingerprint: "uncaught_exception:1111",
                  message: "TypeError: Cannot read properties of undefined",
                  timestamp: new Date().toISOString(),
                },
              ]
            : [],
        suspectedLayoutAnomalies:
          status === "regression_detected"
            ? [
                {
                  kind: "suspected_layout_anomaly",
                  fingerprint: "suspected_layout_anomaly:2222",
                  message: "Suspected document horizontal overflow (scrollWidth=1400px > clientWidth=1200px).",
                  elementSelector: "html",
                  timestamp: new Date().toISOString(),
                },
              ]
            : [],
        availableTabs: status === "multiple_tabs" ? ["tab_a", "tab_b"] : undefined,
        summary: `Summary for ${status}`,
        observedAt: new Date().toISOString(),
      });

      const badge = shadow.querySelector(
        `[data-pev-verification-status="${status}"]`
      );
      expect(badge).not.toBeNull();

      const errorsList = shadow.querySelector('[data-pev-list="new-errors"]')!;
      const layoutList = shadow.querySelector(
        '[data-pev-list="layout-anomalies"]'
      )!;

      if (status === "regression_detected") {
        // Strictly separated lists
        expect(errorsList.textContent).toContain("Cannot read properties of undefined");
        expect(errorsList.textContent).not.toContain("horizontal overflow");
        expect(layoutList.textContent).toContain("horizontal overflow");
        expect(layoutList.textContent).not.toContain("Cannot read properties");
      }

      const honestyNotice = shadow.querySelector(
        '[data-pev-notice="human-confirmation"]'
      );
      if (status === "checks_passed") {
        expect(honestyNotice).not.toBeNull();
        expect(honestyNotice!.textContent).toBe(CHECKS_PASSED_HONESTY_NOTICE);
        expect(
          shadow.querySelector('[data-pev-badge="crossed-full-reload"]')
        ).not.toBeNull();
      } else {
        expect(honestyNotice).toBeNull();
      }
    }
  });

  it("shows Agent handoff notice for non-plannable / Vue v0.1 / low-confidence owner_stack elements", async () => {
    const vueLoc = encodePevLoc({
      v: 1,
      id: "src/App.vue:button:40:90",
      fw: "vue3",
      f: "src/App.vue",
      h: "sha256-vue",
      r: [40, 90],
      fp: "vue3|tag=button",
    });

    const vueBtn = document.createElement("button");
    vueBtn.setAttribute(PEV_LOC_ATTR, vueLoc);
    document.body.appendChild(vueBtn);

    // Direct inspector dispatch to Vue adapter works cleanly
    const inspectedVue = inspectDomElement(vueBtn, {
      tabId: "tab_vue",
      documentId: "doc_vue",
    });
    expect(inspectedVue?.anchor.framework).toBe("vue3");
    expect(inspectedVue?.anchor.confidence).toBe("exact_ast");

    const { fetchMock } = createMockDaemonFetch({
      capabilityOverride: {
        canPlan: false,
        operations: [],
        reason: "Vue 3 v0.1 is locator-only; fast-path editing is deferred to v0.2.",
      },
    });

    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();

    await app.selectElement(vueBtn);
    const shadow = app.getShadowRoot()!;
    const handoff = shadow.querySelector('[data-pev-section="agent-handoff"]');
    expect(handoff).not.toBeNull();
    expect(handoff!.textContent).toContain(HANDOFF_AGENT_MESSAGE);
    expect(handoff!.textContent).toContain("Vue 3 v0.1 is locator-only");
    expect(shadow.querySelector('[data-pev-section="editors"]')).toBeNull();
  });

  it("handles RuntimeObserver baseline diffing, console.error restoration, layout anomaly heuristic, and cross-reload verification without storing any token", async () => {
    const origConsoleError = console.error;
    const observer = new RuntimeObserver({ win: window, doc: document });
    observer.start();

    // Trigger pre-existing console.error before baseline capture
    const spyOriginal = vi.fn();
    observer.destroy();
    expect(console.error).toBe(origConsoleError);

    console.error = spyOriginal;
    try {
      const obs2 = new RuntimeObserver({ win: window, doc: document });
      obs2.start();
      console.error("Pre-existing warning");
      expect(spyOriginal).toHaveBeenCalledWith("Pre-existing warning");

      const target = document.createElement("div");
      document.body.appendChild(target);
      const baseline = obs2.captureBaseline({
        changeId: "chg_reload_1",
        expectedFiles: ["src/App.tsx"],
        targetElement: target,
      });
      expect(baseline.existingFingerprints.length).toBeGreaterThanOrEqual(1);

      // Simulate horizontal overflow heuristic — ALWAYS kind: "suspected_layout_anomaly"
      Object.defineProperty(document.documentElement, "clientWidth", {
        value: 800,
        configurable: true,
      });
      Object.defineProperty(document.documentElement, "scrollWidth", {
        value: 1020,
        configurable: true,
      });
      const anomalies = detectSuspectedLayoutAnomalies(target, document, {
        x: 0,
        y: 0,
        width: 200,
        height: 40,
        top: 0,
        right: 200,
        bottom: 40,
        left: 0,
      });
      expect(anomalies.length).toBeGreaterThanOrEqual(1);
      for (const a of anomalies) {
        expect(a.kind).toBe("suspected_layout_anomaly");
      }

      // Simulate before_full_reload -> stores ONLY non-sensitive reload marker (no tokens!)
      document.dispatchEvent(
        new CustomEvent(PEV_HMR_EVENT_NAME, {
          detail: {
            kind: "before_full_reload",
            timestamp: new Date().toISOString(),
          } satisfies HmrBridgeEvent,
        })
      );
      const storedRaw = window.sessionStorage.getItem(PEV_PENDING_RELOAD_STORAGE_KEY);
      expect(storedRaw).not.toBeNull();
      expect(storedRaw).not.toContain(SECRET_CSRF);
      const parsedMarker = JSON.parse(storedRaw!) as {
        changeId: string;
        tabId: string;
        pageGeneration: number;
      };
      expect(parsedMarker.changeId).toBe("chg_reload_1");
      expect(parsedMarker.tabId).toBe(obs2.tabId);

      obs2.destroy();
      expect(console.error).toBe(spyOriginal);

      // Fresh app load after full reload consumes marker and submits crossedFullReload: true
      const { fetchMock, calls } = createMockDaemonFetch();
      const postReloadApp = new PevOverlayApp({
        win: window,
        doc: document,
        fetchImpl: fetchMock,
        heartbeatIntervalMs: 0,
      });
      cleanups.push(() => postReloadApp.destroy());
      postReloadApp.mount();
      await postReloadApp.ready();

      const observeCall = calls.find(
        (c) => c.url === "/__pev/api/verify/observe"
      );
      expect(observeCall).toBeDefined();
      const obsBody = observeCall!.body as {
        changeId: string;
        observation: RuntimeObservation;
      };
      expect(obsBody.changeId).toBe("chg_reload_1");
      expect(obsBody.observation.crossedFullReload).toBe(true);
      expect(obsBody.observation.updateApplied).toBe(true);
      expect(obsBody.observation.tabId).toBe(parsedMarker.tabId);
      // Marker consumed (one-shot)
      expect(window.sessionStorage.getItem(PEV_PENDING_RELOAD_STORAGE_KEY)).toBeNull();
    } finally {
      console.error = origConsoleError;
    }
  });

  it("displays non-destructive CONCURRENT_MODIFICATION_CONFLICT notice in transaction journal L1 Undo", async () => {
    const sampleEntry: TransactionJournalEntry = {
      changeId: "chg_hist_1",
      file: "src/App.tsx",
      plan: {
        changeId: "chg_hist_1",
        anchorId: "a1",
        file: "src/App.tsx",
        baseFileHash: "h0",
        targetRange: [0, 5],
        expectedText: "Hello",
        replacement: "World",
        operation: "replace_text",
        scope: "instance",
        observedInstances: 1,
        description: "Update greeting text",
        createdAt: new Date().toISOString(),
      },
      beforeContent: "Hello",
      beforeHash: "h0",
      afterHash: "h1",
      status: "committed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const { fetchMock } = createMockDaemonFetch({
      journalEntries: [sampleEntry],
      undoResult: {
        ok: false,
        code: "CONCURRENT_MODIFICATION_CONFLICT",
        message: "Disk file was edited in IDE after Point. Edit. Verify. wrote it.",
        currentHash: "h2",
        expectedAfterHash: "h1",
      },
    });

    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    app.setDrawerOpen(true);
    await app.ready();

    const shadow = app.getShadowRoot()!;
    const undoBtn = shadow.querySelector(
      'button[data-pev-action="undo-entry"]'
    ) as HTMLButtonElement;
    expect(undoBtn).not.toBeNull();

    undoBtn.click();
    await flushMicrotasks();

    const conflictAlert = shadow.querySelector(
      '[data-pev-alert="undo-conflict"]'
    );
    expect(conflictAlert).not.toBeNull();
    expect(conflictAlert!.textContent).toContain(
      "CONCURRENT_MODIFICATION_CONFLICT"
    );
    expect(conflictAlert!.textContent).toContain("preserved");
  });

  it("maintains oldest-first journal order internally, renders drawer newest-first, and Undo-Last always selects the newest remaining committed edit", async () => {
    const loc = encodePevLoc({
      v: 1,
      id: "src/App.tsx:p:10:50",
      fw: "react",
      f: "src/App.tsx",
      h: "sha256-p-seq",
      r: [10, 50],
      fp: "jsx=p|seq",
    });

    const p = document.createElement("p");
    p.setAttribute(PEV_LOC_ATTR, loc);
    p.textContent = "Step 0";
    document.body.appendChild(p);

    // Case 1: 2 sequential local edits (edit1 -> edit2), undo edit2, then Undo-Last via Crash Rescue selects edit1
    {
      const { fetchMock, calls } = createMockDaemonFetch();
      const app = new PevOverlayApp({
        win: window,
        doc: document,
        fetchImpl: fetchMock,
        heartbeatIntervalMs: 0,
        hmrTimeoutMs: 0,
      });
      cleanups.push(() => app.destroy());
      app.mount();
      await app.ready();
      await app.selectElement(p);

      expect(
        await app.commitEdit({
          operation: "replace_text",
          nextText: "Edit 1",
          escapeJsxText: true,
        })
      ).toBe(true);
      expect(
        await app.commitEdit({
          operation: "replace_text",
          nextText: "Edit 2",
          escapeJsxText: true,
        })
      ).toBe(true);

      const appliedIds = calls
        .filter((c) => c.url === "/__pev/api/apply")
        .map((c) => (c.body as { plan: EditPlan }).plan.changeId);
      expect(appliedIds).toHaveLength(2);
      const [edit1, edit2] = appliedIds as [string, string];

      // Drawer renders newest-first: [edit2, edit1]
      const shadow = app.getShadowRoot()!;
      const renderedOrder = Array.from(
        shadow.querySelectorAll("[data-pev-journal-entry]")
      ).map((el) => el.getAttribute("data-pev-journal-entry"));
      expect(renderedOrder).toEqual([edit2, edit1]);

      // Undo active edit2 (clears activeChangeId), then trigger Undo-Last via Crash Rescue -> must pick edit1
      const undo2 = await app.performUndo(edit2);
      expect(undo2.ok).toBe(true);

      const rescueUndo = await app.crashRescue.triggerUndo();
      expect(rescueUndo?.ok).toBe(true);

      const undoIds = calls
        .filter((c) => c.url === "/__pev/api/undo")
        .map((c) => (c.body as { changeId: string }).changeId);
      expect(undoIds).toEqual([edit2, edit1]);
      app.destroy();
    }

    // Case 2: 3 sequential local edits (edit1 -> edit2 -> edit3), undo edit3 -> next Undo-Last MUST select edit2 (NOT edit1!), then edit1
    {
      const { fetchMock, calls } = createMockDaemonFetch();
      const app = new PevOverlayApp({
        win: window,
        doc: document,
        fetchImpl: fetchMock,
        heartbeatIntervalMs: 0,
        hmrTimeoutMs: 0,
      });
      cleanups.push(() => app.destroy());
      app.mount();
      await app.ready();
      await app.selectElement(p);

      for (const nextText of ["Edit 1", "Edit 2", "Edit 3"]) {
        expect(
          await app.commitEdit({
            operation: "replace_text",
            nextText,
            escapeJsxText: true,
          })
        ).toBe(true);
      }

      const appliedIds = calls
        .filter((c) => c.url === "/__pev/api/apply")
        .map((c) => (c.body as { plan: EditPlan }).plan.changeId);
      expect(appliedIds).toHaveLength(3);
      const [edit1, edit2, edit3] = appliedIds as [string, string, string];

      // Drawer transaction history displays newest-first: [edit3, edit2, edit1]
      const shadow = app.getShadowRoot()!;
      const renderedOrder = Array.from(
        shadow.querySelectorAll("[data-pev-journal-entry]")
      ).map((el) => el.getAttribute("data-pev-journal-entry"));
      expect(renderedOrder).toEqual([edit3, edit2, edit1]);

      // 1st Undo-Last: undoes active edit3 (clears activeChangeId)
      const firstUndoBtn = shadow.querySelector(
        'button[data-pev-action="undo-last"]'
      ) as HTMLButtonElement;
      expect(firstUndoBtn).not.toBeNull();
      firstUndoBtn.click();
      await flushMicrotasks();

      // 2nd Undo-Last (via Crash Rescue): MUST select edit2, NOT edit1!
      const secondUndo = await app.crashRescue.triggerUndo();
      expect(secondUndo?.ok).toBe(true);

      // 3rd Undo-Last (via drawer button): selects edit1
      const thirdUndoBtn = shadow.querySelector(
        'button[data-pev-action="undo-last"]'
      ) as HTMLButtonElement;
      expect(thirdUndoBtn).not.toBeNull();
      thirdUndoBtn.click();
      await flushMicrotasks();

      const undoIds = calls
        .filter((c) => c.url === "/__pev/api/undo")
        .map((c) => (c.body as { changeId: string }).changeId);
      expect(undoIds).toEqual([edit3, edit2, edit1]);

      // No committed entries remain -> Undo-Last button hidden & Crash Rescue no-ops
      expect(
        shadow.querySelector('button[data-pev-action="undo-last"]')
      ).toBeNull();
      expect(await app.crashRescue.triggerUndo()).toBeNull();
    }

    // Case 3: Journal loaded oldest-first from Daemon (FileJournalStore.list()) renders newest-first and undoes newest first
    {
      const makeEntry = (changeId: string, createdAt: string): TransactionJournalEntry => ({
        changeId,
        file: "src/App.tsx",
        plan: {
          changeId,
          anchorId: "a1",
          file: "src/App.tsx",
          baseFileHash: "h0",
          targetRange: [0, 5],
          expectedText: "a",
          replacement: "b",
          operation: "replace_text",
          scope: "instance",
          observedInstances: 1,
          description: `Change ${changeId}`,
          createdAt,
        },
        beforeContent: "a",
        beforeHash: "h0",
        afterHash: "h1",
        status: "committed",
        createdAt,
        updatedAt: createdAt,
      });

      const { fetchMock, calls } = createMockDaemonFetch({
        journalEntries: [
          makeEntry("chg_older", "2026-01-01T00:00:01.000Z"),
          makeEntry("chg_newer", "2026-01-01T00:00:02.000Z"),
        ],
      });
      const app = new PevOverlayApp({
        win: window,
        doc: document,
        fetchImpl: fetchMock,
        heartbeatIntervalMs: 0,
        hmrTimeoutMs: 0,
      });
      cleanups.push(() => app.destroy());
      app.mount();
      app.setDrawerOpen(true);
      await app.ready();

      const shadow = app.getShadowRoot()!;
      const renderedOrder = Array.from(
        shadow.querySelectorAll("[data-pev-journal-entry]")
      ).map((el) => el.getAttribute("data-pev-journal-entry"));
      expect(renderedOrder).toEqual(["chg_newer", "chg_older"]);

      await app.crashRescue.triggerUndo();
      await app.crashRescue.triggerUndo();

      const undoIds = calls
        .filter((c) => c.url === "/__pev/api/undo")
        .map((c) => (c.body as { changeId: string }).changeId);
      expect(undoIds).toEqual(["chg_newer", "chg_older"]);
    }
  });

  it("re-bootstraps CSRF session automatically once on HTTP 401/403", async () => {
    let bootstrapCount = 0;
    let journalAttempts = 0;

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "/__pev/api/session/bootstrap") {
          bootstrapCount += 1;
          return jsonResponse({
            ok: true,
            csrfToken: `csrf-gen-${bootstrapCount}`,
            projectId: "proj-retry",
            viteOrigin: "http://localhost:5173",
          });
        }
        if (url === "/__pev/api/journal") {
          journalAttempts += 1;
          const headers = (init?.headers ?? {}) as Record<string, string>;
          if (journalAttempts === 1) {
            expect(headers[PEV_CSRF_HEADER]).toBe("csrf-gen-1");
            return jsonResponse({ ok: false, message: "Session expired" }, 401);
          }
          expect(headers[PEV_CSRF_HEADER]).toBe("csrf-gen-2");
          return jsonResponse({ ok: true, entries: [] });
        }
        return jsonResponse({ ok: false }, 404);
      }
    );

    const client = new PevApiClient({ fetchImpl: fetchMock });
    const res = await client.getJournal();
    expect(res).toEqual({ ok: true, entries: [] });
    expect(bootstrapCount).toBe(2);
    expect(journalAttempts).toBe(2);
  });

  it("handles Alt+Shift+P pick mode, hover highlight, click selection, Static Text edit, and HMR after_update -> checks_passed flow", async () => {
    const loc = encodePevLoc({
      v: 1,
      id: "src/App.tsx:h1:20:65",
      fw: "react",
      f: "src/App.tsx",
      h: "sha256-h1",
      r: [20, 65],
      fp: "jsx=h1|title",
    });

    const heading = document.createElement("h1");
    heading.setAttribute(PEV_LOC_ATTR, loc);
    heading.textContent = "Original Title";
    document.body.appendChild(heading);

    const { fetchMock, calls } = createMockDaemonFetch({
      verifyStatusOnObserve: "checks_passed",
    });

    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
      hmrTimeoutMs: 5000,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();

    const shadow = app.getShadowRoot()!;
    const pickBtn = shadow.querySelector(
      'button[data-pev-action="toggle-pick"]'
    ) as HTMLButtonElement;
    expect(pickBtn.getAttribute("aria-pressed")).toBe("false");

    // Toggle pick mode via Alt+Shift+P keyboard shortcut
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "P", altKey: true, shiftKey: true })
    );
    expect(pickBtn.getAttribute("aria-pressed")).toBe("true");

    // Hover shows highlight box
    heading.dispatchEvent(new Event("pointermove", { bubbles: true }));
    const hoverBox = shadow.querySelector(
      '[data-pev-role="hover-box"]'
    ) as HTMLElement;
    expect(hoverBox.hidden).toBe(false);

    // Click selects the heading and exits pick mode
    heading.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true })
    );
    await flushMicrotasks();
    expect(pickBtn.getAttribute("aria-pressed")).toBe("false");

    // Edit static text and apply
    const textInput = shadow.querySelector(
      'input[data-pev-input="text-value"]'
    ) as HTMLInputElement;
    expect(textInput.value).toBe("Original Title");
    textInput.value = "Updated Title";
    const applyTextBtn = shadow.querySelector(
      'button[data-pev-action="apply-text"]'
    ) as HTMLButtonElement;
    applyTextBtn.click();
    await flushMicrotasks();

    const planCall = calls.find((c) => c.url === "/__pev/api/plan");
    expect(planCall).toBeDefined();
    expect((planCall!.body as { payload: unknown }).payload).toEqual({
      operation: "replace_text",
      nextText: "Updated Title",
      escapeJsxText: true,
    });

    // Dispatch HMR after_update -> submits RuntimeObservation with updateApplied: true
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: ["src/App.tsx"],
        } satisfies HmrBridgeEvent,
      })
    );
    await flushMicrotasks();

    const observeCall = calls.find(
      (c) => c.url === "/__pev/api/verify/observe"
    );
    expect(observeCall).toBeDefined();
    const obs = (observeCall!.body as { observation: RuntimeObservation })
      .observation;
    expect(obs.updateApplied).toBe(true);
    expect(app.getVerification()?.status).toBe("checks_passed");
    expect(
      shadow.querySelector('[data-pev-notice="human-confirmation"]')
        ?.textContent
    ).toBe(CHECKS_PASSED_HONESTY_NOTICE);
  });

  it("reports hmr_timeout when no HMR update arrives within deadline", async () => {
    const loc = encodePevLoc({
      v: 1,
      id: "src/App.tsx:p:10:40",
      fw: "react",
      f: "src/App.tsx",
      h: "sha256-p",
      r: [10, 40],
      fp: "jsx=p",
    });

    const p = document.createElement("p");
    p.setAttribute(PEV_LOC_ATTR, loc);
    p.textContent = "Hello";
    document.body.appendChild(p);

    const { fetchMock, calls } = createMockDaemonFetch();
    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
      hmrTimeoutMs: 25,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();

    await app.selectElement(p);
    await app.commitEdit({
      operation: "replace_text",
      nextText: "Timeout check",
      escapeJsxText: true,
    });

    await new Promise((resolve) => setTimeout(resolve, 60));

    const observeCall = calls.find(
      (c) => c.url === "/__pev/api/verify/observe"
    );
    expect(observeCall).toBeDefined();
    const obs = (observeCall!.body as { observation: RuntimeObservation })
      .observation;
    expect(obs.timedOut).toBe(true);
    expect(obs.updateApplied).toBe(false);
    expect(app.getVerification()?.status).toBe("hmr_timeout");
  });

  it("ignores unrelated HMR after_update files and only confirms once an expected file updates (keeping timeout active otherwise)", async () => {
    const loc = encodePevLoc({
      v: 1,
      id: "src/components/Target.tsx:p:10:40",
      fw: "react",
      f: "src/components/Target.tsx",
      h: "sha256-target",
      r: [10, 40],
      fp: "jsx=p|target",
    });

    const p = document.createElement("p");
    p.setAttribute(PEV_LOC_ATTR, loc);
    p.textContent = "Original";
    document.body.appendChild(p);

    const { fetchMock, calls } = createMockDaemonFetch({
      verifyStatusOnObserve: "checks_passed",
    });
    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: fetchMock,
      heartbeatIntervalMs: 0,
      hmrTimeoutMs: 5000,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();

    await app.selectElement(p);
    await app.commitEdit({
      operation: "replace_text",
      nextText: "Updated",
      escapeJsxText: true,
    });

    // Unrelated HMR after_update (including same-filename different-directory & nested suffix trap!) must be ignored
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: [
            "/src/components/Unrelated.tsx?t=12345",
            "/src/admin/Target.tsx?t=12345",
            "/src/legacy/src/components/Target.tsx?t=12345",
          ],
        } satisfies HmrBridgeEvent,
      })
    );
    await flushMicrotasks();

    expect(calls.filter((c) => c.url === "/__pev/api/verify/observe")).toHaveLength(0);
    expect(app.getVerification()?.status).toBe("waiting_for_runtime");

    // Matching HMR after_update with Vite leading slash + query confirms and forwards appliedFiles
    document.dispatchEvent(
      new CustomEvent(PEV_HMR_EVENT_NAME, {
        detail: {
          kind: "after_update",
          timestamp: new Date().toISOString(),
          files: ["/src/components/Target.tsx?t=12346"],
        } satisfies HmrBridgeEvent,
      })
    );
    await flushMicrotasks();

    const observeCalls = calls.filter(
      (c) => c.url === "/__pev/api/verify/observe"
    );
    expect(observeCalls).toHaveLength(1);
    const obs = (observeCalls[0]!.body as { observation: RuntimeObservation })
      .observation;
    expect(obs.updateApplied).toBe(true);
    expect(obs.appliedFiles).toEqual(["/src/components/Target.tsx?t=12346"]);
    expect(app.getVerification()?.status).toBe("checks_passed");
  });

  it("falls back to React Fiber low-confidence owner_stack selection when data-pev-loc is absent", async () => {
    const uninstrumented = document.createElement("span");
    uninstrumented.textContent = "Third-party label";
    function ExternalWidget() {}
    Object.defineProperty(uninstrumented, "__reactFiber$test123", {
      value: {
        type: "span",
        _debugOwner: {
          type: ExternalWidget,
          memoizedProps: { secretToken: "never-leak-me", count: 42 },
        },
      },
      configurable: true,
    });
    document.body.appendChild(uninstrumented);

    const found = findInspectableElement(uninstrumented);
    expect(found).toBe(uninstrumented);

    const inspected = inspectDomElement(uninstrumented, {
      tabId: "tab_react",
      documentId: "doc_react",
    });
    expect(inspected).not.toBeNull();
    expect(inspected!.anchor.confidence).toBe("owner_stack");
    expect(inspected!.instance.ownerChain[0]?.component).toBe("ExternalWidget");
    // Security invariant: propsShape ONLY contains type names, NEVER raw values
    expect(inspected!.instance.propsShape).toEqual({
      secretToken: "string",
      count: "number",
    });
    expect(JSON.stringify(inspected!.instance)).not.toContain("never-leak-me");
  });

  it("exports Node boot script helpers and verifies bundled dist/boot.js has zero node: imports and zero localStorage usage", async () => {
    expect(BOOT_SCRIPT_FILENAME).toBe("boot.js");
    const bootPath = getBootScriptPath();
    expect(bootPath.replaceAll("\\", "/")).toMatch(/\/dist\/boot\.js$/);
    expect(existsSync(bootPath)).toBe(true);

    const script = await readBootScript();
    expect(script.length).toBeGreaterThan(1000);
    expect(script).not.toMatch(/\bnode:[a-z0-9_/-]+/i);
    expect(script).not.toMatch(/\blocalStorage\b/);
    expect(script).toContain("/__pev/api");
    expect(script).toContain("X-PEV-CSRF");
    expect(script).toContain("pev:hmr-event");
  });

  it("renders metadata-only matched .agent/skill Feature Context and Invariants in drawer without exposing raw Skill markdown", async () => {
    const loc = encodePevLoc({
      v: 1,
      id: "src/features/checkout/PayButton.tsx:button:10:60",
      fw: "react",
      f: "src/features/checkout/PayButton.tsx",
      h: "sha256-pay",
      r: [10, 60],
      fp: "jsx=button|pay",
    });

    const btn = document.createElement("button");
    btn.setAttribute(PEV_LOC_ATTR, loc);
    btn.textContent = "Pay Now";
    document.body.appendChild(btn);

    const { fetchMock } = createMockDaemonFetch();
    const wrappedFetch: typeof fetchMock = vi.fn(async (input, init) => {
      const res = await fetchMock(input, init);
      if (String(input) === "/__pev/api/selection") {
        const json = (await res.json()) as {
          ok: true;
          selection: SelectionSnapshot;
          impact: unknown;
        };
        json.selection.featureContext = {
          skillDir: ".agent/skill",
          skills: [
            {
              path: ".agent/skill/payment-webhook.md",
              ruleIds: ["checkout-payment"],
              matchedBy: ["file", "route"],
              source: "declared",
              title: "Payment Webhook",
              byteLength: 512,
            },
          ],
          invariants: [
            {
              id: "inventory-deduct-once",
              description: "Deduct inventory at most once per order",
              severity: "critical",
            },
          ],
        };
        return jsonResponse(json);
      }
      return res;
    });

    const app = new PevOverlayApp({
      win: window,
      doc: document,
      fetchImpl: wrappedFetch,
      heartbeatIntervalMs: 0,
    });
    cleanups.push(() => app.destroy());
    app.mount();
    await app.ready();
    await app.selectElement(btn);

    const shadow = app.getShadowRoot()!;
    const section = shadow.querySelector('[data-pev-section="feature-context"]');
    expect(section).not.toBeNull();
    expect(
      section!.querySelector('[data-pev-feature-skill=".agent/skill/payment-webhook.md"]')
        ?.textContent
    ).toContain("Payment Webhook");
    expect(
      section!.querySelector('[data-pev-invariant="inventory-deduct-once"]')
        ?.textContent
    ).toContain("Deduct inventory at most once per order");
  });
});
