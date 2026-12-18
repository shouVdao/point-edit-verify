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
import { escapeJsxText, evaluateEditCapability } from "@pev/core";
import {
  visitorKeys,
  type Expression,
  type JSXAttribute,
  type JSXElement,
  type JSXOpeningElement,
  type Node,
  type ObjectExpression,
  type ObjectProperty,
  type ObjectPropertyKind,
  type StringLiteral,
  type TemplateLiteral,
} from "oxc-parser";
import {
  collectNativeJsxElements,
  findJsxAttributes,
  hasJsxSpreadAttribute,
  matchStaticArrayJoin,
  matchStaticHelperCall,
  parseReactSource,
  type StaticArrayJoinClassName,
  type StaticHelperClassName,
} from "./ast.js";

export const TAILWIND_RESPONSIVE_PREFIXES = [
  "sm",
  "md",
  "lg",
  "xl",
  "2xl",
] as const;

export type TailwindResponsivePrefix =
  (typeof TAILWIND_RESPONSIVE_PREFIXES)[number];

const RESPONSIVE_PREFIX_SET: ReadonlySet<string> = new Set(
  TAILWIND_RESPONSIVE_PREFIXES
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

const JS_IDENTIFIER_PATTERN = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
const CSS_CUSTOM_PROPERTY_PATTERN = /^--[a-zA-Z0-9_-]+$/;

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

interface ParsedTailwindToken {
  readonly raw: string;
  readonly responsivePrefix: TailwindResponsivePrefix | null;
  readonly otherModifiers: readonly string[];
  readonly utility: string;
  readonly bareToken: string;
  readonly family: string;
}

type StaticClassNameSource =
  | { kind: "missing" }
  | { kind: "string_literal"; literal: StringLiteral; rawInner: string }
  | { kind: "template_literal"; template: TemplateLiteral; rawInner: string }
  | { kind: "array_join"; arrayJoin: StaticArrayJoinClassName }
  | { kind: "static_helper_call"; helperCall: StaticHelperClassName }
  | { kind: "dynamic"; reason: string };

export interface ReactAstLocatorOptions {
  /**
   * Explicit opt-in allowlist of class helper function identifiers (e.g. `["clsx", "twMerge"]`)
   * permitted for provably static string-literal calls. Defaults to `[]` (never guesses `cn()`).
   */
  allowedClassHelpers?: readonly string[];
}

export interface AnalyzeReactCapabilityOptions {
  observedInstances: number;
  staticReferrers: number | null;
  /** Explicit allowlist of static class helper identifiers (defaults to `[]`). */
  allowedClassHelpers?: readonly string[];
}

function isKnownResponsivePrefix(
  value: string
): value is TailwindResponsivePrefix {
  return RESPONSIVE_PREFIX_SET.has(value);
}

/**
 * Splits a Tailwind class token on top-level `:` characters (ignoring colons inside `[...]`).
 * Returns `null` if brackets are unbalanced or nested.
 */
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

/**
 * Strictly validates a single static Tailwind class token for write operations.
 * Rejects whitespace, quotes, braces, invalid syntax, duplicate responsive prefixes,
 * and unsupported/custom modifiers.
 */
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

  let responsivePrefix: TailwindResponsivePrefix | null = null;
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

/**
 * Leniently inspects an existing class token already present in source code
 * to identify responsive prefixes and utility families without failing on
 * custom non-Tailwind semantic class names.
 */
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
  let responsivePrefix: TailwindResponsivePrefix | null = null;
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

function classifyClassNameAttribute(
  opening: JSXOpeningElement,
  content: string,
  allowedClassHelpers?: readonly string[]
): StaticClassNameSource {
  const attrs = findJsxAttributes(opening, "className");
  if (attrs.length === 0) {
    return { kind: "missing" };
  }
  if (attrs.length > 1) {
    return {
      kind: "dynamic",
      reason: "Element declares multiple className attributes.",
    };
  }

  const attr = attrs[0]!;
  const val = attr.value;
  if (!val) {
    return {
      kind: "dynamic",
      reason: "className attribute has no static string value.",
    };
  }

  if (val.type === "Literal" && typeof val.value === "string") {
    const rawInner = content.slice(val.start + 1, val.end - 1);
    return { kind: "string_literal", literal: val, rawInner };
  }

  if (val.type === "JSXExpressionContainer") {
    const expr = val.expression;
    if (expr.type === "JSXEmptyExpression") {
      return {
        kind: "dynamic",
        reason: "className contains an empty JSX expression.",
      };
    }
    if (expr.type === "Literal" && typeof expr.value === "string") {
      const rawInner = content.slice(expr.start + 1, expr.end - 1);
      return { kind: "string_literal", literal: expr, rawInner };
    }
    if (
      expr.type === "TemplateLiteral" &&
      expr.expressions.length === 0 &&
      expr.quasis.length === 1
    ) {
      const rawInner = content.slice(expr.start + 1, expr.end - 1);
      return { kind: "template_literal", template: expr, rawInner };
    }
    const arrayJoin = matchStaticArrayJoin(expr);
    if (arrayJoin) {
      return { kind: "array_join", arrayJoin };
    }
    const helperCall = matchStaticHelperCall(expr, allowedClassHelpers);
    if (helperCall) {
      return { kind: "static_helper_call", helperCall };
    }
    return {
      kind: "dynamic",
      reason: `className uses a dynamic "${expr.type}" expression; refusing heuristic rewrite.`,
    };
  }

  return {
    kind: "dynamic",
    reason: "className is not a statically editable string form.",
  };
}

function buildAttributeInsertion(
  opening: JSXOpeningElement,
  content: string,
  attrSnippet: string
): { targetRange: Utf16Range; expectedText: string; replacement: string } {
  const closeLen = opening.selfClosing ? 2 : 1;
  const insertPos = opening.end - closeLen;
  const prevChar = insertPos > 0 ? content[insertPos - 1] : undefined;
  const hasTrailingSpaceBeforeClose = prevChar === " " || prevChar === "\t";
  const replacement = hasTrailingSpaceBeforeClose
    ? `${attrSnippet} `
    : ` ${attrSnippet}`;

  return {
    targetRange: [insertPos, insertPos] as const,
    expectedText: "",
    replacement,
  };
}

interface ComputedClassMutation {
  readonly nextTokens: readonly string[];
  readonly finalToken: string;
  readonly replacedToken: string | null;
  readonly description: string;
}

function computeClassTokenMutation(
  existingTokens: readonly string[],
  payload: ReplaceClassTokenRequest
):
  | { ok: true; mutation: ComputedClassMutation }
  | UnresolvedSubTarget {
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
      message: `Unsupported Tailwind breakpoint prefix "${payload.breakpointPrefix}". Supported prefixes: ${TAILWIND_RESPONSIVE_PREFIXES.join(", ")}.`,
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

  // Strict Tailwind responsive intent discipline: never guess when breakpoints are involved.
  if (!payload.responsiveIntent) {
    if (
      parsedNext.responsivePrefix !== null ||
      (parsedPrev !== null && parsedPrev.responsivePrefix !== null) ||
      payload.breakpointPrefix !== undefined ||
      hasResponsiveConflictInExisting
    ) {
      return {
        ok: false,
        code: "RESPONSIVE_INTENT_REQUIRED",
        message:
          "Responsive Tailwind breakpoint classes are involved; explicit responsiveIntent ('base' | 'active_breakpoint' | 'add_breakpoint_override') is required.",
      };
    }

    // Plain non-responsive edit.
    const finalToken = parsedNext.raw;
    const { nextTokens, replacedToken } = applyBaseReplacement(
      existingTokens,
      parsedPrev?.raw ?? null,
      finalToken
    );
    return {
      ok: true,
      mutation: {
        nextTokens,
        finalToken,
        replacedToken,
        description: replacedToken
          ? `Replace class "${replacedToken}" with "${finalToken}"`
          : `Add class "${finalToken}"`,
      },
    };
  }

  switch (payload.responsiveIntent) {
    case "base": {
      if (parsedNext.responsivePrefix !== null) {
        return {
          ok: false,
          code: "UNSUPPORTED_OPERATION",
          message: `Cannot apply breakpoint-prefixed token "${parsedNext.raw}" with responsiveIntent "base".`,
        };
      }
      if (parsedPrev && parsedPrev.responsivePrefix !== null) {
        return {
          ok: false,
          code: "UNSUPPORTED_OPERATION",
          message: `Cannot target breakpoint-prefixed previousToken "${parsedPrev.raw}" with responsiveIntent "base".`,
        };
      }
      const finalToken = parsedNext.raw;
      const { nextTokens, replacedToken } = applyBaseReplacement(
        existingTokens,
        parsedPrev?.raw ?? null,
        finalToken
      );
      return {
        ok: true,
        mutation: {
          nextTokens,
          finalToken,
          replacedToken,
          description: replacedToken
            ? `Replace base class "${replacedToken}" with "${finalToken}"`
            : `Add base class "${finalToken}"`,
        },
      };
    }

    case "active_breakpoint": {
      const bp = payload.breakpointPrefix;
      if (!bp || !isKnownResponsivePrefix(bp)) {
        return {
          ok: false,
          code: "RESPONSIVE_INTENT_REQUIRED",
          message:
            'responsiveIntent "active_breakpoint" requires a valid breakpointPrefix (sm | md | lg | xl | 2xl).',
        };
      }
      if (
        parsedNext.responsivePrefix !== null &&
        parsedNext.responsivePrefix !== bp
      ) {
        return {
          ok: false,
          code: "UNSUPPORTED_OPERATION",
          message: `nextToken "${parsedNext.raw}" has responsive prefix "${parsedNext.responsivePrefix}:" which conflicts with breakpointPrefix "${bp}:".`,
        };
      }
      if (
        parsedPrev &&
        parsedPrev.responsivePrefix !== null &&
        parsedPrev.responsivePrefix !== bp
      ) {
        return {
          ok: false,
          code: "UNSUPPORTED_OPERATION",
          message: `previousToken "${parsedPrev.raw}" has responsive prefix "${parsedPrev.responsivePrefix}:" which conflicts with breakpointPrefix "${bp}:".`,
        };
      }

      const finalToken = `${bp}:${parsedNext.bareToken}`;
      const expectedPrevToken = parsedPrev
        ? `${bp}:${parsedPrev.bareToken}`
        : null;

      let matchIndex = -1;
      if (expectedPrevToken !== null) {
        matchIndex = existingTokens.indexOf(expectedPrevToken);
      }
      if (matchIndex === -1) {
        matchIndex = inspectedExisting.findIndex(
          (tok) =>
            tok.responsivePrefix === bp &&
            tok.family === parsedNext.family &&
            sameModifiers(tok.otherModifiers, parsedNext.otherModifiers)
        );
      }

      if (matchIndex !== -1) {
        const replacedToken = existingTokens[matchIndex]!;
        const nextTokens = replaceAtIndexDeduplicated(
          existingTokens,
          matchIndex,
          finalToken
        );
        return {
          ok: true,
          mutation: {
            nextTokens,
            finalToken,
            replacedToken,
            description: `Replace ${bp}: breakpoint class "${replacedToken}" with "${finalToken}"`,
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
          description: `Add ${bp}: breakpoint class "${finalToken}"`,
        },
      };
    }

    case "add_breakpoint_override": {
      const bp = payload.breakpointPrefix;
      if (!bp || !isKnownResponsivePrefix(bp)) {
        return {
          ok: false,
          code: "RESPONSIVE_INTENT_REQUIRED",
          message:
            'responsiveIntent "add_breakpoint_override" requires a valid breakpointPrefix (sm | md | lg | xl | 2xl).',
        };
      }
      if (
        parsedNext.responsivePrefix !== null &&
        parsedNext.responsivePrefix !== bp
      ) {
        return {
          ok: false,
          code: "UNSUPPORTED_OPERATION",
          message: `nextToken "${parsedNext.raw}" has responsive prefix "${parsedNext.responsivePrefix}:" which conflicts with breakpointPrefix "${bp}:".`,
        };
      }

      const finalToken = `${bp}:${parsedNext.bareToken}`;
      const existingOverrideIdx = inspectedExisting.findIndex(
        (tok) =>
          tok.responsivePrefix === bp &&
          tok.family === parsedNext.family &&
          sameModifiers(tok.otherModifiers, parsedNext.otherModifiers)
      );

      if (existingOverrideIdx !== -1) {
        const replacedToken = existingTokens[existingOverrideIdx]!;
        const nextTokens = replaceAtIndexDeduplicated(
          existingTokens,
          existingOverrideIdx,
          finalToken
        );
        return {
          ok: true,
          mutation: {
            nextTokens,
            finalToken,
            replacedToken,
            description: `Update ${bp}: breakpoint override "${replacedToken}" to "${finalToken}"`,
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
          description: `Add ${bp}: breakpoint override "${finalToken}" preserving base classes`,
        },
      };
    }
  }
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

function applyBaseReplacement(
  tokens: readonly string[],
  previousToken: string | null,
  finalToken: string
): { nextTokens: string[]; replacedToken: string | null } {
  if (previousToken !== null) {
    const idx = tokens.indexOf(previousToken);
    if (idx !== -1) {
      return {
        nextTokens: replaceAtIndexDeduplicated(tokens, idx, finalToken),
        replacedToken: previousToken,
      };
    }
  }
  if (tokens.includes(finalToken)) {
    return { nextTokens: [...tokens], replacedToken: null };
  }
  return { nextTokens: [...tokens, finalToken], replacedToken: null };
}

function resolveReplaceClassToken(
  element: JSXElement,
  content: string,
  payload: ReplaceClassTokenRequest,
  allowedClassHelpers?: readonly string[]
): ResolvedSubTarget | UnresolvedSubTarget {
  const opening = element.openingElement;

  if (hasJsxSpreadAttribute(opening)) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message:
        "Element uses JSX spread props; className may be overridden externally.",
    };
  }

  const classSource = classifyClassNameAttribute(
    opening,
    content,
    allowedClassHelpers
  );
  if (classSource.kind === "dynamic") {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message: classSource.reason,
    };
  }

  if (classSource.kind === "missing") {
    const computed = computeClassTokenMutation([], payload);
    if (!computed.ok) {
      return computed;
    }
    const insertion = buildAttributeInsertion(
      opening,
      content,
      `className="${computed.mutation.finalToken}"`
    );
    return {
      ok: true,
      targetRange: insertion.targetRange,
      expectedText: insertion.expectedText,
      replacement: insertion.replacement,
      description: computed.mutation.description,
    };
  }

  if (
    classSource.kind === "string_literal" ||
    classSource.kind === "template_literal"
  ) {
    const node =
      classSource.kind === "string_literal"
        ? classSource.literal
        : classSource.template;
    const innerStart = node.start + 1;
    const innerEnd = node.end - 1;
    const rawInner = classSource.rawInner;
    const existingTokens = rawInner.trim().split(/\s+/).filter(Boolean);

    const computed = computeClassTokenMutation(existingTokens, payload);
    if (!computed.ok) {
      return computed;
    }

    return {
      ok: true,
      targetRange: [innerStart, innerEnd] as const,
      expectedText: rawInner,
      replacement: computed.mutation.nextTokens.join(" "),
      description: computed.mutation.description,
    };
  }

  // Static array join OR explicit allowlisted static helper call (e.g. clsx("px-4", "py-2"))
  const containerStart =
    classSource.kind === "array_join"
      ? classSource.arrayJoin.array.start + 1
      : content.indexOf("(", classSource.helperCall.call.callee.end) + 1;
  const containerEnd =
    classSource.kind === "array_join"
      ? classSource.arrayJoin.array.end - 1
      : classSource.helperCall.call.end - 1;
  const elements =
    classSource.kind === "array_join"
      ? classSource.arrayJoin.elements
      : classSource.helperCall.args;
  const elementTokenLists = elements.map((el) =>
    el.value.trim().split(/\s+/).filter(Boolean)
  );
  const flatTokens = elementTokenLists.flat();

  const computed = computeClassTokenMutation(flatTokens, payload);
  if (!computed.ok) {
    return computed;
  }

  const { replacedToken, finalToken, description } = computed.mutation;

  if (replacedToken !== null) {
    const matchingElementIndices: number[] = [];
    for (let i = 0; i < elementTokenLists.length; i += 1) {
      if (elementTokenLists[i]!.includes(replacedToken)) {
        matchingElementIndices.push(i);
      }
    }

    // Replace strictly inside the matching element string literal when unique.
    if (
      matchingElementIndices.length === 1 &&
      !flatTokens.some(
        (tok, idx) => tok === finalToken && flatTokens[idx] !== replacedToken
      )
    ) {
      const elIdx = matchingElementIndices[0]!;
      const targetEl = elements[elIdx]!;
      const innerStart = targetEl.start + 1;
      const innerEnd = targetEl.end - 1;
      const rawInner = content.slice(innerStart, innerEnd);
      const localTokens = elementTokenLists[elIdx]!;
      const localIdx = localTokens.indexOf(replacedToken);
      const updatedLocal = replaceAtIndexDeduplicated(
        localTokens,
        localIdx,
        finalToken
      );

      return {
        ok: true,
        targetRange: [innerStart, innerEnd] as const,
        expectedText: rawInner,
        replacement: updatedLocal.join(" "),
        description,
      };
    }

    // Fallback when deduplicating across multiple items: rewrite only the inner list range.
    const quote = detectQuoteStyle(content, elements[0]);
    const expectedText = content.slice(containerStart, containerEnd);
    const replacement = computed.mutation.nextTokens
      .map((tok) => `${quote}${tok}${quote}`)
      .join(", ");

    return {
      ok: true,
      targetRange: [containerStart, containerEnd] as const,
      expectedText,
      replacement,
      description,
    };
  }

  // Appending a new token to the array/helper argument list.
  if (flatTokens.includes(finalToken)) {
    const expectedText = content.slice(containerStart, containerEnd);
    return {
      ok: true,
      targetRange: [containerStart, containerEnd] as const,
      expectedText,
      replacement: expectedText,
      description,
    };
  }

  const quote = detectQuoteStyle(content, elements[0]);
  if (elements.length === 0) {
    return {
      ok: true,
      targetRange: [containerStart, containerEnd] as const,
      expectedText: content.slice(containerStart, containerEnd),
      replacement: `${quote}${finalToken}${quote}`,
      description,
    };
  }

  const lastEl = elements[elements.length - 1]!;
  const trailingSlice = content.slice(lastEl.end, containerEnd);
  const trailingCommaIdx = trailingSlice.indexOf(",");
  if (trailingCommaIdx !== -1) {
    const insertPos = lastEl.end + trailingCommaIdx + 1;
    return {
      ok: true,
      targetRange: [insertPos, insertPos] as const,
      expectedText: "",
      replacement: ` ${quote}${finalToken}${quote},`,
      description,
    };
  }

  return {
    ok: true,
    targetRange: [lastEl.end, lastEl.end] as const,
    expectedText: "",
    replacement: `, ${quote}${finalToken}${quote}`,
    description,
  };
}

function detectQuoteStyle(
  content: string,
  sample: StringLiteral | undefined
): '"' | "'" {
  if (!sample) {
    return '"';
  }
  return content[sample.start] === "'" ? "'" : '"';
}

function formatStylePropertyKey(property: string): string | null {
  if (JS_IDENTIFIER_PATTERN.test(property)) {
    return property;
  }
  if (CSS_CUSTOM_PROPERTY_PATTERN.test(property)) {
    return JSON.stringify(property);
  }
  return null;
}

function formatStylePropertyValue(
  nextValue: string | number,
  preferredQuote: '"' | "'" = '"'
): string | null {
  if (typeof nextValue === "number") {
    if (!Number.isFinite(nextValue)) {
      return null;
    }
    return String(nextValue);
  }
  if (typeof nextValue === "string") {
    if (
      preferredQuote === "'" &&
      !/['\\\r\n\u2028\u2029]/.test(nextValue)
    ) {
      return `'${nextValue}'`;
    }
    return JSON.stringify(nextValue);
  }
  return null;
}

function isStaticStyleValueNode(expr: Expression): boolean {
  if (
    expr.type === "Literal" &&
    (typeof expr.value === "string" || typeof expr.value === "number")
  ) {
    return true;
  }
  if (
    expr.type === "UnaryExpression" &&
    (expr.operator === "-" || expr.operator === "+") &&
    expr.argument.type === "Literal" &&
    typeof expr.argument.value === "number"
  ) {
    return true;
  }
  return false;
}

function isInitObjectProperty(
  prop: ObjectPropertyKind
): prop is ObjectProperty {
  return (
    prop.type === "Property" &&
    prop.kind === "init" &&
    prop.method === false
  );
}

function getStaticObjectPropertyKeyName(prop: ObjectProperty): string | null {
  if (prop.computed) {
    return null;
  }
  if (prop.key.type === "Identifier") {
    return prop.key.name;
  }
  if (
    prop.key.type === "Literal" &&
    (typeof prop.key.value === "string" || typeof prop.key.value === "number")
  ) {
    return String(prop.key.value);
  }
  return null;
}

function detectLineIndentAt(content: string, offset: number): string {
  const lineStart = content.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  const linePrefix = content.slice(lineStart, offset);
  const indentMatch = /^([ \t]*)/.exec(linePrefix);
  return indentMatch?.[1] ?? "";
}

function resolveReplaceStyleProperty(
  element: JSXElement,
  content: string,
  payload: ReplaceStylePropertyRequest
): ResolvedSubTarget | UnresolvedSubTarget {
  const opening = element.openingElement;

  if (hasJsxSpreadAttribute(opening)) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message:
        "Element uses JSX spread props; inline style may be overridden externally.",
    };
  }

  const formattedKey = formatStylePropertyKey(payload.property);
  if (!formattedKey) {
    return {
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: `Invalid React inline style property name "${payload.property}".`,
    };
  }

  const defaultFormattedVal = formatStylePropertyValue(payload.nextValue);
  if (defaultFormattedVal === null) {
    return {
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: `Invalid inline style value for "${payload.property}".`,
    };
  }

  const styleAttrs = findJsxAttributes(opening, "style");
  if (styleAttrs.length > 1) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message: "Element declares multiple style attributes.",
    };
  }

  if (styleAttrs.length === 0) {
    const insertion = buildAttributeInsertion(
      opening,
      content,
      `style={{ ${formattedKey}: ${defaultFormattedVal} }}`
    );
    return {
      ok: true,
      targetRange: insertion.targetRange,
      expectedText: insertion.expectedText,
      replacement: insertion.replacement,
      description: `Add inline style ${payload.property}: ${defaultFormattedVal}`,
    };
  }

  const styleAttr = styleAttrs[0]!;
  if (
    !styleAttr.value ||
    styleAttr.value.type !== "JSXExpressionContainer" ||
    styleAttr.value.expression.type !== "ObjectExpression"
  ) {
    return {
      ok: false,
      code: "DYNAMIC_EXPRESSION",
      message:
        "style attribute is not a static inline object literal (style={{ ... }}).",
    };
  }

  const objExpr: ObjectExpression = styleAttr.value.expression;
  let existingProp: ObjectProperty | null = null;

  for (const prop of objExpr.properties) {
    if (prop.type === "SpreadElement") {
      return {
        ok: false,
        code: "DYNAMIC_EXPRESSION",
        message:
          "Inline style object uses spread syntax (...); refusing heuristic edit.",
      };
    }
    if (prop.computed) {
      return {
        ok: false,
        code: "DYNAMIC_EXPRESSION",
        message:
          "Inline style object contains a computed property key; refusing heuristic edit.",
      };
    }
    if (!isInitObjectProperty(prop)) {
      return {
        ok: false,
        code: "DYNAMIC_EXPRESSION",
        message:
          "Inline style object contains a method or accessor property; refusing heuristic edit.",
      };
    }
    const keyName = getStaticObjectPropertyKeyName(prop);
    if (keyName === payload.property) {
      existingProp = prop;
    }
  }

  if (existingProp) {
    if (existingProp.shorthand || !isStaticStyleValueNode(existingProp.value)) {
      return {
        ok: false,
        code: "DYNAMIC_EXPRESSION",
        message: `Inline style property "${payload.property}" is driven by a dynamic expression.`,
      };
    }

    const existingSlice = content.slice(
      existingProp.value.start,
      existingProp.value.end
    );
    const preferredQuote: '"' | "'" =
      existingSlice.startsWith("'") ? "'" : '"';
    const replacement = formatStylePropertyValue(
      payload.nextValue,
      preferredQuote
    )!;

    return {
      ok: true,
      targetRange: [existingProp.value.start, existingProp.value.end] as const,
      expectedText: existingSlice,
      replacement,
      description: `Update inline style ${payload.property} to ${replacement}`,
    };
  }

  // Insert new static property inside existing style={{ ... }}.
  if (objExpr.properties.length === 0) {
    const innerStart = objExpr.start + 1;
    const innerEnd = objExpr.end - 1;
    return {
      ok: true,
      targetRange: [innerStart, innerEnd] as const,
      expectedText: content.slice(innerStart, innerEnd),
      replacement: ` ${formattedKey}: ${defaultFormattedVal} `,
      description: `Add inline style ${payload.property}: ${defaultFormattedVal}`,
    };
  }

  const lastProp = objExpr.properties[objExpr.properties.length - 1]!;
  const trailingSlice = content.slice(lastProp.end, objExpr.end - 1);
  const commaIdx = trailingSlice.indexOf(",");
  const objSlice = content.slice(objExpr.start, objExpr.end);
  const isMultiline = /\r?\n/.test(objSlice);

  if (isMultiline) {
    const eol = objSlice.includes("\r\n") ? "\r\n" : "\n";
    const indent = detectLineIndentAt(content, lastProp.start);
    if (commaIdx !== -1) {
      const insertPos = lastProp.end + commaIdx + 1;
      return {
        ok: true,
        targetRange: [insertPos, insertPos] as const,
        expectedText: "",
        replacement: `${eol}${indent}${formattedKey}: ${defaultFormattedVal},`,
        description: `Add inline style ${payload.property}: ${defaultFormattedVal}`,
      };
    }
    return {
      ok: true,
      targetRange: [lastProp.end, lastProp.end] as const,
      expectedText: "",
      replacement: `,${eol}${indent}${formattedKey}: ${defaultFormattedVal}`,
      description: `Add inline style ${payload.property}: ${defaultFormattedVal}`,
    };
  }

  if (commaIdx !== -1) {
    const insertPos = lastProp.end + commaIdx + 1;
    return {
      ok: true,
      targetRange: [insertPos, insertPos] as const,
      expectedText: "",
      replacement: ` ${formattedKey}: ${defaultFormattedVal},`,
      description: `Add inline style ${payload.property}: ${defaultFormattedVal}`,
    };
  }

  return {
    ok: true,
    targetRange: [lastProp.end, lastProp.end] as const,
    expectedText: "",
    replacement: `, ${formattedKey}: ${defaultFormattedVal}`,
    description: `Add inline style ${payload.property}: ${defaultFormattedVal}`,
  };
}

function resolveReplaceText(
  element: JSXElement,
  content: string,
  payload: ReplaceTextRequest
): ResolvedSubTarget | UnresolvedSubTarget {
  if (element.openingElement.selfClosing || !element.closingElement) {
    return {
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: "Cannot replace text inside a self-closing JSX element.",
    };
  }

  for (const child of element.children) {
    if (
      child.type === "JSXExpressionContainer" ||
      child.type === "JSXSpreadChild"
    ) {
      return {
        ok: false,
        code: "DYNAMIC_EXPRESSION",
        message:
          "Element contains a dynamic JSX expression child; cannot safely replace as static text.",
      };
    }
    if (child.type === "JSXElement" || child.type === "JSXFragment") {
      return {
        ok: false,
        code: "UNSUPPORTED_OPERATION",
        message:
          "Element contains nested JSX elements; cannot safely replace as plain text.",
      };
    }
  }

  const shouldEscape = payload.escapeJsxText !== false;
  const replacement = shouldEscape
    ? escapeJsxText(payload.nextText)
    : payload.nextText;

  if (element.children.length === 0) {
    const insertStart = element.openingElement.end;
    const insertEnd = element.closingElement.start;
    return {
      ok: true,
      targetRange: [insertStart, insertEnd] as const,
      expectedText: content.slice(insertStart, insertEnd),
      replacement,
      description: `Set text to "${payload.nextText}"`,
    };
  }

  const firstChild = element.children[0]!;
  const lastChild = element.children[element.children.length - 1]!;
  const spanStart = firstChild.start;
  const spanEnd = lastChild.end;
  const rawText = content.slice(spanStart, spanEnd);

  // Preserve outer multi-line indentation whitespace when text contains non-whitespace content.
  if (rawText.trim().length > 0 && /\r?\n/.test(rawText)) {
    const leadingMatch = /^([ \t]*(?:\r?\n[ \t]*)+)/.exec(rawText);
    const trailingMatch = /((?:\r?\n[ \t]*)+)$/.exec(rawText);
    const leadingLen = leadingMatch?.[1]?.length ?? 0;
    const trailingLen = trailingMatch?.[1]?.length ?? 0;
    const targetStart = spanStart + leadingLen;
    const targetEnd = spanEnd - trailingLen;

    if (targetStart <= targetEnd) {
      return {
        ok: true,
        targetRange: [targetStart, targetEnd] as const,
        expectedText: content.slice(targetStart, targetEnd),
        replacement,
        description: `Update text to "${payload.nextText}"`,
      };
    }
  }

  return {
    ok: true,
    targetRange: [spanStart, spanEnd] as const,
    expectedText: rawText,
    replacement,
    description: `Update text to "${payload.nextText}"`,
  };
}

function isAstNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof (value as { type: unknown }).type === "string"
  );
}

/**
 * Checks whether a dynamic `className` expression appears to pass through
 * an external `className` prop (e.g. `className={props.className}`, `className={className}`,
 * or `className={cn("px-4", props.className)}`).
 */
function expressionUsesExternalClassName(expr: Expression): boolean {
  if (expr.type === "Identifier" || expr.type === "MemberExpression") {
    return true;
  }

  let found = false;
  const visit = (node: Node): void => {
    if (found) {
      return;
    }
    if (node.type === "Identifier" && node.name === "className") {
      found = true;
      return;
    }
    if (
      node.type === "MemberExpression" &&
      !node.computed &&
      node.property.type === "Identifier" &&
      node.property.name === "className"
    ) {
      found = true;
      return;
    }

    const keys = visitorKeys[node.type];
    if (!keys) {
      return;
    }
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const val = record[key];
      if (Array.isArray(val)) {
        for (const item of val) {
          if (isAstNode(item)) {
            visit(item);
          }
        }
      } else if (isAstNode(val)) {
        visit(val);
      }
    }
  };

  visit(expr);
  return found;
}

function isStaticStyleAttribute(attr: JSXAttribute): boolean {
  if (
    !attr.value ||
    attr.value.type !== "JSXExpressionContainer" ||
    attr.value.expression.type !== "ObjectExpression"
  ) {
    return false;
  }
  const obj = attr.value.expression;
  for (const prop of obj.properties) {
    if (prop.type === "SpreadElement" || prop.computed) {
      return false;
    }
    if (
      !isInitObjectProperty(prop) ||
      prop.shorthand ||
      !isStaticStyleValueNode(prop.value)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * React AST locator implementing `@pev/protocol`'s `AstNodeLocatorPort`.
 * Uses `oxc-parser` with direct UTF-16 code unit spans for exact relocation and
 * sub-node target resolution.
 */
export class ReactAstLocator implements AstNodeLocatorPort {
  private readonly allowedClassHelpers: readonly string[];

  constructor(options: ReactAstLocatorOptions = {}) {
    this.allowedClassHelpers = options.allowedClassHelpers
      ? [...options.allowedClassHelpers]
      : [];
  }

  async findCandidatesByFingerprint(
    relativePath: string,
    content: string,
    anchor: SourceAnchor
  ): Promise<LocatedNodeCandidate[]> {
    const parsed = parseReactSource(relativePath, content);
    if (!parsed.ok || !parsed.program) {
      return [];
    }

    const nativeElements = collectNativeJsxElements(parsed.program);
    const candidates: LocatedNodeCandidate[] = [];

    for (const entry of nativeElements) {
      if (entry.fingerprint === anchor.fingerprint) {
        candidates.push({
          range: [entry.element.start, entry.element.end] as const,
          fingerprint: entry.fingerprint,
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
    const parsed = parseReactSource(relativePath, content);
    if (!parsed.ok || !parsed.program) {
      return {
        ok: false,
        code: "STALE_ANCHOR",
        message: `Failed to parse "${relativePath}" while resolving edit target.`,
      };
    }

    const [anchorStart, anchorEnd] = anchorRange;
    const nativeElements = collectNativeJsxElements(parsed.program);
    const matched = nativeElements.find(
      (entry) =>
        entry.element.start === anchorStart && entry.element.end === anchorEnd
    );

    if (!matched) {
      return {
        ok: false,
        code: "STALE_ANCHOR",
        message: `No native JSX element found at range [${anchorStart}, ${anchorEnd}) in "${relativePath}".`,
      };
    }

    switch (payload.operation) {
      case "replace_class_token":
        return resolveReplaceClassToken(
          matched.element,
          content,
          payload,
          this.allowedClassHelpers
        );
      case "replace_style_property":
        return resolveReplaceStyleProperty(matched.element, content, payload);
      case "replace_text":
        return resolveReplaceText(matched.element, content, payload);
    }
  }
}

/**
 * Analyzes a located native React JSX element and returns a protocol `EditCapability`
 * via `@pev/core`'s `evaluateEditCapability`.
 */
export function analyzeReactNodeCapability(
  content: string,
  anchor: SourceAnchor,
  options: AnalyzeReactCapabilityOptions
): EditCapability {
  if (anchor.confidence !== "exact_ast") {
    return evaluateEditCapability({
      anchor,
      observedInstances: options.observedInstances,
      staticReferrers: options.staticReferrers,
      supportedOperations: [],
    });
  }

  const parsed = parseReactSource(anchor.file, content);
  if (!parsed.ok || !parsed.program) {
    const base = evaluateEditCapability({
      anchor,
      observedInstances: options.observedInstances,
      staticReferrers: options.staticReferrers,
      supportedOperations: [],
    });
    return {
      ...base,
      reason: `Unable to parse "${anchor.file}" for capability analysis.`,
    };
  }

  const [anchorStart, anchorEnd] = anchor.range;
  const matched = collectNativeJsxElements(parsed.program).find(
    (entry) =>
      entry.element.start === anchorStart && entry.element.end === anchorEnd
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
      reason: `No native JSX element found at range [${anchorStart}, ${anchorEnd}) in "${anchor.file}".`,
    };
  }

  const element = matched.element;
  const opening = element.openingElement;
  const hasSpread = hasJsxSpreadAttribute(opening);

  const classAttrs = findJsxAttributes(opening, "className");
  const classSource = classifyClassNameAttribute(
    opening,
    content,
    options.allowedClassHelpers
  );

  let externalClassNamePassed = hasSpread;
  if (!externalClassNamePassed && classSource.kind === "dynamic" && classAttrs.length === 1) {
    const attrVal = classAttrs[0]?.value;
    if (
      attrVal &&
      attrVal.type === "JSXExpressionContainer" &&
      attrVal.expression.type !== "JSXEmptyExpression"
    ) {
      externalClassNamePassed = expressionUsesExternalClassName(
        attrVal.expression
      );
    }
  }

  const styleAttrs = findJsxAttributes(opening, "style");
  const hasExplicitStyle = styleAttrs.length > 0;
  const hasStaticExplicitStyle =
    styleAttrs.length === 1 && isStaticStyleAttribute(styleAttrs[0]!);
  const hasDynamicExplicitStyle = hasExplicitStyle && !hasStaticExplicitStyle;

  const hasDynamicClass = classSource.kind === "dynamic";
  const hasStaticClass =
    classSource.kind === "string_literal" ||
    classSource.kind === "template_literal" ||
    classSource.kind === "array_join" ||
    classSource.kind === "static_helper_call";

  let hasDynamicChildren = false;
  let hasNestedElements = false;
  for (const child of element.children) {
    if (
      child.type === "JSXExpressionContainer" ||
      child.type === "JSXSpreadChild"
    ) {
      hasDynamicChildren = true;
    } else if (child.type === "JSXElement" || child.type === "JSXFragment") {
      hasNestedElements = true;
    }
  }

  const canReplaceText =
    !opening.selfClosing &&
    element.closingElement !== null &&
    !hasDynamicChildren &&
    !hasNestedElements;

  const canReplaceClass = !hasSpread && !hasDynamicClass;
  const canReplaceStyle =
    !hasSpread &&
    (hasStaticExplicitStyle || (!hasExplicitStyle && !hasDynamicClass));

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
    !externalClassNamePassed &&
    supportedOperations.length === 0 &&
    (hasDynamicClass || hasDynamicExplicitStyle || hasDynamicChildren || (!hasStaticClass && hasDynamicChildren));

  return evaluateEditCapability({
    anchor,
    observedInstances: options.observedInstances,
    staticReferrers: options.staticReferrers,
    supportedOperations,
    hasDynamicBinding,
    externalClassNamePassed,
  });
}

/**
 * Post-edit syntax validator backed by `oxc-parser` for `@pev/core`'s `EditTransactionEngine`.
 */
export function createReactSyntaxValidator(): SyntaxValidatorPort {
  return {
    async validate(relativePath: string, content: string) {
      const parsed = parseReactSource(relativePath, content);
      if (parsed.ok) {
        return { valid: true };
      }
      const firstError = parsed.errors[0]?.message ?? "Syntax error";
      return {
        valid: false,
        error: firstError,
      };
    },
  };
}
