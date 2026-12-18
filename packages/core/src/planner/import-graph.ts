import path from "node:path";
import { parseSync, type ParserOptions } from "oxc-parser";
import type { FileSystemPort, StaticImpactReport } from "@pev/protocol";

const RESOLVABLE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
  ".vue",
  ".json",
] as const;

const TS_NODENEXT_REMAP: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".jsx"],
  ".jsx": [".tsx", ".ts"],
  ".mjs": [".mts", ".d.mts"],
  ".cjs": [".cts", ".d.cts"],
};

interface VueScriptBlock {
  lang: "js" | "jsx" | "ts" | "tsx";
  code: string;
  srcSpecifier?: string;
}

function normalizeGraphPath(filePath: string): string {
  const posix = filePath.replaceAll("\\", "/");
  const normalized = path.posix.normalize(posix).replace(/^\.\//, "");
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function resolveOxcOptionsForFile(filePath: string): ParserOptions | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".d.mts")) {
    return { lang: "dts", sourceType: "module" };
  }
  if (lower.endsWith(".d.cts")) {
    return { lang: "dts", sourceType: "commonjs" };
  }
  if (lower.endsWith(".d.ts")) {
    return { lang: "dts", sourceType: "module" };
  }

  const ext = path.posix.extname(lower);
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

function findOpeningTagEnd(source: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function extractAttributeValue(attrText: string, name: string): string | undefined {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`,
    "i"
  );
  const match = pattern.exec(attrText);
  if (!match) return undefined;
  return match[1] ?? match[2] ?? match[3];
}

function skipVueTemplateBlock(source: string, afterOpenTag: number): number {
  let depth = 1;
  let i = afterOpenTag;
  const closeTemplateRe = /<\/template\s*>/iy;
  const openTemplateRe = /<template(?=[\s/>])/iy;

  while (i < source.length && depth > 0) {
    if (source.startsWith("<!--", i)) {
      const commentEnd = source.indexOf("-->", i + 4);
      i = commentEnd === -1 ? source.length : commentEnd + 3;
      continue;
    }

    if (source[i] === "<") {
      closeTemplateRe.lastIndex = i;
      const closeMatch = closeTemplateRe.exec(source);
      if (closeMatch) {
        depth -= 1;
        i += closeMatch[0].length;
        continue;
      }

      openTemplateRe.lastIndex = i;
      const openMatch = openTemplateRe.exec(source);
      if (openMatch) {
        const tagEnd = findOpeningTagEnd(source, i + openMatch[0].length);
        if (tagEnd === -1) return source.length;
        const rawAttrs = source.slice(i + openMatch[0].length, tagEnd);
        if (!rawAttrs.trimEnd().endsWith("/")) {
          depth += 1;
        }
        i = tagEnd + 1;
        continue;
      }
    }

    i += 1;
  }

  return i;
}

function extractVueScriptBlocks(source: string): VueScriptBlock[] {
  const blocks: VueScriptBlock[] = [];
  const headerRe = /<(script|template|style)(?=[\s/>])/iy;
  const closeStyleRe = /<\/style\s*>/gi;
  const closeScriptRe = /<\/script\s*>/gi;
  let i = 0;

  while (i < source.length) {
    if (source.startsWith("<!--", i)) {
      const commentEnd = source.indexOf("-->", i + 4);
      i = commentEnd === -1 ? source.length : commentEnd + 3;
      continue;
    }

    if (source[i] !== "<") {
      i += 1;
      continue;
    }

    headerRe.lastIndex = i;
    const headerMatch = headerRe.exec(source);
    if (!headerMatch) {
      i += 1;
      continue;
    }

    const tagName = headerMatch[1]!.toLowerCase();
    const attrsStart = i + headerMatch[0].length;
    const tagEnd = findOpeningTagEnd(source, attrsStart);
    if (tagEnd === -1) {
      break;
    }

    const attrText = source.slice(attrsStart, tagEnd);
    const isSelfClosing = attrText.trimEnd().endsWith("/");

    if (tagName === "template") {
      i = isSelfClosing
        ? tagEnd + 1
        : skipVueTemplateBlock(source, tagEnd + 1);
      continue;
    }

    if (tagName === "style") {
      if (isSelfClosing) {
        i = tagEnd + 1;
        continue;
      }
      closeStyleRe.lastIndex = tagEnd + 1;
      const match = closeStyleRe.exec(source);
      i = match ? match.index + match[0].length : source.length;
      continue;
    }

    // tagName === "script"
    const langAttr = extractAttributeValue(attrText, "lang")?.toLowerCase();
    const lang: VueScriptBlock["lang"] =
      langAttr === "tsx"
        ? "tsx"
        : langAttr === "ts"
          ? "ts"
          : langAttr === "jsx"
            ? "jsx"
            : "js";
    const srcSpecifier = extractAttributeValue(attrText, "src");

    if (isSelfClosing) {
      blocks.push({ lang, code: "", srcSpecifier });
      i = tagEnd + 1;
      continue;
    }

    closeScriptRe.lastIndex = tagEnd + 1;
    const closeMatch = closeScriptRe.exec(source);
    if (!closeMatch) {
      blocks.push({ lang, code: source.slice(tagEnd + 1), srcSpecifier });
      break;
    }

    const code = source.slice(tagEnd + 1, closeMatch.index);
    blocks.push({ lang, code, srcSpecifier });
    i = closeMatch.index + closeMatch[0].length;
  }

  return blocks;
}

function collectModuleSpecifiers(
  virtualFilename: string,
  code: string,
  options: ParserOptions
): string[] {
  const found: string[] = [];
  try {
    const parsed = parseSync(virtualFilename, code, options);
    for (const imp of parsed.module.staticImports) {
      found.push(imp.moduleRequest.value);
    }
    for (const exp of parsed.module.staticExports) {
      for (const entry of exp.entries) {
        if (entry.moduleRequest !== null) {
          found.push(entry.moduleRequest.value);
        }
      }
    }
  } catch {
    // Keep graph resilient to unparseable input files.
  }
  return found;
}

function extractRawSpecifiers(normalizedPath: string, content: string): string[] {
  const ext = path.posix.extname(normalizedPath).toLowerCase();
  const collected: string[] = [];

  if (ext === ".vue") {
    const blocks = extractVueScriptBlocks(content);
    for (let idx = 0; idx < blocks.length; idx += 1) {
      const block = blocks[idx]!;
      if (block.srcSpecifier) {
        collected.push(block.srcSpecifier);
      }
      if (block.code.trim().length > 0) {
        collected.push(
          ...collectModuleSpecifiers(
            `${normalizedPath}.block${idx}.${block.lang}`,
            block.code,
            { lang: block.lang, sourceType: "module" }
          )
        );
      }
    }
  } else {
    const options = resolveOxcOptionsForFile(normalizedPath);
    if (options) {
      collected.push(
        ...collectModuleSpecifiers(normalizedPath, content, options)
      );
    }
  }

  return Array.from(new Set(collected));
}

function stripQueryAndHash(specifier: string): string {
  const queryIdx = specifier.search(/[?#]/);
  return queryIdx === -1 ? specifier : specifier.slice(0, queryIdx);
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === "." ||
    specifier === ".." ||
    specifier.startsWith("./") ||
    specifier.startsWith("../")
  );
}

function resolveRelativeSpecifier(
  fromFile: string,
  rawSpecifier: string,
  knownFiles: ReadonlySet<string>
): string | null {
  const cleaned = stripQueryAndHash(rawSpecifier);
  if (!isRelativeSpecifier(cleaned)) {
    return null;
  }

  const fromDir = path.posix.dirname(fromFile);
  const joined = fromDir === "." ? cleaned : path.posix.join(fromDir, cleaned);
  let normalized = path.posix.normalize(joined);
  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, "");
  }

  if (normalized === ".." || normalized.startsWith("../")) {
    return null;
  }

  // 1. Exact file match
  if (normalized !== "." && knownFiles.has(normalized)) {
    return normalized;
  }

  // 2. TypeScript NodeNext / ESM extension remapping (e.g., .js -> .ts/.tsx)
  const ext = path.posix.extname(normalized).toLowerCase();
  const remaps = TS_NODENEXT_REMAP[ext];
  if (remaps && normalized !== ".") {
    const stem = normalized.slice(0, normalized.length - ext.length);
    for (const candidateExt of remaps) {
      const candidate = stem + candidateExt;
      if (knownFiles.has(candidate)) {
        return candidate;
      }
    }
  }

  // 3. Extensionless file resolution
  if (normalized !== ".") {
    for (const candidateExt of RESOLVABLE_EXTENSIONS) {
      const candidate = normalized + candidateExt;
      if (knownFiles.has(candidate)) {
        return candidate;
      }
    }
  }

  // 4. Directory /index.* resolution
  const indexPrefix = normalized === "." ? "" : `${normalized}/`;
  for (const candidateExt of RESOLVABLE_EXTENSIONS) {
    const candidate = `${indexPrefix}index${candidateExt}`;
    if (knownFiles.has(candidate)) {
      return candidate;
    }
  }

  return null;
}

/**
 * In-memory static import graph backed by oxc-parser.
 * Tracks JS/TS/JSX/TSX modules and Vue SFC <script> / <script setup> blocks.
 * Reports static referrers strictly separately from runtime observedInstances.
 */
export class StaticImportGraph {
  private readonly rawSpecifiers = new Map<string, string[]>();
  private readonly dependenciesMap = new Map<string, Set<string>>();
  private readonly referrersMap = new Map<string, Set<string>>();
  private dirty = false;

  indexFiles(files: Record<string, string>): void {
    for (const [filePath, content] of Object.entries(files)) {
      const normalized = normalizeGraphPath(filePath);
      this.rawSpecifiers.set(
        normalized,
        extractRawSpecifiers(normalized, content)
      );
    }
    this.dirty = true;
  }

  async indexDirectory(
    fs: FileSystemPort,
    relativeFiles: string[]
  ): Promise<void> {
    const files: Record<string, string> = {};
    for (const file of relativeFiles) {
      const normalized = fs.normalizeProjectPath(file);
      files[normalized] = await fs.readFile(normalized);
    }
    this.indexFiles(files);
  }

  updateFile(relativePath: string, content: string): void {
    const normalized = normalizeGraphPath(relativePath);
    this.rawSpecifiers.set(
      normalized,
      extractRawSpecifiers(normalized, content)
    );
    this.dirty = true;
  }

  removeFile(relativePath: string): void {
    const normalized = normalizeGraphPath(relativePath);
    if (this.rawSpecifiers.delete(normalized)) {
      this.dirty = true;
    }
  }

  private ensureResolved(): void {
    if (!this.dirty) {
      return;
    }

    this.dependenciesMap.clear();
    this.referrersMap.clear();
    const knownFiles = new Set<string>(this.rawSpecifiers.keys());

    for (const [file, specifiers] of this.rawSpecifiers.entries()) {
      const deps = new Set<string>();
      for (const specifier of specifiers) {
        const target = resolveRelativeSpecifier(file, specifier, knownFiles);
        if (!target || target === file) {
          continue;
        }
        deps.add(target);
        let refs = this.referrersMap.get(target);
        if (!refs) {
          refs = new Set<string>();
          this.referrersMap.set(target, refs);
        }
        refs.add(file);
      }
      this.dependenciesMap.set(file, deps);
    }

    this.dirty = false;
  }

  getReferrers(relativePath: string): StaticImpactReport {
    this.ensureResolved();
    const normalized = normalizeGraphPath(relativePath);
    const refs = this.referrersMap.get(normalized);
    const referrers = refs ? Array.from(refs).sort() : [];
    return {
      file: normalized,
      referrers,
      count: referrers.length,
      scannedFiles: this.rawSpecifiers.size,
    };
  }

  getDependencies(relativePath: string): string[] {
    this.ensureResolved();
    const normalized = normalizeGraphPath(relativePath);
    const deps = this.dependenciesMap.get(normalized);
    return deps ? Array.from(deps).sort() : [];
  }
}
