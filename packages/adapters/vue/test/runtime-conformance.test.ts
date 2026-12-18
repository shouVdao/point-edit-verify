// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "@vue/compiler-sfc";
import { createApp, defineComponent, compile, type App, type Component } from "vue";
import { instrumentVueSfc } from "../src/instrument.js";
import { analyzeVueNodeCapability } from "../src/locator.js";
import {
  extractVueOwnerChain,
  getVueParentComponent,
  getVueVNode,
  inspectVueDomElement,
  sanitizeVuePropsShape,
} from "../src/runtime.js";

interface MountedHarness {
  root: HTMLElement;
  warnings: string[];
  unmount: () => void;
}

const activeHarnesses: MountedHarness[] = [];

afterEach(() => {
  while (activeHarnesses.length > 0) {
    activeHarnesses.pop()!.unmount();
  }
});

/**
 * Instruments a real `.vue` SFC with `instrumentVueSfc`, extracts the instrumented
 * `<template>` via `@vue/compiler-sfc`, and compiles it with real Vue 3 `compile()`.
 */
function compileInstrumentedSfcTemplate(sfc: string, file: string) {
  const instrumented = instrumentVueSfc(sfc, { file });
  const reparsed = parse(instrumented.code, { filename: file });
  expect(reparsed.errors).toEqual([]);
  const templateContent = reparsed.descriptor.template?.content;
  expect(templateContent).toBeDefined();
  return {
    instrumented,
    render: compile(templateContent!),
  };
}

function mountVueApp(rootComponent: Component): MountedHarness {
  const root = document.createElement("div");
  document.body.appendChild(root);

  const warnings: string[] = [];
  const app: App = createApp(rootComponent);
  app.config.warnHandler = (msg) => {
    warnings.push(msg);
  };
  app.mount(root);

  const harness: MountedHarness = {
    root,
    warnings,
    unmount: () => {
      app.unmount();
      root.remove();
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

describe("Vue 3 real runtime protocol conformance & zero-warning verification", () => {
  it("mounts instrumented multi-root components receiving fallthrough attrs with ZERO Vue warnings", () => {
    const multiRootWithBindSfc = [
      "<template>",
      '  <header id="card-hdr">Header</header>',
      '  <main v-bind="$attrs" id="card-body"><p>Body</p></main>',
      "</template>",
    ].join("\n");

    const multiRootPlainSfc = [
      "<template>",
      '  <header class="plain-hdr">Plain Header</header>',
      '  <section class="plain-body">Plain Body</section>',
      "</template>",
    ].join("\n");

    const appSfc = [
      "<template>",
      '  <div class="shell">',
      '    <MultiRootBound class="fallthrough-cls" data-role="featured" />',
      "    <MultiRootPlain />",
      "  </div>",
      "</template>",
    ].join("\n");

    const boundCompiled = compileInstrumentedSfcTemplate(
      multiRootWithBindSfc,
      "src/components/MultiRootBound.vue"
    );
    const plainCompiled = compileInstrumentedSfcTemplate(
      multiRootPlainSfc,
      "src/components/MultiRootPlain.vue"
    );
    const appCompiled = compileInstrumentedSfcTemplate(appSfc, "src/App.vue");

    const MultiRootBound = defineComponent({
      name: "MultiRootBound",
      __file: "src/components/MultiRootBound.vue",
      render: boundCompiled.render,
    });

    const MultiRootPlain = defineComponent({
      name: "MultiRootPlain",
      __file: "src/components/MultiRootPlain.vue",
      render: plainCompiled.render,
    });

    const AppRoot = defineComponent({
      name: "AppRoot",
      __file: "src/App.vue",
      components: { MultiRootBound, MultiRootPlain },
      render: appCompiled.render,
    });

    const { root, warnings } = mountVueApp(AppRoot);

    // ZERO Vue warnings!
    expect(warnings).toEqual([]);

    const cardBody = root.querySelector("#card-body")!;
    expect(cardBody.classList.contains("fallthrough-cls")).toBe(true);
    expect(cardBody.getAttribute("data-role")).toBe("featured");
    expect(cardBody.getAttribute("data-pev-loc")).toMatch(/^v1:/);

    const inspected = inspectVueDomElement(cardBody, {
      tabId: "tab-1",
      documentId: "doc-1",
    });
    expect(inspected.anchor?.confidence).toBe("exact_ast");
    expect(inspected.anchor?.file).toBe("src/components/MultiRootBound.vue");
    expect(inspected.observedInstances).toBe(1);
    expect(inspected.instance.ownerChain).toEqual([
      { component: "AppRoot", file: "src/App.vue" },
      { component: "MultiRootBound", file: "src/components/MultiRootBound.vue" },
    ]);

    // Negative control: proves warnHandler genuinely catches Vue's fallthrough warning
    // if data-pev-loc were erroneously placed on a multi-root custom component tag.
    const BadApp = defineComponent({
      name: "BadApp",
      components: { MultiRootPlain },
      render: compile(
        '<div><MultiRootPlain data-pev-loc="v1:should-never-happen" /></div>'
      ),
    });
    const badHarness = mountVueApp(BadApp);
    expect(badHarness.warnings.length).toBeGreaterThan(0);
    expect(badHarness.warnings[0]).toContain("data-pev-loc");
  });

  it("mounts child component with inheritAttrs: false and instrumented native elements with ZERO Vue warnings", () => {
    const childSfc = [
      "<template>",
      '  <div class="wrapper">',
      '    <button id="inner-btn">Submit</button>',
      "  </div>",
      "</template>",
    ].join("\n");

    const parentSfc = [
      "<template>",
      "  <section>",
      '    <NoInheritChild class="ignored-fallthrough" data-tracking="xyz" />',
      "  </section>",
      "</template>",
    ].join("\n");

    const childCompiled = compileInstrumentedSfcTemplate(
      childSfc,
      "src/components/NoInheritChild.vue"
    );
    const parentCompiled = compileInstrumentedSfcTemplate(
      parentSfc,
      "src/App.vue"
    );

    const NoInheritChild = defineComponent({
      name: "NoInheritChild",
      __file: "src/components/NoInheritChild.vue",
      inheritAttrs: false,
      render: childCompiled.render,
    });

    const ParentApp = defineComponent({
      name: "ParentApp",
      __file: "src/App.vue",
      components: { NoInheritChild },
      render: parentCompiled.render,
    });

    const { root, warnings } = mountVueApp(ParentApp);
    expect(warnings).toEqual([]);

    const btn = root.querySelector("#inner-btn")!;
    const inspected = inspectVueDomElement(btn, {
      tabId: "tab-1",
      documentId: "doc-2",
    });
    expect(inspected.anchor?.confidence).toBe("exact_ast");
    expect(inspected.anchor?.file).toBe("src/components/NoInheritChild.vue");
    expect(inspected.observedInstances).toBe(1);
    expect(getVueVNode(btn)).not.toBeNull();
    expect(getVueParentComponent(btn)).not.toBeNull();
  });

  it("handles v-for list of 3 items: observedInstances === 3, scope === shared_source, canPlan === false", () => {
    const listSfc = [
      "<template>",
      '  <ul class="todo-list">',
      '    <li v-for="item in items" :key="item.id" class="todo-item">',
      '      <span class="label">{{ item.label }}</span>',
      "    </li>",
      "  </ul>",
      "</template>",
    ].join("\n");

    const compiled = compileInstrumentedSfcTemplate(
      listSfc,
      "src/components/TodoList.vue"
    );

    const TodoList = defineComponent({
      name: "TodoList",
      __file: "src/components/TodoList.vue",
      setup() {
        return {
          items: [
            { id: 1, label: "First" },
            { id: 2, label: "Second" },
            { id: 3, label: "Third" },
          ],
        };
      },
      render: compiled.render,
    });

    const { root, warnings } = mountVueApp(TodoList);
    expect(warnings).toEqual([]);

    const listItems = Array.from(root.querySelectorAll("li.todo-item"));
    expect(listItems).toHaveLength(3);

    const inspections = listItems.map((el, idx) =>
      inspectVueDomElement(el, {
        tabId: "tab-list",
        documentId: "doc-list",
        instanceId: `inst-${idx}`,
      })
    );

    const firstSourceId = inspections[0]!.anchor!.sourceId;
    for (const res of inspections) {
      expect(res.anchor).not.toBeNull();
      expect(res.anchor!.confidence).toBe("exact_ast");
      expect(res.anchor!.sourceId).toBe(firstSourceId);
      expect(res.anchor!.fingerprint).toContain("vfor=1");
      expect(res.observedInstances).toBe(3);

      const cap = analyzeVueNodeCapability(res.anchor!, {
        observedInstances: res.observedInstances,
        staticReferrers: 1,
      });
      expect(cap.scope).toBe("shared_source");
      expect(cap.observedInstances).toBe(3);
      expect(cap.staticReferrers).toBe(1);
      expect(cap.canPlan).toBe(false);
      expect(cap.operations).toEqual([]);
    }
  });

  it("traces parent -> child ownerChain accurately and guarantees ZERO raw prop value leakage in propsShape", () => {
    const userCardSfc = [
      "<template>",
      '  <article class="user-card">',
      '    <h2 class="user-title">Profile</h2>',
      "  </article>",
      "</template>",
    ].join("\n");

    const sectionSfc = [
      "<template>",
      '  <section class="dashboard-section">',
      '    <UserCard :token="secretToken" :apiKey="apiKey" :user="user" :roles="roles" :count="42" :active="true" :onSave="onSave" :empty="null" :createdAt="createdAt" :pattern="pattern" :tagSymbol="tagSymbol" />',
      "  </section>",
      "</template>",
    ].join("\n");

    const appSfc = [
      "<template>",
      '  <main class="app-root">',
      "    <DashboardSection />",
      "  </main>",
      "</template>",
    ].join("\n");

    const cardCompiled = compileInstrumentedSfcTemplate(
      userCardSfc,
      "src/components/UserCard.vue"
    );
    const sectionCompiled = compileInstrumentedSfcTemplate(
      sectionSfc,
      "src/components/DashboardSection.vue"
    );
    const appCompiled = compileInstrumentedSfcTemplate(appSfc, "src/App.vue");

    const UserCard = defineComponent({
      name: "UserCard",
      __file: "src/components/UserCard.vue",
      props: {
        token: String,
        apiKey: String,
        user: Object,
        roles: Array,
        count: Number,
        active: Boolean,
        onSave: Function,
        empty: { type: Object, default: null },
        createdAt: Date,
        pattern: RegExp,
        tagSymbol: Symbol,
      },
      render: cardCompiled.render,
    });

    const DashboardSection = defineComponent({
      name: "DashboardSection",
      __file: "src/components/DashboardSection.vue",
      components: { UserCard },
      setup() {
        return {
          secretToken: "secret-abc",
          apiKey: "sk-live-super-secret-999",
          user: { email: "alice@example.com", ssn: "123-45-6789" },
          roles: ["superadmin"],
          onSave: function secretHandlerName() {},
          createdAt: new Date("2026-12-17T00:00:00.000Z"),
          pattern: /top-secret-regex/,
          tagSymbol: Symbol("secret-symbol-description"),
        };
      },
      render: sectionCompiled.render,
    });

    const AppRoot = defineComponent({
      name: "AppRoot",
      __file: "src/App.vue",
      components: { DashboardSection },
      render: appCompiled.render,
    });

    const { root, warnings } = mountVueApp(AppRoot);
    expect(warnings).toEqual([]);

    const heading = root.querySelector("h2.user-title")!;
    const inspected = inspectVueDomElement(heading, {
      tabId: "tab-sec",
      documentId: "doc-sec",
    });

    // Parent -> child ownerChain order
    expect(inspected.instance.ownerChain).toEqual([
      { component: "AppRoot", file: "src/App.vue" },
      {
        component: "DashboardSection",
        file: "src/components/DashboardSection.vue",
      },
      { component: "UserCard", file: "src/components/UserCard.vue" },
    ]);

    // Props shape contains ONLY key -> type name
    expect(inspected.instance.propsShape).toEqual({
      token: "string",
      apiKey: "string",
      user: "Object",
      roles: "Array",
      count: "number",
      active: "boolean",
      onSave: "function",
      empty: "null",
      createdAt: "Date",
      pattern: "RegExp",
      tagSymbol: "symbol",
    });

    // Exhaustive zero-leakage assertion across entire serialized result
    const serialized = JSON.stringify(inspected);
    const forbiddenSecrets = [
      "secret-abc",
      "sk-live-super-secret-999",
      "alice@example.com",
      "123-45-6789",
      "superadmin",
      "secretHandlerName",
      "top-secret-regex",
      "secret-symbol-description",
    ];
    for (const secret of forbiddenSecrets) {
      expect(serialized).not.toContain(secret);
    }

    // Rect snapshot is cleanly materialized as plain numbers
    expect(inspected.instance.rect).toEqual({
      x: expect.any(Number),
      y: expect.any(Number),
      width: expect.any(Number),
      height: expect.any(Number),
      top: expect.any(Number),
      right: expect.any(Number),
      bottom: expect.any(Number),
      left: expect.any(Number),
    });
  });

  it("mounts instrumented SFC with <slot>, <template v-if>, <Transition>, and <KeepAlive> with ZERO Vue warnings", () => {
    const wrapperSfc = [
      "<template>",
      '  <div class="box">',
      '    <slot><em class="fallback">empty</em></slot>',
      "  </div>",
      "</template>",
    ].join("\n");

    const appSfc = [
      "<template>",
      '  <section class="page">',
      "    <WrapperBox>",
      '      <template v-if="show">',
      '        <p class="slotted-p">Visible slot content</p>',
      "      </template>",
      "    </WrapperBox>",
      "    <KeepAlive>",
      "      <Transition>",
      '        <div class="animated-div">Animated</div>',
      "      </Transition>",
      "    </KeepAlive>",
      "  </section>",
      "</template>",
    ].join("\n");

    const wrapperCompiled = compileInstrumentedSfcTemplate(
      wrapperSfc,
      "src/components/WrapperBox.vue"
    );
    const appCompiled = compileInstrumentedSfcTemplate(appSfc, "src/App.vue");

    const WrapperBox = defineComponent({
      name: "WrapperBox",
      __file: "src/components/WrapperBox.vue",
      render: wrapperCompiled.render,
    });

    const App = defineComponent({
      name: "App",
      __file: "src/App.vue",
      components: { WrapperBox },
      setup() {
        return { show: true };
      },
      render: appCompiled.render,
    });

    const { root, warnings } = mountVueApp(App);
    expect(warnings).toEqual([]);

    const slottedP = root.querySelector("p.slotted-p")!;
    const animatedDiv = root.querySelector("div.animated-div")!;

    expect(slottedP.getAttribute("data-pev-loc")).toMatch(/^v1:/);
    expect(animatedDiv.getAttribute("data-pev-loc")).toMatch(/^v1:/);

    const res = inspectVueDomElement(slottedP, {
      tabId: "t1",
      documentId: "d1",
    });
    expect(res.anchor?.confidence).toBe("exact_ast");
    expect(res.observedInstances).toBe(1);
  });

  it("mounts <Teleport> and <template v-for> with ZERO Vue warnings and inspects both accurately", () => {
    const teleportHost = document.createElement("div");
    teleportHost.id = "teleport-host";
    document.body.appendChild(teleportHost);

    try {
      const appSfc = [
        "<template>",
        '  <div class="host-root">',
        '    <Teleport to="#teleport-host">',
        '      <aside class="modal-panel">Teleported modal</aside>',
        "    </Teleport>",
        "    <dl>",
        '      <template v-for="entry in entries" :key="entry">',
        '        <dt class="entry-term">{{ entry }}</dt>',
        "      </template>",
        "    </dl>",
        "  </div>",
        "</template>",
      ].join("\n");

      const compiled = compileInstrumentedSfcTemplate(
        appSfc,
        "src/components/PortalView.vue"
      );

      const PortalView = defineComponent({
        name: "PortalView",
        __file: "src/components/PortalView.vue",
        setup() {
          return { entries: ["alpha", "beta", "gamma"] };
        },
        render: compiled.render,
      });

      const { root, warnings } = mountVueApp(PortalView);
      expect(warnings).toEqual([]);

      const modal = teleportHost.querySelector("aside.modal-panel")!;
      expect(modal).not.toBeNull();
      const modalRes = inspectVueDomElement(modal, {
        tabId: "tab-tp",
        documentId: "doc-tp",
      });
      expect(modalRes.anchor?.confidence).toBe("exact_ast");
      expect(modalRes.anchor?.file).toBe("src/components/PortalView.vue");
      expect(modalRes.observedInstances).toBe(1);
      expect(modalRes.instance.ownerChain).toEqual([
        { component: "PortalView", file: "src/components/PortalView.vue" },
      ]);

      const terms = Array.from(root.querySelectorAll("dt.entry-term"));
      expect(terms).toHaveLength(3);
      const termRes = inspectVueDomElement(terms[1]!, {
        tabId: "tab-tp",
        documentId: "doc-tp",
      });
      expect(termRes.anchor?.confidence).toBe("exact_ast");
      expect(termRes.observedInstances).toBe(3);
      const termCap = analyzeVueNodeCapability(termRes.anchor!, {
        observedInstances: termRes.observedInstances,
        staticReferrers: 0,
      });
      expect(termCap.scope).toBe("shared_source");
      expect(termCap.canPlan).toBe(false);
    } finally {
      teleportHost.remove();
    }
  });

  it("falls back to owner_stack on malformed data-pev-loc and sanitizes attrs-only components without leaking values", () => {
    const AttrOnlyChild = defineComponent({
      name: "AttrOnlyChild",
      __file: "src/components/AttrOnlyChild.vue",
      inheritAttrs: false,
      render: compile(
        '<div data-pev-loc="v1:not-valid-base64!!!"><span class="inner">Safe</span></div>'
      ),
    });

    const Parent = defineComponent({
      name: "ParentHost",
      __file: "src/ParentHost.vue",
      components: { AttrOnlyChild },
      render: compile(
        '<main><AttrOnlyChild token="secret-in-attr" data-secret="never-leak" /></main>'
      ),
    });

    const { root, warnings } = mountVueApp(Parent);
    expect(warnings).toEqual([]);

    const badLocDiv = root.querySelector("div")!;
    const res = inspectVueDomElement(badLocDiv, {
      tabId: "tab-bad",
      documentId: "doc-bad",
    });

    expect(res.anchor?.confidence).toBe("owner_stack");
    expect(res.anchor?.file).toBe("src/components/AttrOnlyChild.vue");
    expect(res.instance.propsShape).toEqual({
      token: "string",
      "data-secret": "string",
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("secret-in-attr");
    expect(serialized).not.toContain("never-leak");
  });

  it("falls back to owner_stack anchor when data-pev-loc is absent, and returns null anchor for non-Vue elements", () => {
    const UninstrumentedChild = defineComponent({
      __name: "ScriptSetupCard",
      __file: "src/components/ScriptSetupCard.vue",
      render: compile('<div class="raw-card"><span>No loc attr</span></div>'),
    });

    const RootComp = defineComponent({
      name: "RootComp",
      __file: "src/Root.vue",
      components: { UninstrumentedChild },
      render: compile("<main><UninstrumentedChild /></main>"),
    });

    const { root, warnings } = mountVueApp(RootComp);
    expect(warnings).toEqual([]);

    const span = root.querySelector("span")!;
    const fallbackResult = inspectVueDomElement(span, {
      tabId: "tab-fb",
      documentId: "doc-fb",
    });

    expect(fallbackResult.anchor).not.toBeNull();
    expect(fallbackResult.anchor!.confidence).toBe("owner_stack");
    expect(fallbackResult.anchor!.framework).toBe("vue3");
    expect(fallbackResult.anchor!.file).toBe("src/components/ScriptSetupCard.vue");
    expect(fallbackResult.anchor!.range).toEqual([0, 0]);
    expect(fallbackResult.observedInstances).toBe(1);
    expect(fallbackResult.instance.ownerChain).toEqual([
      { component: "RootComp", file: "src/Root.vue" },
      {
        component: "ScriptSetupCard",
        file: "src/components/ScriptSetupCard.vue",
      },
    ]);

    const cap = analyzeVueNodeCapability(fallbackResult.anchor!, {
      observedInstances: fallbackResult.observedInstances,
      staticReferrers: null,
    });
    expect(cap.canPlan).toBe(false);

    // Non-Vue plain HTML element with no data-pev-loc -> null anchor
    const plainDiv = document.createElement("div");
    document.body.appendChild(plainDiv);
    try {
      const plainResult = inspectVueDomElement(plainDiv, {
        tabId: "tab-plain",
        documentId: "doc-plain",
      });
      expect(plainResult.anchor).toBeNull();
      expect(plainResult.observedInstances).toBe(0);
      expect(plainResult.instance.sourceId).toBe("");
      expect(plainResult.instance.ownerChain).toEqual([]);
    } finally {
      plainDiv.remove();
    }
  });

  it("defends sanitizeVuePropsShape and extractVueOwnerChain against malformed inputs, throwing getters, and cycles", () => {
    expect(sanitizeVuePropsShape(null)).toEqual({});
    expect(sanitizeVuePropsShape(undefined)).toEqual({});
    expect(sanitizeVuePropsShape("not-an-object")).toEqual({});
    expect(sanitizeVuePropsShape([1, 2, 3])).toEqual({});

    class CustomModel {
      secret = "never-exposed";
    }
    const trickyProps = {
      map: new Map([["k", "secret"]]),
      set: new Set(["secret"]),
      promise: Promise.resolve("secret"),
      bytes: new Uint8Array([1, 2, 3]),
      custom: new CustomModel(),
      big: BigInt(999),
      undef: undefined,
    };
    Object.defineProperty(trickyProps, "exploding", {
      enumerable: true,
      get() {
        throw new Error("getter boom");
      },
    });

    const sanitized = sanitizeVuePropsShape(trickyProps);
    expect(sanitized).toEqual({
      map: "Map",
      set: "Set",
      promise: "Promise",
      bytes: "Uint8Array",
      custom: "CustomModel",
      big: "bigint",
      undef: "undefined",
      exploding: "unknown",
    });
    expect(JSON.stringify(sanitized)).not.toContain("secret");
    expect(JSON.stringify(sanitized)).not.toContain("never-exposed");

    // Cyclic parent pointer & anonymous component must not infinite-loop
    const cyclicNode = document.createElement("div");
    const compA: Record<string, unknown> = { type: {} };
    const compB: Record<string, unknown> = {
      type: { name: "NamedParent", __file: "src\\Parent.vue" },
      parent: compA,
    };
    compA.parent = compB;
    (cyclicNode as unknown as Record<string, unknown>).__vueParentComponent =
      compA;

    const chain = extractVueOwnerChain(cyclicNode);
    expect(chain).toEqual([
      { component: "NamedParent", file: "src/Parent.vue" },
      { component: "AnonymousComponent", file: "" },
    ]);
  });
});
