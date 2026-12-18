import { describe, expect, it } from "vitest";
import {
  EditTransactionEngine,
  escapeJsxText,
  InMemoryFileSystemPort,
  InMemoryJournalStore,
  OxcSyntaxValidator,
  sha256,
} from "../src/index.js";

describe("OxcSyntaxValidator", () => {
  const validator = new OxcSyntaxValidator();

  it("validates all supported JS/TS/JSX/TSX/ESM/CJS and JSON file extensions", async () => {
    const validCases: Array<[string, string]> = [
      ["src/app.js", "export const x = 1;"],
      ["src/legacy.js", "const fs = require('node:fs'); module.exports = fs;"],
      ["src/Comp.jsx", "export const Comp = () => <div className='p-2'>Hi</div>;"],
      ["src/util.ts", "export function add(a: number, b: number): number { return a + b; }"],
      ["src/Card.tsx", "export const Card = ({ title }: { title: string }) => <section>{title}</section>;"],
      ["src/mod.mjs", "export default 42;"],
      ["src/script.cjs", "module.exports = { ok: true };"],
      ["src/esm.mts", "export const version: string = '0.1.0';"],
      ["src/cjs.cts", "const count: number = 3; module.exports = { count };"],
      ["src/types.d.ts", "export declare const token: string;"],
      ["package.json", '{"name": "@pev/demo", "version": "0.1.0"}'],
    ];

    for (const [file, code] of validCases) {
      const result = await validator.validate(file, code);
      expect(result, `Expected ${file} to be valid`).toEqual({ valid: true });
    }
  });

  it("rejects syntax errors across JS/TS/JSX/TSX/JSON and fails closed on unsupported extensions", async () => {
    const invalidCases: Array<[string, string]> = [
      ["src/broken.tsx", "export const Broken = () => <div>Hi</span>;"],
      ["src/broken.ts", "export const x: = 123;"],
      ["src/broken.jsx", "export const A = () => <button className='p-2>Bad</button>;"],
      ["src/broken.js", "export function ( {}"],
      ["src/broken.mjs", "import { from './x';"],
      ["src/broken.cjs", "const a = [1, 2, ;"],
      ["src/broken.mts", "export type Bad = <;"],
      ["src/broken.cts", "export const a: number = ;"],
      ["config.json", '{"trailing": true,}'],
      ["styles.css", "body { color: red; }"],
      ["README", "plain text without extension"],
    ];

    for (const [file, code] of invalidCases) {
      const result = await validator.validate(file, code);
      expect(result.valid, `Expected ${file} to fail validation`).toBe(false);
      expect(result.error).toBeTruthy();
    }
  });

  it("integrates with EditTransactionEngine to block unescaped JSX text corruption while allowing escaped text", async () => {
    const original = 'export const Badge = () => <span>Safe</span>;\n';
    const fs = new InMemoryFileSystemPort("/repo", { "src/Badge.tsx": original });
    const journal = new InMemoryJournalStore();
    const engine = new EditTransactionEngine({
      fs,
      journal,
      syntaxValidator: validator,
    });

    const start = original.indexOf("Safe");
    const end = start + "Safe".length;

    // Unescaped `<` and `{` breaks JSX parsing -> OxcSyntaxValidator blocks before disk write!
    const unsafeResult = await engine.apply({
      changeId: "chg-jsx-unsafe",
      anchorId: "src/Badge.tsx#span",
      file: "src/Badge.tsx",
      baseFileHash: sha256(original),
      targetRange: [start, end],
      expectedText: "Safe",
      replacement: "Price < {unclosed",
      operation: "replace_text",
      scope: "instance",
      observedInstances: 1,
      description: "Unsafe unescaped JSX text",
      createdAt: "2026-12-17T12:00:00.000Z",
    });

    expect(unsafeResult.ok).toBe(false);
    if (!unsafeResult.ok) {
      expect(unsafeResult.code).toBe("INVALID_SYNTAX_AFTER_EDIT");
    }
    expect(await fs.readFile("src/Badge.tsx")).toBe(original);

    // Escaped JSX text passes OxcSyntaxValidator and commits cleanly!
    const safeResult = await engine.apply({
      changeId: "chg-jsx-safe",
      anchorId: "src/Badge.tsx#span",
      file: "src/Badge.tsx",
      baseFileHash: sha256(original),
      targetRange: [start, end],
      expectedText: "Safe",
      replacement: escapeJsxText("Price < {ok}"),
      operation: "replace_text",
      scope: "instance",
      observedInstances: 1,
      description: "Escaped JSX text",
      createdAt: "2026-12-17T12:00:01.000Z",
    });

    expect(safeResult.ok).toBe(true);
    expect(await fs.readFile("src/Badge.tsx")).toBe(
      "export const Badge = () => <span>Price &lt; &#123;ok&#125;</span>;\n"
    );
  });
});
