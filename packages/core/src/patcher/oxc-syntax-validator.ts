import path from "node:path";
import { parseSync, type ParserOptions } from "oxc-parser";
import type {
  SyntaxValidationResult,
  SyntaxValidatorPort,
} from "@pev/protocol";

function resolveOxcOptions(relativePath: string): ParserOptions | null {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith(".d.mts")) {
    return { lang: "dts", sourceType: "module" };
  }
  if (lower.endsWith(".d.cts")) {
    return { lang: "dts", sourceType: "commonjs" };
  }
  if (lower.endsWith(".d.ts")) {
    return { lang: "dts", sourceType: "module" };
  }

  const ext = path.extname(lower);
  switch (ext) {
    case ".js":
      return { lang: "js", sourceType: "unambiguous" };
    case ".jsx":
      return { lang: "jsx", sourceType: "unambiguous" };
    case ".ts":
      return { lang: "ts", sourceType: "unambiguous" };
    case ".tsx":
      return { lang: "tsx", sourceType: "unambiguous" };
    case ".mjs":
      return { lang: "js", sourceType: "module" };
    case ".cjs":
      return { lang: "js", sourceType: "commonjs" };
    case ".mts":
      return { lang: "ts", sourceType: "module" };
    case ".cts":
      return { lang: "ts", sourceType: "commonjs" };
    default:
      return null;
  }
}

/**
 * Post-edit syntax validator powered by oxc-parser for JS/TS/JSX/TSX modules
 * and JSON.parse for JSON files. Fails closed on unsupported extensions.
 */
export class OxcSyntaxValidator implements SyntaxValidatorPort {
  async validate(
    relativePath: string,
    content: string
  ): Promise<SyntaxValidationResult> {
    const ext = path.extname(relativePath).toLowerCase();

    if (ext === ".json") {
      try {
        JSON.parse(content);
        return { valid: true };
      } catch (err) {
        return {
          valid: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const parserOptions = resolveOxcOptions(relativePath);
    if (!parserOptions) {
      return {
        valid: false,
        error: `Unsupported file extension "${ext || "(none)"}" for syntax validation.`,
      };
    }

    try {
      const result = parseSync(relativePath, content, parserOptions);
      if (result.errors.length === 0) {
        return { valid: true };
      }
      return {
        valid: false,
        error: result.errors.map((e) => e.message).join("; "),
      };
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
