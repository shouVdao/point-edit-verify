import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryFileSystemPort,
  createEditPlan,
} from "@pev/core";
import { PEV_LOC_ATTR, encodePevLoc, anchorToPevLoc } from "@pev/core/loc";
import {
  extractReactOwnerChain,
  getReactFiberFromElement,
  inspectReactDomElement,
  sanitizePropsShape,
  type ReactFiberLike,
} from "../src/runtime.js";
import { ReactAstLocator, instrumentReactSource } from "../src/index.js";

interface MockElementOptions {
  tagName: string;
  attributes?: Record<string, string>;
  rect?: Partial<DOMRect>;
  fiberKey?: string;
  fiber?: ReactFiberLike;
  ownerDocument?: Document;
}

function createMockElement(opts: MockElementOptions): Element {
  const attrs = new Map<string, string>(Object.entries(opts.attributes ?? {}));
  const rect = {
    x: opts.rect?.x ?? 10,
    y: opts.rect?.y ?? 20,
    width: opts.rect?.width ?? 120,
    height: opts.rect?.height ?? 40,
    top: opts.rect?.top ?? 20,
    right: opts.rect?.right ?? 130,
    bottom: opts.rect?.bottom ?? 60,
    left: opts.rect?.left ?? 10,
  };

  const el: Record<string, unknown> = {
    tagName: opts.tagName.toUpperCase(),
    ownerDocument: opts.ownerDocument ?? null,
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    getBoundingClientRect() {
      return rect;
    },
  };

  if (opts.fiber) {
    el[opts.fiberKey ?? "__reactFiber$test123"] = opts.fiber;
  }

  return el as unknown as Element;
}

function createMockDocument(elements: Element[]): Document {
  const doc = {
    querySelectorAll(selector: string) {
      if (selector === `[${PEV_LOC_ATTR}]`) {
        return elements.filter((el) => el.getAttribute(PEV_LOC_ATTR) !== null);
      }
      return [];
    },
  } as unknown as Document;

  for (const el of elements) {
    (el as unknown as { ownerDocument: Document }).ownerDocument = doc;
  }

  return doc;
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>)["__REACT_DEVTOOLS_GLOBAL_HOOK__"];
});

describe("@pev/adapter-react/runtime (browser-safe React 18/19 locator)", () => {
  it("keeps src/runtime.ts 100% browser-safe with zero Node built-ins or AST/MagicString imports", () => {
    const runtimeSource = readFileSync(
      resolve(process.cwd(), "src/runtime.ts"),
      "utf8"
    );
    expect(runtimeSource).not.toMatch(/from\s+["']node:/);
    expect(runtimeSource).not.toMatch(/from\s+["']oxc-parser["']/);
    expect(runtimeSource).not.toMatch(/from\s+["']magic-string["']/);
    expect(runtimeSource).not.toMatch(/from\s+["']@pev\/core["']/);
    // Only browser-safe @pev/core/loc and @pev/protocol types allowed
    expect(runtimeSource).toContain('from "@pev/core/loc"');
    expect(runtimeSource).not.toMatch(/\._debugSource\b|\["_debugSource"\]/);

    // Also verify compiled dist/runtime.js has zero Node/oxc/magic-string imports or _debugSource accesses
    const compiledRuntime = readFileSync(
      resolve(process.cwd(), "dist/runtime.js"),
      "utf8"
    );
    expect(compiledRuntime).not.toMatch(/from\s+["']node:/);
    expect(compiledRuntime).not.toContain("oxc-parser");
    expect(compiledRuntime).not.toContain("magic-string");
    expect(compiledRuntime).not.toMatch(/\._debugSource\b|\["_debugSource"\]/);
  });

  it("sanitizes propsShape to key -> type name ONLY and NEVER leaks sensitive prop values", () => {
    const react19Child = {
      $$typeof: Symbol.for("react.transitional.element"),
      type: "span",
      props: { children: "super-secret-child-text" },
    };
    const react18Child = {
      $$typeof: Symbol.for("react.element"),
      type: "em",
      props: { children: "another-secret" },
    };

    const sensitiveProps = {
      apiKey: "sk-live-secret-99999",
      email: "alice@example.com",
      password: "correct-horse-battery-staple",
      authToken: "eyJhbGciOiJIUzI1NiJ9.payload.sig",
      userId: 42,
      isAdmin: true,
      onSubmit: () => "secret-callback",
      tags: ["top-secret-tag"],
      profile: { ssn: "123-45-6789" },
      empty: null,
      missing: undefined,
      sym: Symbol("secret-sym"),
      big: 9007199254740993n,
      children: react19Child,
      icon: react18Child,
      [PEV_LOC_ATTR]: "v1:should-be-omitted",
    };

    const shape = sanitizePropsShape(sensitiveProps);

    expect(shape).toEqual({
      apiKey: "string",
      email: "string",
      password: "string",
      authToken: "string",
      userId: "number",
      isAdmin: "boolean",
      onSubmit: "function",
      tags: "array",
      profile: "object",
      empty: "null",
      missing: "undefined",
      sym: "symbol",
      big: "bigint",
      children: "react_element",
      icon: "react_element",
    });

    const serialized = JSON.stringify(shape);
    expect(serialized).not.toContain("sk-live");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("correct-horse");
    expect(serialized).not.toContain("eyJhbG");
    expect(serialized).not.toContain("123-45-6789");
    expect(serialized).not.toContain("top-secret-tag");
    expect(serialized).not.toContain("super-secret");
    expect(serialized).not.toContain(PEV_LOC_ATTR);
  });

  it("extracts ownerChain from simulated React 18 fibers (_debugOwner with function, memo, forwardRef, class; skipping host tags)", () => {
    function App() {
      return null;
    }
    class ProductPage {}
    function CardInner() {
      return null;
    }
    const MemoCard = {
      $$typeof: Symbol.for("react.memo"),
      type: CardInner,
    };
    function ButtonRender() {
      return null;
    }
    const ForwardedButton = {
      $$typeof: Symbol.for("react.forward_ref"),
      displayName: "PrimaryButton",
      render: ButtonRender,
    };

    const appFiber: ReactFiberLike = { type: App, _debugOwner: null };
    const pageFiber: ReactFiberLike = {
      type: ProductPage,
      _debugOwner: appFiber,
    };
    const memoFiber: ReactFiberLike = {
      type: MemoCard,
      _debugOwner: pageFiber,
    };
    const buttonCompFiber: ReactFiberLike = {
      type: ForwardedButton,
      _debugOwner: memoFiber,
    };
    const hostSpanFiber: ReactFiberLike = {
      type: "span",
      _debugOwner: buttonCompFiber,
    };
    const hostButtonFiber: ReactFiberLike = {
      type: "button",
      _debugOwner: hostSpanFiber,
    };

    const el = createMockElement({
      tagName: "button",
      fiberKey: "__reactFiber$react18xyz",
      fiber: hostButtonFiber,
    });

    const resolvedFiber = getReactFiberFromElement(el);
    expect(resolvedFiber).toBe(hostButtonFiber);

    const chain = extractReactOwnerChain(resolvedFiber!);
    expect(chain.map((f) => f.component)).toEqual([
      "PrimaryButton",
      "CardInner",
      "ProductPage",
      "App",
    ]);
  });

  it("extracts ownerChain + file hints from simulated React 19 fibers (_debugOwner + _debugStack, NO _debugSource)", () => {
    function CheckoutForm() {
      return null;
    }
    function AppShell() {
      return null;
    }

    const appFiber: ReactFiberLike = {
      type: AppShell,
      _debugOwner: null,
      _debugStack: {
        stack: [
          "Error: react-stack-top-frame",
          "    at exports.jsxDEV (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js:44:10)",
          "    at AppShell (http://localhost:5173/src/App.tsx?t=170000:19:5)",
        ].join("\n"),
      },
    };

    const checkoutFiber: ReactFiberLike = {
      type: CheckoutForm,
      _debugOwner: appFiber,
      _debugStack: {
        stack: [
          "Error: react-stack-top-frame",
          "    at jsxDEV (http://localhost:5173/node_modules/react/jsx-dev-runtime.js:12:3)",
          "    at CheckoutForm (http://localhost:5173/src/components/CheckoutForm.tsx:42:11)",
        ].join("\n"),
      },
    };

    const hostFiber: ReactFiberLike = {
      type: "button",
      _debugOwner: checkoutFiber,
    };

    const chain = extractReactOwnerChain(hostFiber);
    expect(chain).toEqual([
      { component: "CheckoutForm", file: "src/components/CheckoutForm.tsx" },
      { component: "AppShell", file: "src/App.tsx" },
    ]);

    // Also supports Firefox/Safari stack format
    const ffFiber: ReactFiberLike = {
      type: "div",
      _debugOwner: {
        type: CheckoutForm,
        _debugStack: {
          stack: "CheckoutForm@http://localhost:5173/src/pages/Pay.tsx:10:4\n",
        },
      },
    };
    expect(extractReactOwnerChain(ffFiber)).toEqual([
      { component: "CheckoutForm", file: "src/pages/Pay.tsx" },
    ]);
  });

  it("falls back to .return chain when _debugOwner is missing and resolves fibers via DevTools hook", () => {
    function Layout() {
      return null;
    }
    function Sidebar() {
      return null;
    }

    const layoutFiber: ReactFiberLike = { type: Layout, return: null };
    const sidebarFiber: ReactFiberLike = {
      type: Sidebar,
      return: layoutFiber,
    };
    const hostDivFiber: ReactFiberLike = {
      type: "div",
      return: sidebarFiber,
    };

    const el = createMockElement({ tagName: "div" });

    // Simulate DevTools global hook renderer lookup
    (globalThis as Record<string, unknown>)["__REACT_DEVTOOLS_GLOBAL_HOOK__"] = {
      renderers: new Map([
        [
          1,
          {
            findFiberByHostInstance: (target: Element) =>
              target === el ? hostDivFiber : null,
          },
        ],
      ]),
    };

    const resolved = getReactFiberFromElement(el);
    expect(resolved).toBe(hostDivFiber);
    expect(extractReactOwnerChain(resolved!).map((f) => f.component)).toEqual([
      "Sidebar",
      "Layout",
    ]);
  });

  it("inspectReactDomElement decodes data-pev-loc, counts observedInstances across ownerDocument, and sanitizes propsShape", () => {
    const source = [
      "export function ProductList({ items }: { items: string[] }) {",
      "  return (",
      "    <ul>",
      '      {items.map((item) => <li key={item} className="py-2">{item}</li>)}',
      "    </ul>",
      "  );",
      "}",
    ].join("\n");

    const inst = instrumentReactSource(source, { file: "src/ProductList.tsx" });
    const liAnchor = inst.anchors.find((a) =>
      source.slice(a.range[0], a.range[1]).startsWith("<li")
    )!;
    const encodedLoc = encodePevLoc(anchorToPevLoc(liAnchor));

    function ProductList() {
      return null;
    }
    const ownerFiber: ReactFiberLike = {
      type: ProductList,
      _debugStack: {
        stack: "    at ProductList (http://localhost:5173/src/ProductList.tsx:4:28)",
      },
      memoizedProps: {
        apiKey: "sk-live-secret",
        email: "a@b.com",
      },
    };
    const hostFiber: ReactFiberLike = {
      type: "li",
      _debugOwner: ownerFiber,
      memoizedProps: {
        className: "py-2",
        apiKey: "sk-live-secret",
        email: "a@b.com",
        [PEV_LOC_ATTR]: encodedLoc,
      },
    };

    const li1 = createMockElement({
      tagName: "li",
      attributes: { [PEV_LOC_ATTR]: encodedLoc },
      fiber: hostFiber,
      rect: { x: 0, y: 0, width: 200, height: 32, top: 0, right: 200, bottom: 32, left: 0 },
    });
    const li2 = createMockElement({
      tagName: "li",
      attributes: { [PEV_LOC_ATTR]: encodedLoc },
    });
    const li3 = createMockElement({
      tagName: "li",
      attributes: { [PEV_LOC_ATTR]: encodedLoc },
    });
    createMockDocument([li1, li2, li3]);

    const result = inspectReactDomElement(li2, {
      tabId: "tab-1",
      documentId: "doc-1",
    });

    expect(result.anchor).toEqual(liAnchor);
    expect(result.observedInstances).toBe(3);
    expect(result.instance.sourceId).toBe(liAnchor.sourceId);
    expect(result.instance.tabId).toBe("tab-1");
    expect(result.instance.documentId).toBe("doc-1");

    const inspected1 = inspectReactDomElement(li1, {
      tabId: "tab-1",
      documentId: "doc-1",
    });
    expect(inspected1.instance.ownerChain).toEqual([
      { component: "ProductList", file: "src/ProductList.tsx" },
    ]);
    expect(inspected1.instance.propsShape).toEqual({
      className: "string",
      apiKey: "string",
      email: "string",
    });
    expect(JSON.stringify(inspected1.instance.propsShape)).not.toContain("sk-live-secret");
    expect(JSON.stringify(inspected1.instance.propsShape)).not.toContain("a@b.com");
    expect(inspected1.instance.rect.width).toBe(200);
  });

  it("falls back to owner_stack anchor when data-pev-loc is absent, and core refuses fast-path writes", async () => {
    function ThirdPartyModal() {
      return null;
    }

    const hostFiber: ReactFiberLike = {
      type: "div",
      _debugOwner: {
        type: ThirdPartyModal,
        _debugStack: {
          stack: "    at ThirdPartyModal (http://localhost:5173/src/Modal.tsx:15:10)",
        },
        memoizedProps: {
          apiKey: "sk-live-secret",
          email: "a@b.com",
        },
      },
    };

    const el = createMockElement({
      tagName: "div",
      fiber: hostFiber,
    });
    createMockDocument([el]);

    const inspected = inspectReactDomElement(el, {
      tabId: "tab-1",
      documentId: "doc-2",
    });

    expect(inspected.anchor).not.toBeNull();
    expect(inspected.anchor?.confidence).toBe("owner_stack");
    expect(inspected.anchor?.file).toBe("src/Modal.tsx");
    expect(inspected.observedInstances).toBe(1);
    expect(inspected.instance.ownerChain).toEqual([
      { component: "ThirdPartyModal", file: "src/Modal.tsx" },
    ]);
    expect(inspected.instance.propsShape).toEqual({
      apiKey: "string",
      email: "string",
    });

    // Core planner MUST refuse fast-path writes on owner_stack anchors!
    const fs = new InMemoryFileSystemPort("/repo", {
      "src/Modal.tsx": 'export const ThirdPartyModal = () => <div className="p-4">Hi</div>;',
    });
    const planRes = await createEditPlan(
      {
        changeId: "chg-low-conf",
        anchor: inspected.anchor!,
        observedInstances: 1,
        staticReferrers: null,
        payload: { operation: "replace_class_token", nextToken: "p-6" },
      },
      { fs, locator: new ReactAstLocator() }
    );
    expect(planRes.ok).toBe(false);
    if (!planRes.ok) {
      expect(planRes.code).toBe("LOW_CONFIDENCE_ANCHOR");
      expect(planRes.handoffToAgentRecommended).toBe(true);
    }

    // Bare element without data-pev-loc and without React fiber
    const bareEl = createMockElement({ tagName: "span" });
    const bareResult = inspectReactDomElement(bareEl, {
      tabId: "tab-1",
      documentId: "doc-2",
    });
    expect(bareResult.anchor).toBeNull();
    expect(bareResult.observedInstances).toBe(0);
    expect(bareResult.instance.ownerChain).toEqual([]);
  });

  it("handles cyclic fibers, legacy __reactInternalInstance$ keys, and throwing prop getters safely", () => {
    function CyclicComp() {
      return null;
    }
    const f1: ReactFiberLike = { type: CyclicComp };
    const f2: ReactFiberLike = { type: "div", _debugOwner: f1 };
    f1._debugOwner = f2; // deliberate cycle

    const legacyEl = createMockElement({
      tagName: "div",
      fiberKey: "__reactInternalInstance$legacy",
      fiber: f2,
    });

    const found = getReactFiberFromElement(legacyEl);
    expect(found).toBe(f2);
    expect(extractReactOwnerChain(found!).map((f) => f.component)).toEqual([
      "CyclicComp",
    ]);

    const trickyProps: Record<string, unknown> = { ok: "value" };
    Object.defineProperty(trickyProps, "explosive", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(sanitizePropsShape(trickyProps)).toEqual({
      ok: "string",
      explosive: "object",
    });
  });
});
