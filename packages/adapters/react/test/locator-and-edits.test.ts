import { describe, expect, it } from "vitest";
import type { EditOperationPayload, SourceAnchor } from "@pev/protocol";
import {
  EditTransactionEngine,
  InMemoryFileSystemPort,
  InMemoryJournalStore,
  createEditPlan,
} from "@pev/core";
import {
  ReactAstLocator,
  analyzeReactNodeCapability,
  createReactSyntaxValidator,
  instrumentReactSource,
} from "../src/index.js";

function setupFixture(file: string, content: string) {
  const instrumented = instrumentReactSource(content, { file });
  const fs = new InMemoryFileSystemPort("/repo", { [file]: content });
  const journal = new InMemoryJournalStore();
  const locator = new ReactAstLocator();
  const syntaxValidator = createReactSyntaxValidator();
  const engine = new EditTransactionEngine({ fs, journal, syntaxValidator });

  const findAnchor = (substring: string): SourceAnchor => {
    const matches = instrumented.anchors.filter((a) =>
      content.slice(a.range[0], a.range[1]).includes(substring)
    );
    if (matches.length === 0) {
      throw new Error(`Anchor containing ${JSON.stringify(substring)} not found`);
    }
    // Select the innermost (narrowest) JSX element containing `substring`
    matches.sort(
      (a, b) => a.range[1] - a.range[0] - (b.range[1] - b.range[0])
    );
    return matches[0]!;
  };

  return { instrumented, fs, journal, locator, engine, findAnchor };
}

async function planAndApply(
  fixture: ReturnType<typeof setupFixture>,
  anchor: SourceAnchor,
  payload: EditOperationPayload,
  opts?: { changeId?: string; observedInstances?: number; confirmSharedSource?: boolean }
) {
  const planRes = await createEditPlan(
    {
      changeId: opts?.changeId ?? "chg-1",
      anchor,
      observedInstances: opts?.observedInstances ?? 1,
      staticReferrers: 0,
      confirmSharedSource: opts?.confirmSharedSource,
      payload,
    },
    { fs: fixture.fs, locator: fixture.locator }
  );
  if (!planRes.ok) {
    return { planRes, applyRes: null, nextContent: null };
  }
  const applyRes = await fixture.engine.apply(planRes.plan);
  const nextContent = await fixture.fs.readFile(anchor.file);
  return { planRes, applyRes, nextContent };
}

describe("ReactAstLocator + @pev/core end-to-end editing", () => {
  describe("replace_class_token — static forms & zero outer byte changes", () => {
    it("replaces a static Tailwind token preserving CJK, Emoji, comments, and CRLF verbatim, then undoes cleanly", async () => {
      const original = [
        "// 中文注释 🚀 — 保留 CRLF 和所有无关字节",
        "export function ProductCard() {",
        '  return <button className="px-4 py-2 bg-blue-500">立即购买 🛒</button>;',
        "}",
        "",
      ].join("\r\n");

      const fixture = setupFixture("src/ProductCard.tsx", original);
      const anchor = fixture.findAnchor("<button");

      const { planRes, applyRes, nextContent } = await planAndApply(
        fixture,
        anchor,
        {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-6",
        }
      );

      expect(planRes.ok).toBe(true);
      if (!planRes.ok) return;

      // Sub-target range MUST be strictly the className literal inner content, NOT the full JSXElement
      expect(planRes.plan.expectedText).toBe("px-4 py-2 bg-blue-500");
      expect(planRes.plan.replacement).toBe("px-6 py-2 bg-blue-500");
      expect(planRes.plan.targetRange[0]).toBeGreaterThan(anchor.range[0]);
      expect(planRes.plan.targetRange[1]).toBeLessThan(anchor.range[1]);

      expect(applyRes?.ok).toBe(true);
      const expected = original.replace(
        'className="px-4 py-2 bg-blue-500"',
        'className="px-6 py-2 bg-blue-500"'
      );
      expect(nextContent).toBe(expected);

      // L1 Undo restores exact original bytes including CRLF, CJK, and Emoji
      const undoRes = await fixture.engine.undo("chg-1");
      expect(undoRes.ok).toBe(true);
      expect(await fixture.fs.readFile("src/ProductCard.tsx")).toBe(original);
    });

    it("supports static zero-expression template literals and missing className insertion", async () => {
      const original = [
        "export function Box() {",
        "  return (",
        "    <div>",
        "      <section className={`px-4 py-2`}>Body</section>",
        "      <span>Bare</span>",
        '      <input type="text" />',
        "    </div>",
        "  );",
        "}",
      ].join("\n");

      const fixture = setupFixture("src/Box.tsx", original);

      // 1. Static template literal
      const sectionAnchor = fixture.findAnchor("<section");
      const r1 = await planAndApply(
        fixture,
        sectionAnchor,
        {
          operation: "replace_class_token",
          previousToken: "py-2",
          nextToken: "py-4",
        },
        { changeId: "chg-tpl" }
      );
      expect(r1.planRes.ok).toBe(true);
      expect(r1.applyRes?.ok).toBe(true);
      expect(r1.nextContent).toContain("<section className={`px-4 py-4`}>Body</section>");

      // 2. Missing className on non-self-closing element (relocates cleanly after r1!)
      const spanAnchor = fixture.findAnchor("<span>Bare</span>");
      const r2 = await planAndApply(
        fixture,
        spanAnchor,
        {
          operation: "replace_class_token",
          nextToken: "font-semibold",
        },
        { changeId: "chg-span" }
      );
      expect(r2.planRes.ok).toBe(true);
      expect(r2.applyRes?.ok).toBe(true);
      expect(r2.nextContent).toContain('<span className="font-semibold">Bare</span>');

      // 3. Missing className on self-closing element
      const inputAnchor = fixture.findAnchor('<input type="text" />');
      const r3 = await planAndApply(
        fixture,
        inputAnchor,
        {
          operation: "replace_class_token",
          nextToken: "border",
        },
        { changeId: "chg-input" }
      );
      expect(r3.planRes.ok).toBe(true);
      expect(r3.applyRes?.ok).toBe(true);
      expect(r3.nextContent).toContain('<input type="text" className="border" />');
    });

    it('supports provably-simple static array join className={["px-4", "py-2"].join(" ")} replacing ONLY the matching literal', async () => {
      const original = [
        "export function Pill() {",
        '  return <div className={["px-4", "py-2", "rounded-full"].join(" ")}>Tag</div>;',
        "}",
      ].join("\n");

      const fixture = setupFixture("src/Pill.tsx", original);
      const anchor = fixture.findAnchor("<div");

      // Replace existing token inside its specific array string literal
      const r1 = await planAndApply(
        fixture,
        anchor,
        {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-8",
        },
        { changeId: "chg-arr-1" }
      );
      expect(r1.planRes.ok).toBe(true);
      if (r1.planRes.ok) {
        expect(r1.planRes.plan.expectedText).toBe("px-4");
        expect(r1.planRes.plan.replacement).toBe("px-8");
      }
      expect(r1.applyRes?.ok).toBe(true);
      expect(r1.nextContent).toBe(
        original.replace('"px-4"', '"px-8"')
      );

      // Append new token into the array literal
      const fixture2 = setupFixture("src/Pill.tsx", original);
      const anchor2 = fixture2.findAnchor("<div");
      const r2 = await planAndApply(
        fixture2,
        anchor2,
        {
          operation: "replace_class_token",
          nextToken: "bg-slate-100",
        },
        { changeId: "chg-arr-2" }
      );
      expect(r2.planRes.ok).toBe(true);
      expect(r2.applyRes?.ok).toBe(true);
      expect(r2.nextContent).toContain(
        'className={["px-4", "py-2", "rounded-full", "bg-slate-100"].join(" ")}'
      );
    });
  });

  describe("replace_class_token — strict Tailwind responsive breakpoint discipline", () => {
    const responsiveSource = [
      "export function Hero() {",
      '  return <div className="px-4 py-2 md:px-8 lg:px-12">Hero</div>;',
      "}",
    ].join("\n");

    it("returns RESPONSIVE_INTENT_REQUIRED when responsive classes or prefixes are involved without responsiveIntent", async () => {
      const fixture = setupFixture("src/Hero.tsx", responsiveSource);
      const anchor = fixture.findAnchor("<div");

      // Case 1: existing className has md:px-8 (same family `px`), editing base px-4 without responsiveIntent
      const res1 = await planAndApply(fixture, anchor, {
        operation: "replace_class_token",
        previousToken: "px-4",
        nextToken: "px-6",
      });
      expect(res1.planRes.ok).toBe(false);
      if (!res1.planRes.ok) {
        expect(res1.planRes.code).toBe("RESPONSIVE_INTENT_REQUIRED");
        expect(res1.planRes.handoffToAgentRecommended).toBe(false);
      }

      // Case 2: nextToken has a responsive prefix without responsiveIntent
      const res2 = await planAndApply(fixture, anchor, {
        operation: "replace_class_token",
        nextToken: "xl:py-6",
      });
      expect(res2.planRes.ok).toBe(false);
      if (!res2.planRes.ok) {
        expect(res2.planRes.code).toBe("RESPONSIVE_INTENT_REQUIRED");
      }

      // Case 3: previousToken has a responsive prefix without responsiveIntent
      const res3 = await planAndApply(fixture, anchor, {
        operation: "replace_class_token",
        previousToken: "md:px-8",
        nextToken: "md:px-10",
      });
      expect(res3.planRes.ok).toBe(false);
      if (!res3.planRes.ok) {
        expect(res3.planRes.code).toBe("RESPONSIVE_INTENT_REQUIRED");
      }

      // Case 4: breakpointPrefix provided without responsiveIntent
      const res4 = await planAndApply(fixture, anchor, {
        operation: "replace_class_token",
        nextToken: "py-4",
        breakpointPrefix: "md",
      });
      expect(res4.planRes.ok).toBe(false);
      if (!res4.planRes.ok) {
        expect(res4.planRes.code).toBe("RESPONSIVE_INTENT_REQUIRED");
      }
    });

    it("handles responsiveIntent='base' without touching breakpoint-prefixed tokens and rejects prefixed nextToken", async () => {
      const fixture = setupFixture("src/Hero.tsx", responsiveSource);
      const anchor = fixture.findAnchor("<div");

      const okRes = await planAndApply(fixture, anchor, {
        operation: "replace_class_token",
        previousToken: "px-4",
        nextToken: "px-6",
        responsiveIntent: "base",
      });
      expect(okRes.planRes.ok).toBe(true);
      expect(okRes.applyRes?.ok).toBe(true);
      expect(okRes.nextContent).toContain(
        'className="px-6 py-2 md:px-8 lg:px-12"'
      );

      // Reject breakpoint-prefixed nextToken in base intent
      const fixture2 = setupFixture("src/Hero.tsx", responsiveSource);
      const badRes = await planAndApply(
        fixture2,
        fixture2.findAnchor("<div"),
        {
          operation: "replace_class_token",
          nextToken: "md:px-6",
          responsiveIntent: "base",
        }
      );
      expect(badRes.planRes.ok).toBe(false);
      if (!badRes.planRes.ok) {
        expect(badRes.planRes.code).toBe("UNSUPPORTED_OPERATION");
      }
    });

    it("handles responsiveIntent='active_breakpoint' targeting only the specified breakpoint", async () => {
      const fixture = setupFixture("src/Hero.tsx", responsiveSource);
      const anchor = fixture.findAnchor("<div");

      const res = await planAndApply(fixture, anchor, {
        operation: "replace_class_token",
        previousToken: "md:px-8",
        nextToken: "px-10",
        responsiveIntent: "active_breakpoint",
        breakpointPrefix: "md",
      });

      expect(res.planRes.ok).toBe(true);
      expect(res.applyRes?.ok).toBe(true);
      expect(res.nextContent).toContain(
        'className="px-4 py-2 md:px-10 lg:px-12"'
      );
    });

    it("handles responsiveIntent='add_breakpoint_override' preserving existing base classes", async () => {
      const baseOnly = [
        "export function Card() {",
        '  return <div className="px-4 py-2">Card</div>;',
        "}",
      ].join("\n");

      const fixture = setupFixture("src/Card.tsx", baseOnly);
      const anchor = fixture.findAnchor("<div");

      const res = await planAndApply(fixture, anchor, {
        operation: "replace_class_token",
        previousToken: "px-4",
        nextToken: "px-8",
        responsiveIntent: "add_breakpoint_override",
        breakpointPrefix: "md",
      });

      expect(res.planRes.ok).toBe(true);
      expect(res.applyRes?.ok).toBe(true);
      expect(res.nextContent).toContain('className="px-4 py-2 md:px-8"');

      // Adding a 2xl override when md already exists replaces md only if targeting md, or adds 2xl
      const fixture2 = setupFixture("src/Hero.tsx", responsiveSource);
      const res2 = await planAndApply(fixture2, fixture2.findAnchor("<div"), {
        operation: "replace_class_token",
        nextToken: "px-16",
        responsiveIntent: "add_breakpoint_override",
        breakpointPrefix: "2xl",
      });
      expect(res2.planRes.ok).toBe(true);
      expect(res2.nextContent).toContain(
        'className="px-4 py-2 md:px-8 lg:px-12 2xl:px-16"'
      );
    });

    it("rejects custom/unsupported Tailwind modifiers and malformed tokens with UNSUPPORTED_OPERATION", async () => {
      const simple = 'export const A = () => <div className="px-4">Hi</div>;';
      const invalidTokens = [
        "",
        "px-4 py-2",
        'px-4"',
        "px-${x}",
        "custom:px-4",
        "3xl:px-4",
        "max-md:px-4",
        "[&>span]:px-4",
        "sm:md:px-4",
      ];

      for (const badToken of invalidTokens) {
        const fixture = setupFixture("src/A.tsx", simple);
        const res = await planAndApply(fixture, fixture.findAnchor("<div"), {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: badToken,
        });
        expect(res.planRes.ok, `Expected "${badToken}" to be rejected`).toBe(false);
        if (!res.planRes.ok) {
          expect(res.planRes.code).toBe("UNSUPPORTED_OPERATION");
        }
      }
    });
  });

  describe("replace_class_token — strict rejection of dynamic expressions and spread props", () => {
    const dynamicCases: Array<[string, string]> = [
      ["cn() helper call", 'export const A = () => <div className={cn("px-4", "py-2")}>A</div>;'],
      ["cva() variant call", 'export const A = () => <div className={buttonVariants({ size: "sm" })}>A</div>;'],
      ["twMerge() call", 'export const A = () => <div className={twMerge("px-4", "px-6")}>A</div>;'],
      ["clsx() conditional call", 'export const A = ({ ok }: any) => <div className={clsx("px-4", ok && "bg-red-500")}>A</div>;'],
      ["ternary expression", 'export const A = ({ ok }: any) => <div className={ok ? "px-4" : "px-6"}>A</div>;'],
      ["props.className", "export const A = (props: any) => <div className={props.className}>A</div>;"],
      ["identifier className", "export const A = ({ className }: any) => <div className={className}>A</div>;"],
      ["interpolated template literal", "export const A = ({ extra }: any) => <div className={`px-4 ${extra}`}>A</div>;"],
      ["dynamic array join", 'export const A = ({ ok }: any) => <div className={["px-4", ok ? "py-2" : "py-4"].join(" ")}>A</div>;'],
      ["JSX spread props", 'export const A = (props: any) => <div {...props} className="px-4">A</div>;'],
    ];

    for (const [label, code] of dynamicCases) {
      it(`rejects ${label} with DYNAMIC_EXPRESSION and recommends Agent handoff`, async () => {
        const fixture = setupFixture("src/Dyn.tsx", code);
        const anchor = fixture.findAnchor("<div");
        const { planRes } = await planAndApply(fixture, anchor, {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-8",
        });

        expect(planRes.ok).toBe(false);
        if (!planRes.ok) {
          expect(planRes.code).toBe("DYNAMIC_EXPRESSION");
          expect(planRes.handoffToAgentRecommended).toBe(true);
        }
      });
    }
  });

  describe("replace_style_property", () => {
    it("updates existing string/number style properties replacing ONLY the value range", async () => {
      const original = [
        "export function Badge() {",
        "  return <span style={{ color: 'red', fontSize: 14, marginTop: -4 }}>New</span>;",
        "}",
      ].join("\n");

      const fixture = setupFixture("src/Badge.tsx", original);
      const anchor = fixture.findAnchor("<span");

      // Update string property (preserves single quote style)
      const r1 = await planAndApply(
        fixture,
        anchor,
        {
          operation: "replace_style_property",
          property: "color",
          nextValue: "blue",
        },
        { changeId: "chg-s1" }
      );
      expect(r1.planRes.ok).toBe(true);
      if (r1.planRes.ok) {
        expect(r1.planRes.plan.expectedText).toBe("'red'");
        expect(r1.planRes.plan.replacement).toBe("'blue'");
      }
      expect(r1.applyRes?.ok).toBe(true);
      expect(r1.nextContent).toContain("style={{ color: 'blue', fontSize: 14, marginTop: -4 }}");

      // Update numeric property including unary minus (-4 -> 8)
      const r2 = await planAndApply(
        fixture,
        anchor,
        {
          operation: "replace_style_property",
          property: "marginTop",
          nextValue: 8,
        },
        { changeId: "chg-s2" }
      );
      expect(r2.planRes.ok).toBe(true);
      expect(r2.applyRes?.ok).toBe(true);
      expect(r2.nextContent).toContain("style={{ color: 'blue', fontSize: 14, marginTop: 8 }}");
    });

    it("inserts new style properties into empty, single-line, multi-line CRLF, and missing style attributes", async () => {
      const original = [
        "export function Styles() {",
        "  return (",
        "    <div>",
        "      <p style={{}}>Empty</p>",
        '      <span style={{ color: "red" }}>Single</span>',
        "      <section",
        "        style={{",
        '          color: "green",',
        "        }}",
        "      >Multi</section>",
        "      <button>NoStyle</button>",
        "    </div>",
        "  );",
        "}",
      ].join("\r\n");

      const fixture = setupFixture("src/Styles.tsx", original);

      // 1. Empty style={{}}
      const r1 = await planAndApply(
        fixture,
        fixture.findAnchor("<p style={{}}"),
        { operation: "replace_style_property", property: "opacity", nextValue: 0.5 },
        { changeId: "s-empty" }
      );
      expect(r1.planRes.ok).toBe(true);
      expect(r1.applyRes?.ok).toBe(true);
      expect(r1.nextContent).toContain("<p style={{ opacity: 0.5 }}>Empty</p>");

      // 2. Single-line style={{ color: "red" }}
      const r2 = await planAndApply(
        fixture,
        fixture.findAnchor("Single"),
        { operation: "replace_style_property", property: "fontWeight", nextValue: 700 },
        { changeId: "s-single" }
      );
      expect(r2.planRes.ok).toBe(true);
      expect(r2.applyRes?.ok).toBe(true);
      expect(r2.nextContent).toContain('<span style={{ color: "red", fontWeight: 700 }}>Single</span>');

      // 3. Multi-line style with trailing comma + CRLF
      const r3 = await planAndApply(
        fixture,
        fixture.findAnchor("Multi"),
        { operation: "replace_style_property", property: "padding", nextValue: "12px" },
        { changeId: "s-multi" }
      );
      expect(r3.planRes.ok).toBe(true);
      expect(r3.applyRes?.ok).toBe(true);
      expect(r3.nextContent).toContain(
        '          color: "green",\r\n          padding: "12px",'
      );

      // 4. Missing style attribute
      const r4 = await planAndApply(
        fixture,
        fixture.findAnchor("<button>NoStyle</button>"),
        { operation: "replace_style_property", property: "backgroundColor", nextValue: "#111" },
        { changeId: "s-missing" }
      );
      expect(r4.planRes.ok).toBe(true);
      expect(r4.applyRes?.ok).toBe(true);
      expect(r4.nextContent).toContain('<button style={{ backgroundColor: "#111" }}>NoStyle</button>');
    });

    it("rejects dynamic style expressions, style spreads, and JSX spread props", async () => {
      const cases = [
        "export const A = ({ s }: any) => <div style={s}>A</div>;",
        'export const A = ({ s }: any) => <div style={{ ...s, color: "red" }}>A</div>;',
        "export const A = ({ c }: any) => <div style={{ color: c }}>A</div>;",
        "export const A = ({ color }: any) => <div style={{ color }}>A</div>;",
        'export const A = (p: any) => <div {...p} style={{ color: "red" }}>A</div>;',
      ];

      for (const code of cases) {
        const fixture = setupFixture("src/DynStyle.tsx", code);
        const { planRes } = await planAndApply(fixture, fixture.findAnchor("<div"), {
          operation: "replace_style_property",
          property: "color",
          nextValue: "blue",
        });
        expect(planRes.ok).toBe(false);
        if (!planRes.ok) {
          expect(planRes.code).toBe("DYNAMIC_EXPRESSION");
        }
      }

      // Invalid style property name or non-finite numeric value -> UNSUPPORTED_OPERATION
      const validFixture = setupFixture(
        "src/StyleVal.tsx",
        'export const A = () => <div style={{ color: "red" }}>A</div>;'
      );
      const badProp = await planAndApply(
        validFixture,
        validFixture.findAnchor("<div"),
        {
          operation: "replace_style_property",
          property: "color; alert(1)",
          nextValue: "blue",
        }
      );
      expect(badProp.planRes.ok).toBe(false);
      if (!badProp.planRes.ok) {
        expect(badProp.planRes.code).toBe("UNSUPPORTED_OPERATION");
      }

      const badNum = await planAndApply(
        validFixture,
        validFixture.findAnchor("<div"),
        {
          operation: "replace_style_property",
          property: "opacity",
          nextValue: Number.NaN,
        }
      );
      expect(badNum.planRes.ok).toBe(false);
      if (!badNum.planRes.ok) {
        expect(badNum.planRes.code).toBe("UNSUPPORTED_OPERATION");
      }

      // CSS custom property (--brand-color) is supported with quoted key
      const cssVarRes = await planAndApply(
        validFixture,
        validFixture.findAnchor("<div"),
        {
          operation: "replace_style_property",
          property: "--brand-color",
          nextValue: "#00ff88",
        }
      );
      expect(cssVarRes.planRes.ok).toBe(true);
      expect(cssVarRes.applyRes?.ok).toBe(true);
      expect(cssVarRes.nextContent).toContain(
        'style={{ color: "red", "--brand-color": "#00ff88" }}'
      );
    });
  });

  describe("replace_text", () => {
    it("replaces static text, escapes JSX special characters (<, >, {, }, &), and preserves multi-line indentation", async () => {
      const original = [
        "export function Copy() {",
        "  return (",
        "    <div>",
        "      <p>",
        "        Original copy",
        "      </p>",
        "      <span></span>",
        "    </div>",
        "  );",
        "}",
      ].join("\r\n");

      const fixture = setupFixture("src/Copy.tsx", original);

      // 1. Multi-line text with JSX escaping
      const r1 = await planAndApply(
        fixture,
        fixture.findAnchor("Original copy"),
        {
          operation: "replace_text",
          nextText: "Price < 10 & {ok} > 0 🚀",
        },
        { changeId: "txt-1" }
      );

      expect(r1.planRes.ok).toBe(true);
      if (r1.planRes.ok) {
        expect(r1.planRes.plan.expectedText).toBe("Original copy");
        expect(r1.planRes.plan.replacement).toBe(
          "Price &lt; 10 &amp; &#123;ok&#125; &gt; 0 🚀"
        );
      }
      expect(r1.applyRes?.ok).toBe(true);
      expect(r1.nextContent).toContain(
        "      <p>\r\n        Price &lt; 10 &amp; &#123;ok&#125; &gt; 0 🚀\r\n      </p>"
      );

      // 2. Empty element <span></span>
      const r2 = await planAndApply(
        fixture,
        fixture.findAnchor("<span></span>"),
        {
          operation: "replace_text",
          nextText: "Filled",
        },
        { changeId: "txt-2" }
      );
      expect(r2.planRes.ok).toBe(true);
      expect(r2.applyRes?.ok).toBe(true);
      expect(r2.nextContent).toContain("<span>Filled</span>");

      // 3. Disabling escapeJsxText with broken JSX characters is caught by post-edit syntax validator (disk untouched!)
      const badTextSource = "export const A = () => <span>ok</span>;";
      const badTextFixture = setupFixture("src/BadText.tsx", badTextSource);
      const r3 = await planAndApply(
        badTextFixture,
        badTextFixture.findAnchor("<span>ok</span>"),
        {
          operation: "replace_text",
          nextText: "1 < 2 && {broken",
          escapeJsxText: false,
        },
        { changeId: "txt-bad-syntax" }
      );
      expect(r3.planRes.ok).toBe(true);
      expect(r3.applyRes?.ok).toBe(false);
      if (r3.applyRes && !r3.applyRes.ok) {
        expect(r3.applyRes.code).toBe("INVALID_SYNTAX_AFTER_EDIT");
      }
      expect(await badTextFixture.fs.readFile("src/BadText.tsx")).toBe(
        badTextSource
      );
    });

    it("rejects mixed JSX expressions, nested JSX elements, and self-closing tags", async () => {
      const exprFixture = setupFixture(
        "src/ExprText.tsx",
        "export const A = ({ n }: { n: number }) => <p>Count: {n}</p>;"
      );
      const exprRes = await planAndApply(exprFixture, exprFixture.findAnchor("<p>"), {
        operation: "replace_text",
        nextText: "Zero",
      });
      expect(exprRes.planRes.ok).toBe(false);
      if (!exprRes.planRes.ok) {
        expect(exprRes.planRes.code).toBe("DYNAMIC_EXPRESSION");
      }

      const nestedFixture = setupFixture(
        "src/Nested.tsx",
        "export const A = () => <div><span>Inner</span></div>;"
      );
      const nestedRes = await planAndApply(nestedFixture, nestedFixture.findAnchor("<div"), {
        operation: "replace_text",
        nextText: "Plain",
      });
      expect(nestedRes.planRes.ok).toBe(false);
      if (!nestedRes.planRes.ok) {
        expect(nestedRes.planRes.code).toBe("UNSUPPORTED_OPERATION");
      }

      const voidFixture = setupFixture(
        "src/Void.tsx",
        'export const A = () => <img src="a.png" />;'
      );
      const voidRes = await planAndApply(voidFixture, voidFixture.findAnchor("<img"), {
        operation: "replace_text",
        nextText: "Alt",
      });
      expect(voidRes.planRes.ok).toBe(false);
      if (!voidRes.planRes.ok) {
        expect(voidRes.planRes.code).toBe("UNSUPPORTED_OPERATION");
      }
    });
  });

  describe("relocation, ambiguity rejection, and capability analysis", () => {
    it("uniquely relocates a node after lines are prepended above, and triggers AMBIGUOUS_RELOCATION on identical siblings", async () => {
      const original = [
        "export function Panel() {",
        "  return (",
        "    <div>",
        "      <span>ok</span>",
        "      <span>ok</span>",
        '      <button id="buy-now" className="px-4 py-2">Buy Now</button>',
        "    </div>",
        "  );",
        "}",
      ].join("\n");

      const fixture = setupFixture("src/Panel.tsx", original);
      const uniqueButtonAnchor = fixture.findAnchor('id="buy-now"');
      const firstDuplicateSpanAnchor = fixture.instrumented.anchors.find(
        (a) => original.slice(a.range[0], a.range[1]) === "<span>ok</span>"
      )!;

      // Simulate user prepending imports/comments in IDE (fileHash changes, offsets shift!)
      const modifiedOnDisk =
        '// Added in IDE\nimport { track } from "./analytics";\nconst version = 2;\n\n' +
        original;
      await fixture.fs.writeFileAtomic("src/Panel.tsx", modifiedOnDisk);

      // 1. Unique element relocates cleanly and edits accurately
      const relocatedRes = await planAndApply(
        fixture,
        uniqueButtonAnchor,
        {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-8",
        },
        { changeId: "reloc-ok" }
      );
      expect(relocatedRes.planRes.ok).toBe(true);
      if (relocatedRes.planRes.ok) {
        expect(relocatedRes.planRes.relocatedAnchor).toBeDefined();
        expect(relocatedRes.planRes.relocatedAnchor?.range[0]).toBeGreaterThan(
          uniqueButtonAnchor.range[0]
        );
      }
      expect(relocatedRes.applyRes?.ok).toBe(true);
      expect(relocatedRes.nextContent).toContain(
        '<button id="buy-now" className="px-8 py-2">Buy Now</button>'
      );

      // 2. Identical sibling <span>ok</span> elements MUST trigger AMBIGUOUS_RELOCATION
      const ambiguousRes = await planAndApply(
        fixture,
        firstDuplicateSpanAnchor,
        {
          operation: "replace_text",
          nextText: "Changed",
        },
        { changeId: "reloc-ambig" }
      );
      expect(ambiguousRes.planRes.ok).toBe(false);
      if (!ambiguousRes.planRes.ok) {
        expect(ambiguousRes.planRes.code).toBe("AMBIGUOUS_RELOCATION");
        expect(ambiguousRes.planRes.handoffToAgentRecommended).toBe(true);
      }
    });

    it("enforces shared-source confirmation when observedInstances > 1", async () => {
      const code =
        'export const List = ({ items }: { items: string[] }) => <ul>{items.map((i) => <li key={i} className="py-1">{i}</li>)}</ul>;';
      const fixture = setupFixture("src/List.tsx", code);
      const liAnchor = fixture.findAnchor("<li");

      const blocked = await planAndApply(
        fixture,
        liAnchor,
        { operation: "replace_class_token", previousToken: "py-1", nextToken: "py-2" },
        { observedInstances: 5, confirmSharedSource: false }
      );
      expect(blocked.planRes.ok).toBe(false);
      if (!blocked.planRes.ok) {
        expect(blocked.planRes.code).toBe("SHARED_SOURCE_CONFIRMATION_REQUIRED");
      }

      const confirmed = await planAndApply(
        fixture,
        liAnchor,
        { operation: "replace_class_token", previousToken: "py-1", nextToken: "py-2" },
        { changeId: "shared-ok", observedInstances: 5, confirmSharedSource: true }
      );
      expect(confirmed.planRes.ok).toBe(true);
      expect(confirmed.applyRes?.ok).toBe(true);
      expect(confirmed.nextContent).toContain('className="py-2"');
    });

    it("analyzes React node capabilities accurately across static, partial-static, dynamic, external, shared, and low-confidence nodes", () => {
      const code = [
        "export function Cases(props: { className?: string; active: boolean; count: number }) {",
        "  return (",
        "    <div>",
        '      <button className="px-4 py-2">Static</button>',
        '      <p className={props.active ? "text-red-500" : "text-blue-500"}>{props.count}</p>',
        '      <span className={props.active ? "font-bold" : "font-normal"}>StaticTextOnly</span>',
        '      <section {...props} className="p-4">Spread</section>',
        "      <article className={props.className}>ExternalClass</article>",
        "    </div>",
        "  );",
        "}",
      ].join("\n");

      const inst = instrumentReactSource(code, { file: "src/Cases.tsx" });
      const getAnchor = (sub: string) => {
        const matches = inst.anchors.filter((a) =>
          code.slice(a.range[0], a.range[1]).includes(sub)
        );
        matches.sort(
          (a, b) => a.range[1] - a.range[0] - (b.range[1] - b.range[0])
        );
        return matches[0]!;
      };

      // 1. Fully static element -> all 3 operations
      const staticCap = analyzeReactNodeCapability(code, getAnchor(">Static<"), {
        observedInstances: 1,
        staticReferrers: 2,
      });
      expect(staticCap).toEqual({
        canPlan: true,
        operations: [
          "replace_class_token",
          "replace_style_property",
          "replace_text",
        ],
        scope: "instance",
        observedInstances: 1,
        staticReferrers: 2,
        reason: undefined,
      });

      // 2. Shared source (observedInstances > 1)
      const sharedCap = analyzeReactNodeCapability(code, getAnchor(">Static<"), {
        observedInstances: 4,
        staticReferrers: 3,
      });
      expect(sharedCap.canPlan).toBe(true);
      expect(sharedCap.scope).toBe("shared_source");
      expect(sharedCap.observedInstances).toBe(4);
      expect(sharedCap.staticReferrers).toBe(3);

      // 3. Fully dynamic className + dynamic children -> canPlan: false
      const dynCap = analyzeReactNodeCapability(code, getAnchor("{props.count}"), {
        observedInstances: 1,
        staticReferrers: null,
      });
      expect(dynCap.canPlan).toBe(false);
      expect(dynCap.operations).toEqual([]);
      expect(dynCap.reason).toContain("dynamic expression");

      // 4. Dynamic className + static text -> allows replace_text only
      const partialCap = analyzeReactNodeCapability(
        code,
        getAnchor("StaticTextOnly"),
        { observedInstances: 1, staticReferrers: 0 }
      );
      expect(partialCap.canPlan).toBe(true);
      expect(partialCap.operations).toEqual(["replace_text"]);

      // 5. Spread props -> externalClassNamePassed -> canPlan: false
      const spreadCap = analyzeReactNodeCapability(code, getAnchor("{...props}"), {
        observedInstances: 1,
        staticReferrers: 0,
      });
      expect(spreadCap.canPlan).toBe(false);
      expect(spreadCap.operations).toEqual([]);

      // 6. External className={props.className} -> canPlan: false
      const extCap = analyzeReactNodeCapability(
        code,
        getAnchor("ExternalClass"),
        { observedInstances: 1, staticReferrers: 0 }
      );
      expect(extCap.canPlan).toBe(false);
      expect(extCap.operations).toEqual([]);

      // 7. Low-confidence owner_stack anchor -> canPlan: false
      const lowConfCap = analyzeReactNodeCapability(
        code,
        { ...getAnchor(">Static<"), confidence: "owner_stack" },
        { observedInstances: 1, staticReferrers: 0 }
      );
      expect(lowConfCap.canPlan).toBe(false);
      expect(lowConfCap.operations).toEqual([]);
    });

    it("supports v0.2 explicit allowlisted static helper calls (clsx/twMerge) while keeping unallowlisted cn() and conditional calls rejected", async () => {
      const code = [
        'import { clsx } from "clsx";',
        "export function HelperCard({ active }: { active: boolean }) {",
        "  return (",
        "    <div>",
        '      <button id="ok-clsx" className={clsx("px-4", "py-2 bg-blue-600")}>Save</button>',
        '      <button id="bad-cond" className={clsx("px-4", active && "bg-red-500")}>Cond</button>',
        '      <button id="unlisted-cn" className={cn("px-4", "py-2")}>Custom</button>',
        "    </div>",
        "  );",
        "}",
      ].join("\n");

      const inst = instrumentReactSource(code, { file: "src/HelperCard.tsx" });
      const byId = (id: string) => {
        const matches = inst.anchors.filter((a) =>
          code.slice(a.range[0], a.range[1]).includes(`id="${id}"`)
        );
        matches.sort(
          (a, b) => a.range[1] - a.range[0] - (b.range[1] - b.range[0])
        );
        return matches[0]!;
      };

      const allowlist = ["clsx", "twMerge"] as const;
      const allowlistedLocator = new ReactAstLocator({
        allowedClassHelpers: allowlist,
      });

      // Default (empty allowlist) still refuses clsx()
      const defaultCap = analyzeReactNodeCapability(code, byId("ok-clsx"), {
        observedInstances: 1,
        staticReferrers: 0,
      });
      expect(defaultCap.operations).not.toContain("replace_class_token");

      // Explicit allowlist unlocks provably static clsx(...)
      const allowedCap = analyzeReactNodeCapability(code, byId("ok-clsx"), {
        observedInstances: 1,
        staticReferrers: 0,
        allowedClassHelpers: allowlist,
      });
      expect(allowedCap.operations).toContain("replace_class_token");

      // Conditional clsx(...) and unlisted cn(...) remain strictly rejected even with allowlist!
      const condCap = analyzeReactNodeCapability(code, byId("bad-cond"), {
        observedInstances: 1,
        staticReferrers: 0,
        allowedClassHelpers: allowlist,
      });
      expect(condCap.operations).not.toContain("replace_class_token");

      const cnCap = analyzeReactNodeCapability(code, byId("unlisted-cn"), {
        observedInstances: 1,
        staticReferrers: 0,
        allowedClassHelpers: allowlist,
      });
      expect(cnCap.operations).not.toContain("replace_class_token");

      const fs = new InMemoryFileSystemPort("/workspace/react-app", {
        "src/HelperCard.tsx": code,
      });
      const journal = new InMemoryJournalStore();
      const engine = new EditTransactionEngine({
        fs,
        journal,
        syntaxValidator: createReactSyntaxValidator(),
      });

      const planRes = await createEditPlan(
        {
          changeId: "react-helper-1",
          anchor: byId("ok-clsx"),
          observedInstances: 1,
          staticReferrers: 0,
          payload: {
            operation: "replace_class_token",
            previousToken: "px-4",
            nextToken: "px-8",
          },
        },
        { fs, locator: allowlistedLocator }
      );
      expect(planRes.ok).toBe(true);
      if (planRes.ok) {
        const applyRes = await engine.apply(planRes.plan);
        expect(applyRes.ok).toBe(true);
        expect(await fs.readFile("src/HelperCard.tsx")).toContain(
          'className={clsx("px-8", "py-2 bg-blue-600")}'
        );
      }
    });
  });
});
