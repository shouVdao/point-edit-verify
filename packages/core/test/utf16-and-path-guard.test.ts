import { describe, expect, it } from "vitest";
import {
  escapeJsxText,
  normalizeAndContainPath,
  PathEscapeError,
  utf8ByteOffsetToUtf16Index,
} from "../src/index.js";

describe("utf8ByteOffsetToUtf16Index", () => {
  it("converts UTF-8 byte offsets accurately across ASCII, CJK, Emoji surrogate pairs, and CRLF", () => {
    const source = "// 标题 🚀\r\nexport const label = '你好🌍世界';\r\n";
    const expectedTarget = "你好🌍世界";
    const expectedUtf16Start = source.indexOf(expectedTarget);
    const expectedUtf16End = expectedUtf16Start + expectedTarget.length;

    const utf8Prefix = Buffer.from(source.slice(0, expectedUtf16Start), "utf8");
    const utf8Target = Buffer.from(expectedTarget, "utf8");

    expect(utf8ByteOffsetToUtf16Index(source, utf8Prefix.byteLength)).toBe(
      expectedUtf16Start
    );
    expect(
      utf8ByteOffsetToUtf16Index(
        source,
        utf8Prefix.byteLength + utf8Target.byteLength
      )
    ).toBe(expectedUtf16End);
    expect(
      source.slice(
        utf8ByteOffsetToUtf16Index(source, utf8Prefix.byteLength),
        utf8ByteOffsetToUtf16Index(
          source,
          utf8Prefix.byteLength + utf8Target.byteLength
        )
      )
    ).toBe(expectedTarget);
  });

  it("throws when byte offset falls inside a multi-byte character or exceeds length", () => {
    const source = "中文🚀";
    expect(() => utf8ByteOffsetToUtf16Index(source, 1)).toThrow(RangeError);
    expect(() => utf8ByteOffsetToUtf16Index(source, 8)).toThrow(RangeError);
    expect(() => utf8ByteOffsetToUtf16Index(source, 99)).toThrow(RangeError);
    expect(() => utf8ByteOffsetToUtf16Index(source, -1)).toThrow(RangeError);
  });
});

describe("normalizeAndContainPath", () => {
  it("normalizes safe relative paths and root-level double-dot-prefixed filenames to POSIX format", () => {
    expect(normalizeAndContainPath("/workspace/app", "src/Card.tsx")).toBe(
      "src/Card.tsx"
    );
    expect(
      normalizeAndContainPath("/workspace/app", "src/ui/../Card.tsx")
    ).toBe("src/Card.tsx");
    expect(normalizeAndContainPath("/workspace/app", "..foo")).toBe("..foo");
    expect(normalizeAndContainPath("/workspace/app", "..foo/bar.ts")).toBe(
      "..foo/bar.ts"
    );
    expect(normalizeAndContainPath("/workspace/app", "...")).toBe("...");
    expect(normalizeAndContainPath("/workspace/app", "src/..baz.tsx")).toBe(
      "src/..baz.tsx"
    );
    expect(
      normalizeAndContainPath("/workspace/app", "/workspace/app/src/Inside.tsx")
    ).toBe("src/Inside.tsx");
  });

  it("rejects traversal, root escape, sibling-prefix escape, cross-drive, empty/dot paths, and null bytes", () => {
    expect(() => normalizeAndContainPath("/workspace/app", "")).toThrow(
      PathEscapeError
    );
    expect(() => normalizeAndContainPath("/workspace/app", ".")).toThrow(
      PathEscapeError
    );
    expect(() => normalizeAndContainPath("/workspace/app", "./")).toThrow(
      PathEscapeError
    );
    expect(() => normalizeAndContainPath("/workspace/app", "..")).toThrow(
      PathEscapeError
    );
    expect(() =>
      normalizeAndContainPath("/workspace/app", "../secret.env")
    ).toThrow(PathEscapeError);
    expect(() =>
      normalizeAndContainPath("/workspace/app", "src/../../secret.env")
    ).toThrow(PathEscapeError);
    expect(() =>
      normalizeAndContainPath("/workspace/app", "/workspace/app2/sibling.ts")
    ).toThrow(PathEscapeError);
    expect(() =>
      normalizeAndContainPath("/workspace/app", "/etc/passwd")
    ).toThrow(PathEscapeError);
    expect(() =>
      normalizeAndContainPath("/workspace/app", "src/a\0.tsx")
    ).toThrow(PathEscapeError);
    if (process.platform === "win32") {
      expect(() =>
        normalizeAndContainPath("C:\\workspace\\app", "D:\\other\\secret.ts")
      ).toThrow(PathEscapeError);
      expect(() =>
        normalizeAndContainPath("C:\\workspace\\app", "..\\secret.env")
      ).toThrow(PathEscapeError);
    }
  });
});

describe("escapeJsxText", () => {
  it("escapes JSX-sensitive characters safely", () => {
    expect(escapeJsxText("Price < $10 & {discount} > 0")).toBe(
      "Price &lt; $10 &amp; &#123;discount&#125; &gt; 0"
    );
  });
});
