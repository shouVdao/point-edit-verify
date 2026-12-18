import { createHash } from "node:crypto";

/**
 * Computes deterministic SHA-256 hex digest of UTF-8 encoded text content.
 */
export function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Converts a UTF-8 byte offset (e.g. from a Rust parser like oxc-parser)
 * into a JavaScript UTF-16 code unit index compatible with String.slice and MagicString.
 *
 * Throws RangeError if byteOffset is out of bounds or falls mid-character.
 */
export function utf8ByteOffsetToUtf16Index(
  source: string,
  byteOffset: number
): number {
  if (!Number.isInteger(byteOffset) || byteOffset < 0) {
    throw new RangeError(`Invalid UTF-8 byteOffset: ${byteOffset}`);
  }
  if (byteOffset === 0) {
    return 0;
  }

  let currentBytes = 0;
  let utf16Index = 0;

  while (utf16Index < source.length) {
    if (currentBytes === byteOffset) {
      return utf16Index;
    }

    const codePoint = source.codePointAt(utf16Index)!;
    const utf16Units = codePoint > 0xffff ? 2 : 1;
    const utf8Bytes =
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4;

    currentBytes += utf8Bytes;
    utf16Index += utf16Units;

    if (currentBytes > byteOffset) {
      throw new RangeError(
        `UTF-8 byteOffset ${byteOffset} falls inside a multi-byte character at UTF-16 index ${utf16Index - utf16Units}`
      );
    }
  }

  if (currentBytes === byteOffset) {
    return utf16Index;
  }

  throw new RangeError(
    `UTF-8 byteOffset ${byteOffset} exceeds source byte length ${currentBytes}`
  );
}

/**
 * Escapes text characters that carry special meaning inside JSX text nodes.
 */
export function escapeJsxText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("{", "&#123;")
    .replaceAll("}", "&#125;");
}
