import { compileTemplate, parse } from "@vue/compiler-sfc";
import {
  NodeTypes,
  type AttributeNode,
  type DirectiveNode,
  type ElementNode,
} from "@vue/compiler-dom";
import type {
  AstNodeLocatorPort,
  EditCapability,
  EditOperationKind,
  EditOperationPayload,
  LocatedNodeCandidate,
  ReplaceClassTokenRequest,
  ReplaceStylePropertyRequest,
  ReplaceTextRequest,
  ResolvedSubTarget,
  SourceAnchor,
  SyntaxValidatorPort,
  UnresolvedSubTarget,
  Utf16Range,
} from "@pev/protocol";
import { evaluateEditCapability } from "@pev/core";
import {
  collectVueNativeElementsWithAst,
  resolveSfcLocRange,
} from "./instrument.js";

/** @deprecated Retained for backwards compatibility; Vue 3 static fast-path is enabled in v0.2. */
export const VUE_FAST_PATH_UNSUPPORTED_MESSAGE =
  "Vue 3 element uses dynamic bindings or unsupported structure; use anchor handoff to an external Agent.";

/** @deprecated Retained for backwards compatibility when sourceCode is omitted. */
export const VUE_V01_LOCATOR_ONLY_REASON =
  "Source content is required to analyze Vue 3 static edit capability; use anchor handoff to an external Agent.";

export const VUE_TAILWIND_RESPONSIVE_PREFIXES = [
  "sm",
  "md",
  "lg",
  "xl",
  "2xl",
] as const;

export type VueTailwindResponsivePrefix =
  (typeof VUE_TAILWIND_RESPONSIVE_PREFIXES)[number];

const RESPONSIVE_PREFIX_SET: ReadonlySet<string> = new Set(
  VUE_TAILWIND_RESPONSIVE_PREFIXES
);

const SUPPORTED_STATE_MODIFIERS: ReadonlySet<string> = new Set([
  "hover",
  "focus",
  "focus-visible",
  "focus-within",
  "active",
  "disabled",
  "visited",
  "checked",
  "dark",
  "first",
  "last",
  "odd",
  "even",
  "placeholder",
  "before",
  "after",
  "group-hover",
  "peer-focus",
]);

const TAILWIND_UTILITY_PATTERN =
  /^!?-?[a-z][a-z0-9]*(?:-[a-zA-Z0-9./%\[\]#_(),+-]+)*(?:\/[a-zA-Z0-9.\[\]%]+)?$/;

const CSS_KEBAB_PROP_PATTERN = /^[a-z][a-z0-9-]*$/;
const CSS_CAMEL_PROP_PATTERN = /^[a-z][a-zA-Z0-9]*$/;
const CSS_CUSTOM_PROP_PATTERN = /^--[a-zA-Z0-9_-]+$/;
const UNSAFE_CSS_VALUE_PATTERN = /["'`;{}<>\r\n\x00-\x1f]|url\s*\(|expression\s*\(/i;

const DISPLAY_UTILITIES: ReadonlySet<string> = new Set([
  "block",
  "inline",
  "inline-block",
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "hidden",
  "table",
  "inline-table",
  "contents",
]);

const POSITION_UTILITIES: ReadonlySet<string> = new Set([
  "static",
  "fixed",
  "absolute",
  "relative",
  "sticky",
]);

const TEXT_SIZE_KEYWORDS: ReadonlySet<string> = new Set([
  "xs",
  "sm",
  "base",
  "lg",
  "xl",
  "2xl",
  "3xl",
  "4xl",
  "5xl",
  "6xl",
  "7xl",
  "8xl",
  "9xl",
]);

const TEXT_ALIGN_KEYWORDS: ReadonlySet<string> = new Set([
  "left",
  "center",
  "right",
  "justify",
  "start",
  "end",
]);

const MULTI_SEGMENT_FAMILIES: readonly string[] = [
  "max-w",
  "max-h",
  "min-w",
  "min-h",
  "gap-x",
  "gap-y",
  "space-x",
  "space-y",
  "grid-cols",
  "grid-rows",
  "col-span",
  "row-span",
  "col-start",
  "col-end",
  "row-start",
  "row-end",
  "border-t",
  "border-r",
  "border-b",
  "border-l",
  "border-x",
  "border-y",
  "rounded-t",
  "rounded-r",
  "rounded-b",
  "rounded-l",
  "inset-x",
  "inset-y",
  "overflow-x",
  "overflow-y",
  "translate-x",
  "translate-y",
  "scale-x",
  "scale-y",
  "divide-x",
  "divide-y",
  "ring-offset",
  "outline-offset",
  "place-items",
  "place-content",
  "place-self",
];

const VOID_HTML_TAGS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

interface ParsedTailwindToken {
  readonly raw: string;
  readonly responsivePrefix: VueTailwindResponsivePrefix | null;
  readonly otherModifiers: readonly string[];
  readonly utility: string;
  readonly bareToken: string;
  readonly family: string;
}

export interface AnalyzeVueCapabilityOptions {
  /** Number of live DOM instances on the active document mapped to this sourceId. */
  observedInstances: number;
  /** Static import-graph referrer count, reported separately from observedInstances. */
  staticReferrers: number | null;
  /**
   * Optional full `.vue` SFC source content.
   * When provided for an `exact_ast` anchor, enables v0.2 static fast-path capability analysis.
   */
  sourceCode?: string;
}

/**
 * Escapes HTML and Vue Mustache delimiters (`{{` / `}}`) in static Vue template text
 * so fast-path text edits can never inject template syntax or broken HTML.
 */
export function escapeVueTemplateText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("{{", "&#123;&#123;")
    .replaceAll("}}", "&#125;&#125;");
}

function isKnownResponsivePrefix(
  value: string
): value is VueTailwindResponsivePrefix {
  return RESPONSIVE_PREFIX_SET.has(value);
}

function splitModifierSegments(token: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let bracketDepth = 0;

  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!;
    if (ch === "[") {
      bracketDepth += 1;
      if (bracketDepth > 1) {
        return null;
      }
      current += ch;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth < 0) {
        return null;
      }
      current += ch;
    } else if (ch === ":" && bracketDepth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }

  if (bracketDepth !== 0) {
    return null;
  }

  parts.push(current);
  return parts;
}

function getTailwindTokenFamily(utility: string): string {
  const normalized = utility.replace(/^!?-?/, "");
  if (DISPLAY_UTILITIES.has(normalized)) {
    return "display";
  }
  if (POSITION_UTILITIES.has(normalized)) {
    return "position";
  }
  if (
    normalized === "flex-row" ||
    normalized === "flex-row-reverse" ||
    normalized === "flex-col" ||
    normalized === "flex-col-reverse"
  ) {
    return "flex-direction";
  }
  if (normalized.startsWith("text-")) {
    const rest = normalized.slice("text-".length);
    const basePart = rest.split("/", 1)[0] ?? rest;
    if (
      TEXT_SIZE_KEYWORDS.has(basePart) ||
      /^\[[0-9.]+(?:px|rem|em|vw|vh|%)\]$/.test(basePart)
    ) {
      return "text-size";
    }
    if (TEXT_ALIGN_KEYWORDS.has(basePart)) {
      return "text-align";
    }
    return "text-color";
  }
  for (const prefix of MULTI_SEGMENT_FAMILIES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}-`)) {
      return prefix;
    }
  }
  const dashIdx = normalized.indexOf("-");
  return dashIdx === -1 ? normalized : normalized.slice(0, dashIdx);
}

function parseAndValidateTailwindToken(
  token: string
): { ok: true; parsed: ParsedTailwindToken } | { ok: false; message: string } {
  if (typeof token !== "string" || token.length === 0) {
    return {
      ok: false,
      message: "Tailwind class token must be a non-empty string.",
    };
  }
  if (/[\s"'`{}<>\\;\x00-\x1f]/.test(token)) {
    return {
      ok: false,
      message: `Invalid Tailwind class token "${token}": must be a single static token without whitespace, quotes, or braces.`,
    };
  }

  const segments = splitModifierSegments(token);
  if (!segments || segments.some((seg) => seg.length === 0)) {
    return {
      ok: false,
      message: `Invalid Tailwind class token "${token}": malformed modifier or bracket syntax.`,
    };
  }

  const utility = segments[segments.length - 1]!;
  const modifiers = segments.slice(0, -1);

  let responsivePrefix: VueTailwindResponsivePrefix | null = null;
  const otherModifiers: string[] = [];

  for (const mod of modifiers) {
    if (isKnownResponsivePrefix(mod)) {
      if (responsivePrefix !== null) {
        return {
          ok: false,
          message: `Unsupported Tailwind token "${token}": multiple responsive prefixes are not supported.`,
        };
      }
      responsivePrefix = mod;
    } else if (SUPPORTED_STATE_MODIFIERS.has(mod)) {
      otherModifiers.push(mod);
    } else {
      return {
        ok: false,
        message: `Unsupported Tailwind modifier "${mod}:" in token "${token}". Hand off to an Agent for custom modifiers.`,
      };
    }
  }

  if (!TAILWIND_UTILITY_PATTERN.test(utility)) {
    return {
      ok: false,
      message: `Invalid or unsupported Tailwind utility "${utility}" in token "${token}".`,
    };
  }

  const bareToken =
    otherModifiers.length > 0
      ? `${otherModifiers.join(":")}:${utility}`
      : utility;

  return {
    ok: true,
    parsed: {
      raw: token,
      responsivePrefix,
      otherModifiers,
      utility,
      bareToken,
      family: getTailwindTokenFamily(utility),
    },
  };
}

function inspectExistingToken(token: string): ParsedTailwindToken {
  const segments = splitModifierSegments(token);
  if (!segments || segments.length === 0) {
    return {
      raw: token,
      responsivePrefix: null,
      otherModifiers: [],
      utility: token,
      bareToken: token,
      family: getTailwindTokenFamily(token),
    };
  }

  const utility = segments[segments.length - 1]!;
  const modifiers = segments.slice(0, -1);
  let responsivePrefix: VueTailwindResponsivePrefix | null = null;
  const otherModifiers: string[] = [];

  for (const mod of modifiers) {
    if (responsivePrefix === null && isKnownResponsivePrefix(mod)) {
      responsivePrefix = mod;
    } else {
      otherModifiers.push(mod);
    }
  }

  const bareToken =
    otherModifiers.length > 0
      ? `${otherModifiers.join(":")}:${utility}`
      : utility;

  return {
    raw: token,
    responsivePrefix,
    otherModifiers,
    utility,
    bareToken,
    family: getTailwindTokenFamily(utility),
  };
}

function sameModifiers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function replaceAtIndexDeduplicated(
  tokens: readonly string[],
  index: number,
  replacement: string
): string[] {
  const out: string[] = [];
  let inserted = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (i === index) {
      if (!inserted) {
        out.push(replacement);
        inserted = true;
      }
      continue;
    }
    if (tok === replacement) {
      if (!inserted) {
        out.push(tok);
        inserted = true;
      }
      continue;
    }
    out.push(tok);
  }
  return out;
}

interface ComputedClassMutation {
  readonly nextTokens: readonly string[];
  readonly finalToken: string;
  readonly replacedToken: string | null;
  readonly description: string;
}

function computeVueClassTokenMutation(
  existingTokens: readonly string[],
  payload: ReplaceClassTokenRequest
): { ok: true; mutation: ComputedClassMutation } | UnresolvedSubTarget {
  const nextCheck = parseAndValidateTailwindToken(payload.nextToken);
  if (!nextCheck.ok) {
    return {
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: nextCheck.message,
    };
  }
  const parsedNext = nextCheck.parsed;

  let parsedPrev: ParsedTailwindToken | null = null;
  if (payload.previousToken !== undefined && payload.previousToken.length > 0) {
    const prevCheck = parseAndValidateTailwindToken(payload.previousToken);
    if (!prevCheck.ok) {
      return {
        ok: false,
        code: "UNSUPPORTED_OPERATION",
        message: prevCheck.message,
      };
    }
    parsedPrev = prevCheck.parsed;
  }

  if (
    payload.breakpointPrefix !== undefined &&
    !isKnownResponsivePrefix(payload.breakpointPrefix)
  ) {
    return {
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: `Unsupported Tailwind breakpoint prefix "${payload.breakpointPrefix}". Supported prefixes: ${VUE_TAILWIND_RESPONSIVE_PREFIXES.join(", ")}.`,
    };
  }

  const inspectedExisting = existingTokens.map(inspectExistingToken);
  const targetFamilies = new Set<string>([parsedNext.family]);
  if (parsedPrev) {
    targetFamilies.add(parsedPrev.family);
  }

  const hasResponsiveConflictInExisting = inspectedExisting.some(
    (tok) =>
      tok.responsivePrefix !== null &&
      targetFamilies.has(tok.family) &&
      sameModifiers(tok.otherModifiers, parsedNext.otherModifiers)
  );

  if (!payload.responsiveIntent) {
    if (
      parsedNext.responsivePrefix !== null ||
      parsedPrev?.responsivePrefix !== null ||
      payload.breakpointPrefix !== undefined ||
      hasResponsiveConflictInExisting
    ) {
      return {
        ok: false,
        code: "RESPONSIVE_INTENT_REQUIRED",
        message:
          'Responsive Tailwind classes detected. Specify responsiveIntent ("base" | "active_breakpoint" | "add_breakpoint_override") explicitly.',
      };
    }

    if (parsedPrev !== null) {
      const idx = existingTokens.indexOf(parsedPrev.raw);
      if (idx !== -1) {
        const nextTokens = replaceAtIndexDeduplicated(
          existingTokens,
          idx,
          parsedNext.raw
        );
        return {
          ok: true,
          mutation: {
            nextTokens,
            finalToken: parsedNext.raw,
            replacedToken: parsedPrev.raw,
            description: `Replace class "${parsedPrev.raw}" with "${parsedNext.raw}"`,
          },
        };
      }
    }

    const familyMatchIndices: number[] = [];
    for (let i = 0; i < inspectedExisting.length; i += 1) {
      const tok = inspectedExisting[i]!;
      if (
        tok.responsivePrefix === null &&
        tok.family === parsedNext.family &&
        sameModifiers(tok.otherModifiers, parsedNext.otherModifiers)
      ) {
        familyMatchIndices.push(i);
      }
    }
    if (familyMatchIndices.length === 1) {
      const idx = familyMatchIndices[0]!;
      const replaced = existingTokens[idx]!;
      return {
        ok: true,
        mutation: {
          nextTokens: replaceAtIndexDeduplicated(
            existingTokens,
            idx,
            parsedNext.raw
          ),
          finalToken: parsedNext.raw,
          replacedToken: replaced,
          description: `Replace class "${replaced}" with "${parsedNext.raw}"`,
        },
      };
    }

    const nextTokens = existingTokens.includes(parsedNext.raw)
      ? [...existingTokens]
      : [...existingTokens, parsedNext.raw];
    return {
      ok: true,
      mutation: {
        nextTokens,
        finalToken: parsedNext.raw,
        replacedToken: null,
        description: `Add class "${parsedNext.raw}"`,
      },
    };
  }

  switch (payload.responsiveIntent) {
    case "base": {
      if (parsedNext.responsivePrefix !== null) {
        return {
          ok: false,
          code: "UNSUPPORTED_OPERATION",
          message: `responsiveIntent "base" cannot write responsive token "${parsedNext.raw}".`,
        };
      }
      if (parsedPrev && parsedPrev.responsivePrefix === null) {
        const idx = existingTokens.indexOf(parsedPrev.raw);
        if (idx !== -1) {
          return {
            ok: true,
            mutation: {
              nextTokens: replaceAtIndexDeduplicated(
                existingTokens,
                idx,
                parsedNext.raw
              ),
              finalToken: parsedNext.raw,
              replacedToken: parsedPrev.raw,
              description: `Replace base class "${parsedPrev.raw}" with "${parsedNext.raw}"`,
            },
          };
        }
      }
      const baseIdx = inspectedExisting.findIndex(
        (tok) =>
          tok.responsivePrefix === null &&
          tok.family === parsedNext.family &&
          sameModifiers(tok.otherModifiers, parsedNext.otherModifiers)
      );
      if (baseIdx !== -1) {
        const replaced = existingTokens[baseIdx]!;
        return {
          ok: true,
          mutation: {
            nextTokens: replaceAtIndexDeduplicated(
              existingTokens,
              baseIdx,
              parsedNext.raw
            ),
            finalToken: parsedNext.raw,
            replacedToken: replaced,
            description: `Replace base class "${replaced}" with "${parsedNext.raw}"`,
          },
        };
      }
      const nextTokens = existingTokens.includes(parsedNext.raw)
        ? [...existingTokens]
        : [...existingTokens, parsedNext.raw];
      return {
        ok: true,
        mutation: {
          nextTokens,
          finalToken: parsedNext.raw,
          replacedToken: null,
          description: `Add base class "${parsedNext.raw}"`,
        },
      };
    }

    case "active_breakpoint": {
      const bp =
        payload.breakpointPrefix ??
        parsedNext.responsivePrefix ??
        parsedPrev?.responsivePrefix;
      if (!bp) {
        return {
          ok: false,
          code: "RESPONSIVE_INTENT_REQUIRED",
          message:
            'responsiveIntent "active_breakpoint" requires a breakpointPrefix (sm | md | lg | xl | 2xl).',
        };
      }
      if (
        parsedNext.responsivePrefix !== null &&
        parsedNext.responsivePrefix !== bp
      ) {
        return {
          ok: false,
          code: "UNSUPPORTED_OPERATION",
          message: `nextToken "${parsedNext.raw}" conflicts with breakpointPrefix "${bp}:".`,
        };
      }
      const finalToken = `${bp}:${parsedNext.bareToken}`;
      const matchIdx = inspectedExisting.findIndex(
        (tok) =>
          tok.responsivePrefix === bp &&
          tok.family === parsedNext.family &&
          sameModifiers(tok.otherModifiers, parsedNext.otherModifiers)
      );
      if (matchIdx === -1) {
        return {
          ok: false,
          code: "UNSUPPORTED_OPERATION",
          message: `No existing "${bp}:" class found in family "${parsedNext.family}". Use "add_breakpoint_override" to add one.`,
        };
      }
      const replaced = existingTokens[matchIdx]!;
      return {
        ok: true,
        mutation: {
          nextTokens: replaceAtIndexDeduplicated(
            existingTokens,
            matchIdx,
            finalToken
          ),
          finalToken,
          replacedToken: replaced,
          description: `Update ${bp}: class "${replaced}" to "${finalToken}"`,
        },
      };
    }

    case "add_breakpoint_override": {
      const bp = payload.breakpointPrefix ?? parsedNext.responsivePrefix;
      if (!bp) {
        return {
          ok: false,
          code: "RESPONSIVE_INTENT_REQUIRED",
          message:
            'responsiveIntent "add_breakpoint_override" requires a breakpointPrefix (sm | md | lg | xl | 2xl).',
        };
      }
      if (
        parsedNext.responsivePrefix !== null &&
        parsedNext.responsivePrefix !== bp
      ) {
        return {
          ok: false,
          code: "UNSUPPORTED_OPERATION",
          message: `nextToken "${parsedNext.raw}" conflicts with breakpointPrefix "${bp}:".`,
        };
      }
      const finalToken = `${bp}:${parsedNext.bareToken}`;
      const existingIdx = inspectedExisting.findIndex(
        (tok) =>
          tok.responsivePrefix === bp &&
          tok.family === parsedNext.family &&
          sameModifiers(tok.otherModifiers, parsedNext.otherModifiers)
      );
      if (existingIdx !== -1) {
        const replaced = existingTokens[existingIdx]!;
        return {
          ok: true,
          mutation: {
            nextTokens: replaceAtIndexDeduplicated(
              existingTokens,
              existingIdx,
              finalToken
            ),
            finalToken,
            replacedToken: replaced,
            description: `Update ${bp}: override "${replaced}" to "${finalToken}"`,
          },
        };
      }
      const nextTokens = existingTokens.includes(finalToken)
        ? [...existingTokens]
        : [...existingTokens, finalToken];
      return {
        ok: true,
        mutation: {
          nextTokens,
          finalToken,
          replacedToken: null,
          description: `Add ${bp}: override "${finalToken}"`,
        },
      };
    }
  }
}

interface OpeningTagSpans {
  openTagEnd: number;
  insertAttrPos: number;
  selfClosing: boolean;
}

/**
 * Scans an HTML opening tag inside a verified full-SFC element range, respecting
 * single- and double-quoted attribute strings, to locate exact `>` / `/>` bounds.
 */
function findOpeningTagSpans(
  content: string,
  elRange: Utf16Range,
  tagName: string
): OpeningTagSpans | null {
  const [start, end] = elRange;
  let i = start + 1 + tagName.length;
  let quote: '"' | "'" | null = null;

  while (i < end) {
    const ch = content[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === ">") {
      const selfClosing = i > start && content[i - 1] === "/";
      return {
        openTagEnd: i + 1,
        insertAttrPos: selfClosing ? i - 1 : i,
        selfClosing,
      };
    }
    i += 1;
  }

  return null;
}

function buildVueAttrInsertion(
  content: string,
  spans: OpeningTagSpans,
  attrSnippet: string
): { targetRange: Utf16Range; expectedText: string; replacement: string } {
  const insertPos = spans.insertAttrPos;
  const prevChar = insertPos > 0 ? content[insertPos - 1] : undefined;
  const hasTrailingSpace = prevChar === " " || prevChar === "\t";
  const replacement = hasTrailingSpace
    ? `${attrSnippet} `
    : ` ${attrSnippet}`;
  return {
    targetRange: [insertPos, insertPos] as const,
    expectedText: "",
    replacement,
  };
}

function hasObjectVBind(node: ElementNode): boolean {
  return node.props.some(
    (prop) =>
      prop.type === NodeTypes.DIRECTIVE &&
      prop.name === "bind" &&
      prop.arg === undefined
  );
}

function findStaticAttributes(
  node: ElementNode,
  attrName: string
): AttributeNode[] {
  const lower = attrName.toLowerCase();
  return node.props.filter(
    (prop): prop is AttributeNode =>
      prop.type === NodeTypes.ATTRIBUTE && prop.name.toLowerCase() === lower
  );
}

function findDynamicBindDirectives(
  node: ElementNode,
  attrName: string
): DirectiveNode[] {
  const lower = attrName.toLowerCase();
  return node.props.filter(
    (prop): prop is DirectiveNode =>
      prop.type === NodeTypes.DIRECTIVE &&
      prop.name === "bind" &&
      prop.arg !== undefined &&
      prop.arg.type === NodeTypes.SIMPLE_EXPRESSION &&
      prop.arg.isStatic &&
      prop.arg.content.toLowerCase() === lower
  );
}

function hasTextContentDirective(node: ElementNode): boolean {
  return node.props.some(
    (prop) =>
      prop.type === NodeTypes.DIRECTIVE &&
      (prop.name === "html" || prop.name === "text")
  );
}

function resolveQuotedAttributeValueRange(
  content: string,
  templateStartOffset: number,
  attr: AttributeNode
): { innerRange: Utf16Range; innerText: string } | null {
  if (!attr.value) {
    return null;
  }
  const valueRange = resolveSfcLocRange(
    content,
    templateStartOffset,
    attr.value.loc
  );
  if (!valueRange) {
    return null;
  }
  const [vStart, vEnd] = valueRange;
  const raw = content.slice(vStart, vEnd);
  if (
    raw.length >= 2 &&
    ((raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'")))
  ) {
    const innerRange: Utf16Range = [vStart + 1, vEnd - 1];
    return {
      innerRange,
      innerText: content.slice(innerRange[0], innerRange[1]),
    };
  }
  return null;
}

function normalizeCssPropertyName(rawProp: string): string | null {
  const trimmed = rawProp.trim();
  if (CSS_CUSTOM_PROP_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (CSS_KEBAB_PROP_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (CSS_CAMEL_PROP_PATTERN.test(trimmed)) {
    return trimmed.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
  }
  return null;
}

function formatCssValue(rawValue: string | number): string | null {
  if (typeof rawValue === "number") {
    if (!Number.isFinite(rawValue)) {
      return null;
    }
    return String(rawValue);
  }
  const trimmed = rawValue.trim();
  if (trimmed.length === 0 || UNSAFE_CSS_VALUE_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function parseStaticCssDeclarations(
  styleInner: string
): Array<{ property: string; value: string }> | null {
  if (/\/\*|\*\/|[{}<>]/.test(styleInner)) {
    return null;
  }
  const declarations: Array<{ property: string; value: string }> = [];
  const rawParts = styleInner.split(";");
  for (const part of rawParts) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      return null;
    }
    const prop = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    const normalizedProp = normalizeCssPropertyName(prop);
    if (!normalizedProp || val.length === 0) {
      return null;
    }
    declarations.push({ property: normalizedProp, value: val });
  }
  return declarations;
}

function resolveVueReplaceClassToken(
  node: ElementNode,
  elRange: Utf16Range,
  templateStartOffset: number,
  content: string,
  payload: ReplaceClassTokenRequest
): ResolvedSubTarget | UnresolvedSubTarget {
  if (hasObjectVBind(node)) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message:
        'Element uses object `v-bind="..."` spread; class may be overridden dynamically. Hand off to an Agent.',
    };
  }

  const staticClassAttrs = findStaticAttributes(node, "class");
  const dynamicClassDirs = findDynamicBindDirectives(node, "class");

  if (staticClassAttrs.length > 1) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message: "Element declares multiple static class attributes.",
    };
  }

  const hasDynamicClass = dynamicClassDirs.length > 0;
  if (staticClassAttrs.length === 0) {
    if (hasDynamicClass) {
      return {
        ok: false,
        code: "DYNAMIC_EXPRESSION",
        message:
          "Element uses dynamic `:class` binding with no static `class` attribute. Hand off to an Agent.",
      };
    }

    const computed = computeVueClassTokenMutation([], payload);
    if (!computed.ok) {
      return computed;
    }
    const spans = findOpeningTagSpans(content, elRange, node.tag);
    if (!spans) {
      return {
        ok: false,
        code: "STALE_ANCHOR",
        message: "Unable to locate Vue opening tag bounds.",
      };
    }
    const insertion = buildVueAttrInsertion(
      content,
      spans,
      `class="${computed.mutation.finalToken}"`
    );
    return {
      ok: true,
      targetRange: insertion.targetRange,
      expectedText: insertion.expectedText,
      replacement: insertion.replacement,
      description: computed.mutation.description,
    };
  }

  const attr = staticClassAttrs[0]!;
  const valueInfo = resolveQuotedAttributeValueRange(
    content,
    templateStartOffset,
    attr
  );
  if (!valueInfo) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message:
        "Static `class` attribute must be a quoted string literal for fast-path editing.",
    };
  }

  const existingTokens = valueInfo.innerText
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  // When dynamic `:class` coexists with static `class`, only allow unambiguous
  // replacement of an existing static token without touching dynamic bindings.
  if (hasDynamicClass) {
    if (!payload.previousToken || !existingTokens.includes(payload.previousToken)) {
      return {
        ok: false,
        code: "DYNAMIC_EXPRESSION",
        message:
          "Element combines static `class` with dynamic `:class`; only explicit replacement of an existing static token is allowed in fast-path.",
      };
    }
    const occurrences = existingTokens.filter(
      (t) => t === payload.previousToken
    ).length;
    if (occurrences !== 1) {
      return {
        ok: false,
        code: "DYNAMIC_EXPRESSION",
        message: `Static token "${payload.previousToken}" is not unique alongside dynamic \`:class\`.`,
      };
    }
  }

  const computed = computeVueClassTokenMutation(existingTokens, payload);
  if (!computed.ok) {
    return computed;
  }

  return {
    ok: true,
    targetRange: valueInfo.innerRange,
    expectedText: valueInfo.innerText,
    replacement: computed.mutation.nextTokens.join(" "),
    description: computed.mutation.description,
  };
}

function resolveVueReplaceStyleProperty(
  node: ElementNode,
  elRange: Utf16Range,
  templateStartOffset: number,
  content: string,
  payload: ReplaceStylePropertyRequest
): ResolvedSubTarget | UnresolvedSubTarget {
  if (hasObjectVBind(node)) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message:
        'Element uses object `v-bind="..."` spread; inline style cannot be edited safely in fast-path.',
    };
  }

  if (findDynamicBindDirectives(node, "style").length > 0) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message:
        "Element uses dynamic `:style` binding; refusing heuristic rewrite. Hand off to an Agent.",
    };
  }

  const normalizedProp = normalizeCssPropertyName(payload.property);
  if (!normalizedProp) {
    return {
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: `Invalid CSS style property name "${payload.property}".`,
    };
  }

  const formattedValue = formatCssValue(payload.nextValue);
  if (formattedValue === null) {
    return {
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: `Invalid or unsafe CSS style value for "${normalizedProp}".`,
    };
  }

  const staticStyleAttrs = findStaticAttributes(node, "style");
  if (staticStyleAttrs.length > 1) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message: "Element declares multiple static style attributes.",
    };
  }

  if (staticStyleAttrs.length === 0) {
    const spans = findOpeningTagSpans(content, elRange, node.tag);
    if (!spans) {
      return {
        ok: false,
        code: "STALE_ANCHOR",
        message: "Unable to locate Vue opening tag bounds.",
      };
    }
    const insertion = buildVueAttrInsertion(
      content,
      spans,
      `style="${normalizedProp}: ${formattedValue}"`
    );
    return {
      ok: true,
      targetRange: insertion.targetRange,
      expectedText: insertion.expectedText,
      replacement: insertion.replacement,
      description: `Add inline style "${normalizedProp}: ${formattedValue}"`,
    };
  }

  const valueInfo = resolveQuotedAttributeValueRange(
    content,
    templateStartOffset,
    staticStyleAttrs[0]!
  );
  if (!valueInfo) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message:
        "Static `style` attribute must be a quoted string literal for fast-path editing.",
    };
  }

  const declarations = parseStaticCssDeclarations(valueInfo.innerText);
  if (!declarations) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message:
        "Unable to parse static `style` declarations deterministically. Hand off to an Agent.",
    };
  }

  const existingIdx = declarations.findIndex(
    (d) => d.property === normalizedProp
  );
  let description: string;
  if (existingIdx !== -1) {
    const prevVal = declarations[existingIdx]!.value;
    declarations[existingIdx] = {
      property: normalizedProp,
      value: formattedValue,
    };
    description = `Update style "${normalizedProp}" from "${prevVal}" to "${formattedValue}"`;
  } else {
    declarations.push({ property: normalizedProp, value: formattedValue });
    description = `Add style "${normalizedProp}: ${formattedValue}"`;
  }

  const trailingSemicolon = valueInfo.innerText.trimEnd().endsWith(";");
  const serialized =
    declarations.map((d) => `${d.property}: ${d.value}`).join("; ") +
    (trailingSemicolon ? ";" : "");

  return {
    ok: true,
    targetRange: valueInfo.innerRange,
    expectedText: valueInfo.innerText,
    replacement: serialized,
    description,
  };
}

function canEditStaticVueText(
  node: ElementNode,
  spans: OpeningTagSpans | null
): { ok: true } | { ok: false; code: "DYNAMIC_EXPRESSION" | "UNSUPPORTED_OPERATION"; message: string } {
  if (!spans || spans.selfClosing || VOID_HTML_TAGS.has(node.tag.toLowerCase())) {
    return {
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: `Cannot edit text content of self-closing or void element <${node.tag}>.`,
    };
  }

  if (hasTextContentDirective(node)) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message:
        "Element uses `v-html` or `v-text` directive; static text replacement is refused.",
    };
  }

  for (const child of node.children) {
    if (
      child.type === NodeTypes.INTERPOLATION ||
      child.type === NodeTypes.COMPOUND_EXPRESSION
    ) {
      return {
        ok: false,
        code: "DYNAMIC_EXPRESSION",
        message:
          "Element contains dynamic Mustache `{{ ... }}` interpolation. Hand off to an Agent.",
      };
    }
    if (child.type !== NodeTypes.TEXT) {
      return {
        ok: false,
        code: "UNSUPPORTED_OPERATION",
        message:
          "Element contains nested elements, comments, or structural directives; refusing text replacement.",
      };
    }
  }

  return { ok: true };
}

function resolveVueReplaceText(
  node: ElementNode,
  elRange: Utf16Range,
  content: string,
  payload: ReplaceTextRequest
): ResolvedSubTarget | UnresolvedSubTarget {
  const spans = findOpeningTagSpans(content, elRange, node.tag);
  const check = canEditStaticVueText(node, spans);
  if (!check.ok) {
    return {
      ok: false,
      code: check.code,
      message: check.message,
    };
  }

  const [, elEnd] = elRange;
  const openTagEnd = spans!.openTagEnd;
  const innerPlusClose = content.slice(openTagEnd, elEnd);
  const closingMatch = new RegExp(`</\\s*${node.tag}\\s*>$`, "i").exec(
    innerPlusClose
  );
  if (!closingMatch) {
    return {
      ok: false,
      code: "STALE_ANCHOR",
      message: `Unable to locate closing </${node.tag}> tag for static text edit.`,
    };
  }

  const closingTagStart = elEnd - closingMatch[0].length;
  if (closingTagStart < openTagEnd) {
    return {
      ok: false,
      code: "STALE_ANCHOR",
      message: "Invalid Vue element text range.",
    };
  }

  const expectedText = content.slice(openTagEnd, closingTagStart);
  const replacement = escapeVueTemplateText(payload.nextText);

  return {
    ok: true,
    targetRange: [openTagEnd, closingTagStart] as const,
    expectedText,
    replacement,
    description: `Update static text inside <${node.tag}>`,
  };
}

/**
 * Vue 3 AST locator implementing `@pev/protocol`'s `AstNodeLocatorPort`.
 * Supports unique structural fingerprint relocation AND v0.2 bounded static fast-path
 * editing (`class`, `style`, static text) inside `<template>` native HTML elements,
 * while honestly degrading dynamic bindings (`:class`, `:style`, `{{ }}`, `v-bind`, `<style scoped>`).
 */
export class VueAstLocator implements AstNodeLocatorPort {
  async findCandidatesByFingerprint(
    relativePath: string,
    content: string,
    anchor: SourceAnchor
  ): Promise<LocatedNodeCandidate[]> {
    const collected = collectVueNativeElementsWithAst(content, relativePath);
    if (!collected.ok) {
      return [];
    }

    const candidates: LocatedNodeCandidate[] = [];
    for (const el of collected.elements) {
      if (el.fingerprint === anchor.fingerprint) {
        candidates.push({
          range: el.range,
          fingerprint: el.fingerprint,
        });
      }
    }
    return candidates;
  }

  async resolveEditSubTarget(
    relativePath: string,
    content: string,
    anchorRange: Utf16Range,
    payload: EditOperationPayload
  ): Promise<ResolvedSubTarget | UnresolvedSubTarget> {
    const collected = collectVueNativeElementsWithAst(content, relativePath);
    if (!collected.ok) {
      return {
        ok: false,
        code: "STALE_ANCHOR",
        message: `Failed to parse Vue SFC "${relativePath}" while resolving edit target.`,
      };
    }

    const [anchorStart, anchorEnd] = anchorRange;
    const matched = collected.elements.find(
      (entry) => entry.range[0] === anchorStart && entry.range[1] === anchorEnd
    );

    if (!matched) {
      return {
        ok: false,
        code: "STALE_ANCHOR",
        message: `No native Vue template element found at range [${anchorStart}, ${anchorEnd}) in "${relativePath}".`,
      };
    }

    switch (payload.operation) {
      case "replace_class_token":
        return resolveVueReplaceClassToken(
          matched.node,
          matched.range,
          matched.templateStartOffset,
          content,
          payload
        );
      case "replace_style_property":
        return resolveVueReplaceStyleProperty(
          matched.node,
          matched.range,
          matched.templateStartOffset,
          content,
          payload
        );
      case "replace_text":
        return resolveVueReplaceText(
          matched.node,
          matched.range,
          content,
          payload
        );
    }
  }
}

/**
 * Evaluates edit capability for a located Vue 3 node.
 * When `options.sourceCode` is provided for an `exact_ast` anchor, enables v0.2 static
 * fast-path capability detection (`replace_class_token`, `replace_style_property`,
 * `replace_text`) while strictly degrading dynamic `:class`, `:style`, `{{ }}`,
 * `v-bind="..."`, `v-html`/`v-text`, and low-confidence anchors.
 */
export function analyzeVueNodeCapability(
  anchor: SourceAnchor,
  options: AnalyzeVueCapabilityOptions
): EditCapability {
  if (anchor.confidence !== "exact_ast") {
    return evaluateEditCapability({
      anchor,
      observedInstances: options.observedInstances,
      staticReferrers: options.staticReferrers,
      supportedOperations: [],
    });
  }

  if (options.sourceCode === undefined) {
    const base = evaluateEditCapability({
      anchor,
      observedInstances: options.observedInstances,
      staticReferrers: options.staticReferrers,
      supportedOperations: [],
    });
    return {
      ...base,
      canPlan: false,
      operations: [],
      reason: VUE_V01_LOCATOR_ONLY_REASON,
    };
  }

  const collected = collectVueNativeElementsWithAst(
    options.sourceCode,
    anchor.file
  );
  if (!collected.ok) {
    const base = evaluateEditCapability({
      anchor,
      observedInstances: options.observedInstances,
      staticReferrers: options.staticReferrers,
      supportedOperations: [],
    });
    return {
      ...base,
      reason: `Unable to parse Vue SFC "${anchor.file}" for capability analysis.`,
    };
  }

  const [anchorStart, anchorEnd] = anchor.range;
  const matched = collected.elements.find(
    (entry) => entry.range[0] === anchorStart && entry.range[1] === anchorEnd
  );
  if (!matched) {
    const base = evaluateEditCapability({
      anchor,
      observedInstances: options.observedInstances,
      staticReferrers: options.staticReferrers,
      supportedOperations: [],
    });
    return {
      ...base,
      reason: `No native Vue template element found at range [${anchorStart}, ${anchorEnd}) in "${anchor.file}".`,
    };
  }

  const node = matched.node;
  const spreadBind = hasObjectVBind(node);
  const staticClassAttrs = findStaticAttributes(node, "class");
  const dynamicClassDirs = findDynamicBindDirectives(node, "class");
  const staticStyleAttrs = findStaticAttributes(node, "style");
  const dynamicStyleDirs = findDynamicBindDirectives(node, "style");

  const hasValidStaticClass =
    staticClassAttrs.length === 1 &&
    resolveQuotedAttributeValueRange(
      options.sourceCode,
      matched.templateStartOffset,
      staticClassAttrs[0]!
    ) !== null;
  const hasValidStaticStyle =
    staticStyleAttrs.length === 1 &&
    (() => {
      const info = resolveQuotedAttributeValueRange(
        options.sourceCode,
        matched.templateStartOffset,
        staticStyleAttrs[0]!
      );
      return info !== null && parseStaticCssDeclarations(info.innerText) !== null;
    })();

  const canReplaceClass =
    !spreadBind &&
    staticClassAttrs.length <= 1 &&
    ((staticClassAttrs.length === 0 && dynamicClassDirs.length === 0) ||
      hasValidStaticClass);

  const canReplaceStyle =
    !spreadBind &&
    dynamicStyleDirs.length === 0 &&
    staticStyleAttrs.length <= 1 &&
    (staticStyleAttrs.length === 0 || hasValidStaticStyle);

  const spans = findOpeningTagSpans(
    options.sourceCode,
    matched.range,
    node.tag
  );
  const textCheck = canEditStaticVueText(node, spans);
  const canReplaceText = textCheck.ok;

  const supportedOperations: EditOperationKind[] = [];
  if (canReplaceClass) {
    supportedOperations.push("replace_class_token");
  }
  if (canReplaceStyle) {
    supportedOperations.push("replace_style_property");
  }
  if (canReplaceText) {
    supportedOperations.push("replace_text");
  }

  const hasDynamicBinding =
    !spreadBind &&
    supportedOperations.length === 0 &&
    (dynamicClassDirs.length > 0 ||
      dynamicStyleDirs.length > 0 ||
      (!textCheck.ok && textCheck.code === "DYNAMIC_EXPRESSION"));

  return evaluateEditCapability({
    anchor,
    observedInstances: options.observedInstances,
    staticReferrers: options.staticReferrers,
    supportedOperations,
    hasDynamicBinding,
    externalClassNamePassed: spreadBind,
  });
}

/**
 * Post-edit Vue 3 SFC syntax validator backed by `@vue/compiler-sfc` (`parse` + `compileTemplate`).
 * Guarantees every Vue fast-path edit compiles cleanly before disk write.
 */
export function createVueSyntaxValidator(): SyntaxValidatorPort {
  return {
    async validate(relativePath: string, content: string) {
      let parsed: ReturnType<typeof parse>;
      try {
        parsed = parse(content, { filename: relativePath });
      } catch (err) {
        return {
          valid: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (parsed.errors.length > 0) {
        const first = parsed.errors[0];
        return {
          valid: false,
          error:
            first instanceof Error
              ? first.message
              : typeof first === "string"
                ? first
                : "Vue SFC parse error",
        };
      }

      const template = parsed.descriptor.template;
      if (template && (!template.lang || template.lang.toLowerCase() === "html")) {
        try {
          const compiled = compileTemplate({
            source: template.content,
            filename: relativePath,
            id: "pev-validate",
          });
          if (compiled.errors.length > 0) {
            const first = compiled.errors[0];
            return {
              valid: false,
              error:
                typeof first === "string"
                  ? first
                  : first instanceof Error
                    ? first.message
                    : "Vue template compile error",
            };
          }
        } catch (err) {
          return {
            valid: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      return { valid: true };
    },
  };
}
