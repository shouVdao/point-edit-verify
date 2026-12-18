import { describe, expect, it } from "vitest";
import { sha256 } from "@pev/core";
import {
  PEV_LOC_ATTR,
  decodePevLoc,
  pevLocToAnchor,
} from "@pev/core/loc";
import {
  collectNativeJsxElements,
  instrumentReactSource,
  parseReactSource,
} from "../src/index.js";

function extractLocAttributes(code: string): string[] {
  const matches: string[] = [];
  const regex = /data-pev-loc="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    matches.push(match[1]!);
  }
  return matches;
}

describe("instrumentReactSource", () => {
  it("instruments ONLY native lowercase HTML JSX tags and never custom components, member expressions, or Fragments", () => {
    const source = [
      'import React from "react";',
      'import { Button, Icons, MyCard } from "./ui";',
      "",
      "export function Dashboard() {",
      "  return (",
      "    <>",
      '      <MyCard title="Overview">',
      "        <Icons.Star size={16} />",
      '        <section className="p-4">',
      '          <h1 className="text-xl">Title</h1>',
      "          <Button onClick={() => {}}>",
      "            <span>Click</span>",
      "          </Button>",
      "          <my-widget data-role=\"custom\" />",
      "        </section>",
      "      </MyCard>",
      "    </>",
      "  );",
      "}",
      "",
    ].join("\n");

    const result = instrumentReactSource(source, {
      file: "src/Dashboard.tsx",
    });

    expect(result.instrumentedCount).toBe(4);
    expect(result.anchors).toHaveLength(4);
    expect(result.map).not.toBeNull();
    expect(result.map?.version).toBe(3);

    // Output must remain valid parseable TSX
    const reparsed = parseReactSource("src/Dashboard.tsx", result.code);
    expect(reparsed.ok).toBe(true);

    // Custom components, member expressions, and fragments must NEVER be instrumented
    expect(result.code).toContain('<MyCard title="Overview">');
    expect(result.code).toContain("<Icons.Star size={16} />");
    expect(result.code).toContain("<Button onClick={() => {}}>");
    expect(result.code).toContain("<>");

    // Native elements must be instrumented
    expect(result.code).toMatch(/<section data-pev-loc="v1:[^"]+"/);
    expect(result.code).toMatch(/<h1 data-pev-loc="v1:[^"]+"/);
    expect(result.code).toMatch(/<span data-pev-loc="v1:[^"]+"/);
    expect(result.code).toMatch(/<my-widget data-pev-loc="v1:[^"]+"/);

    // Every encoded payload round-trips to exact source slices and fileHash
    const expectedHash = sha256(source);
    const attrValues = extractLocAttributes(result.code);
    expect(attrValues).toHaveLength(4);

    for (let i = 0; i < attrValues.length; i += 1) {
      const payload = decodePevLoc(attrValues[i]!);
      expect(payload).not.toBeNull();
      const anchor = pevLocToAnchor(payload!);
      expect(anchor).toEqual(result.anchors[i]);
      expect(anchor.framework).toBe("react");
      expect(anchor.file).toBe("src/Dashboard.tsx");
      expect(anchor.fileHash).toBe(expectedHash);
      expect(anchor.confidence).toBe("exact_ast");

      const slice = source.slice(anchor.range[0], anchor.range[1]);
      expect(slice.startsWith("<")).toBe(true);
      expect(slice.endsWith(">")).toBe(true);
    }

    expect(
      source.slice(result.anchors[1]!.range[0], result.anchors[1]!.range[1])
    ).toBe('<h1 className="text-xl">Title</h1>');
    expect(
      source.slice(result.anchors[2]!.range[0], result.anchors[2]!.range[1])
    ).toBe("<span>Click</span>");
    expect(
      source.slice(result.anchors[3]!.range[0], result.anchors[3]!.range[1])
    ).toBe('<my-widget data-role="custom" />');
  });

  it("traverses createPortal, Fragments, .map(), conditionals, ternaries, arrow/memo/forwardRef, class components, and JSX props", () => {
    const source = [
      'import React, { Component, forwardRef, memo } from "react";',
      'import { createPortal } from "react-dom";',
      "",
      "export const List = memo(({ items, show }: { items: string[]; show: boolean }) => (",
      "  <>",
      "    <ul>",
      "      {items.map((item) => (",
      "        <li key={item}>{item}</li>",
      "      ))}",
      "    </ul>",
      '    {show ? <p className="yes">Yes</p> : <div className="no">No</div>}',
      "    {show && <footer>Done</footer>}",
      '    {createPortal(<aside id="portal-box">Portal</aside>, document.body)}',
      '    <Modal footer={<nav>Actions</nav>} />',
      "  </>",
      "));",
      "",
      "export const InputBox = forwardRef<HTMLInputElement>((_p, ref) => (",
      '  <input ref={ref} type="text" />',
      "));",
      "",
      "export class LegacyPanel extends Component {",
      "  render() {",
      '    return <article className="panel">Class</article>;',
      "  }",
      "}",
      "",
    ].join("\n");

    const result = instrumentReactSource(source, { file: "src/Complex.tsx" });
    expect(result.instrumentedCount).toBe(9);
    expect(parseReactSource("src/Complex.tsx", result.code).ok).toBe(true);

    const slices = result.anchors.map((a) =>
      source.slice(a.range[0], a.range[1])
    );
    expect(slices.some((s) => s.startsWith("<ul>"))).toBe(true);
    expect(slices).toContain("<li key={item}>{item}</li>");
    expect(slices).toContain('<p className="yes">Yes</p>');
    expect(slices).toContain('<div className="no">No</div>');
    expect(slices).toContain("<footer>Done</footer>");
    expect(slices).toContain('<aside id="portal-box">Portal</aside>');
    expect(slices).toContain("<nav>Actions</nav>");
    expect(slices).toContain('<input ref={ref} type="text" />');
    expect(slices).toContain('<article className="panel">Class</article>');

    // Fingerprints should include component/method scope paths
    const articleAnchor = result.anchors.find(
      (a) =>
        source.slice(a.range[0], a.range[1]) ===
        '<article className="panel">Class</article>'
    );
    expect(articleAnchor?.fingerprint).toContain("scope=LegacyPanel.render");
  });

  it("preserves exact UTF-16 ranges, CJK, Emoji (surrogate pairs), and CRLF verbatim", () => {
    const source = [
      "// 中文注释 🚀 — 必须保留 CRLF 与所有 UTF-16 偏移量",
      'const banner = "你好世界 🌍👨‍👩‍👧‍👦";',
      "export function ProductCard() {",
      "  return (",
      '    <div className="p-4">',
      '      <p className="text-sm">标题：超级商品 🚀</p>',
      '      <button className="px-4 py-2 bg-blue-500">立即购买 🛒</button>',
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\r\n");

    const result = instrumentReactSource(source, {
      file: "src\\ProductCard.tsx",
    });

    expect(result.instrumentedCount).toBe(3);
    expect(result.code.includes("\r\n")).toBe(true);
    expect(result.code).toContain("// 中文注释 🚀 — 必须保留 CRLF 与所有 UTF-16 偏移量\r\n");
    expect(result.code).toContain('const banner = "你好世界 🌍👨‍👩‍👧‍👦";\r\n');
    expect(parseReactSource("src/ProductCard.tsx", result.code).ok).toBe(true);

    // Normalized POSIX path in anchor
    expect(result.anchors[0]!.file).toBe("src/ProductCard.tsx");

    // Exact UTF-16 slices match original source verbatim
    const buttonAnchor = result.anchors[2]!;
    expect(
      source.slice(buttonAnchor.range[0], buttonAnchor.range[1])
    ).toBe('<button className="px-4 py-2 bg-blue-500">立即购买 🛒</button>');

    const pAnchor = result.anchors[1]!;
    expect(source.slice(pAnchor.range[0], pAnchor.range[1])).toBe(
      '<p className="text-sm">标题：超级商品 🚀</p>'
    );
  });

  it("is idempotent and skips elements that already have data-pev-loc", () => {
    const source = [
      "export function Card() {",
      '  return <div className="card"><span>Hi</span></div>;',
      "}",
      "",
    ].join("\n");

    const first = instrumentReactSource(source, { file: "src/Card.tsx" });
    expect(first.instrumentedCount).toBe(2);

    // Second pass on already-instrumented code should skip everything
    const second = instrumentReactSource(first.code, { file: "src/Card.tsx" });
    expect(second.instrumentedCount).toBe(0);
    expect(second.anchors).toEqual([]);
    expect(second.map).toBeNull();
    expect(second.code).toBe(first.code);

    // Partially pre-instrumented file only instruments uninstrumented children
    const partial = `export function Mix() { return <div ${PEV_LOC_ATTR}="v1:existing"><span>Fresh</span></div>; }`;
    const partialResult = instrumentReactSource(partial, {
      file: "src/Mix.tsx",
    });
    expect(partialResult.instrumentedCount).toBe(1);
    expect(partialResult.code).toContain(`${PEV_LOC_ATTR}="v1:existing"`);
    expect(partialResult.code).toMatch(/<span data-pev-loc="v1:[^"]+">Fresh<\/span>/);
  });

  it("returns cleanly without throwing on syntax errors or non-JSX files", () => {
    const broken = "export function Broken( { return <div className= ; }";
    const brokenRes = instrumentReactSource(broken, { file: "src/Broken.tsx" });
    expect(brokenRes).toEqual({
      code: broken,
      map: null,
      anchors: [],
      instrumentedCount: 0,
    });

    const plainTs = "export const add = (a: number, b: number): number => a + b;\n";
    const tsRes = instrumentReactSource(plainTs, { file: "src/math.ts" });
    expect(tsRes).toEqual({
      code: plainTs,
      map: null,
      anchors: [],
      instrumentedCount: 0,
    });
  });

  it("produces offset-independent fingerprints and identical fingerprints for structurally identical siblings", () => {
    const v1 = [
      "export function App() {",
      "  return (",
      "    <div>",
      "      <span>ok</span>",
      "      <span>ok</span>",
      '      <button id="submit-btn" className="px-4 py-2">Submit</button>',
      "    </div>",
      "  );",
      "}",
    ].join("\n");

    const v2 = "\n\n// prepended comment\nconst extra = 1;\n\n" + v1;

    const p1 = parseReactSource("src/App.tsx", v1);
    const p2 = parseReactSource("src/App.tsx", v2);
    const els1 = collectNativeJsxElements(p1.program!);
    const els2 = collectNativeJsxElements(p2.program!);

    // Identical sibling <span>ok</span> elements MUST share the same fingerprint
    const spans1 = els1.filter((e) => e.tagName === "span");
    expect(spans1).toHaveLength(2);
    expect(spans1[0]!.fingerprint).toBe(spans1[1]!.fingerprint);

    // Prepending lines above MUST keep fingerprints 100% identical despite shifted offsets
    expect(els1.map((e) => e.fingerprint)).toEqual(
      els2.map((e) => e.fingerprint)
    );
    expect(els1[3]!.element.start).not.toBe(els2[3]!.element.start);
  });

  it("supports .jsx and .js files, anonymous default exports, tight self-closing tags, and skips namespaced SVG tags", () => {
    const jsxCode = [
      "export default function () {",
      '  return <main><br/><svg><path d="M0 0"/><svg:rect /></svg></main>;',
      "}",
    ].join("\n");

    const jsxRes = instrumentReactSource(jsxCode, { file: "src/Legacy.js" });
    // main, br, svg, path -> 4 native tags (svg:rect is namespaced -> skipped)
    expect(jsxRes.instrumentedCount).toBe(4);
    expect(parseReactSource("src/Legacy.js", jsxRes.code).ok).toBe(true);
    expect(jsxRes.code).toContain("<svg:rect />");
    expect(jsxRes.code).toMatch(/<br data-pev-loc="v1:[^"]+"\/>/);
  });
});
