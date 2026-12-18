import {
  parseSync,
  visitorKeys,
  type ArrayExpression,
  type CallExpression,
  type Expression,
  type JSXAttribute,
  type JSXElement,
  type JSXElementName,
  type JSXOpeningElement,
  type Node,
  type OxcError,
  type Program,
  type StringLiteral,
} from "oxc-parser";

export const NATIVE_HTML_TAG_PATTERN = /^[a-z][a-z0-9-]*$/;

export type OxcParserLang = "tsx" | "jsx" | "ts" | "dts";

export interface ParsedReactSource {
  ok: boolean;
  program: Program | null;
  errors: OxcError[];
}

export interface ReactElementContext {
  readonly scopePath: readonly string[];
  readonly ancestorTags: readonly string[];
}

export interface CollectedNativeJsxElement {
  readonly element: JSXElement;
  readonly tagName: string;
  readonly scopePath: readonly string[];
  readonly ancestorTags: readonly string[];
  readonly fingerprint: string;
}

export interface StaticArrayJoinClassName {
  readonly array: ArrayExpression;
  readonly elements: readonly StringLiteral[];
}

export interface StaticHelperClassName {
  readonly call: CallExpression;
  readonly helperName: string;
  readonly args: readonly StringLiteral[];
}

/**
 * Normalizes a file path to POSIX forward slashes without altering relative structure.
 */
export function normalizePosixPath(file: string): string {
  return file.replaceAll("\\", "/");
}

/**
 * Infers the `oxc-parser` language mode from a filename (ignoring query/hash suffixes).
 */
export function inferOxcLang(file: string): OxcParserLang {
  const cleanPath = (file.split(/[?#]/, 1)[0] ?? file).toLowerCase();
  if (
    cleanPath.endsWith(".d.ts") ||
    cleanPath.endsWith(".d.mts") ||
    cleanPath.endsWith(".d.cts")
  ) {
    return "dts";
  }
  if (cleanPath.endsWith(".tsx")) {
    return "tsx";
  }
  if (
    cleanPath.endsWith(".ts") ||
    cleanPath.endsWith(".mts") ||
    cleanPath.endsWith(".cts")
  ) {
    return "ts";
  }
  if (
    cleanPath.endsWith(".jsx") ||
    cleanPath.endsWith(".js") ||
    cleanPath.endsWith(".mjs") ||
    cleanPath.endsWith(".cjs")
  ) {
    return "jsx";
  }
  return "tsx";
}

/**
 * Parses a React/JS/TS source file using `oxc-parser`.
 * Note: `oxc-parser@0.163.0` returns JS UTF-16 code unit offsets directly on `node.start`/`node.end`.
 */
export function parseReactSource(
  file: string,
  code: string
): ParsedReactSource {
  const cleanName = file.split(/[?#]/, 1)[0] ?? file;
  const lang = inferOxcLang(cleanName);
  try {
    const result = parseSync(cleanName, code, {
      sourceType: "module",
      lang,
    });
    if (result.errors.length > 0) {
      return {
        ok: false,
        program: null,
        errors: result.errors,
      };
    }
    return {
      ok: true,
      program: result.program,
      errors: [],
    };
  } catch {
    return {
      ok: false,
      program: null,
      errors: [],
    };
  }
}

/**
 * Returns true iff the JSXElement is a native lowercase HTML/custom-element tag
 * (never custom React components, member expressions, or namespaced tags).
 */
export function isNativeJsxElement(element: JSXElement): boolean {
  const nameNode = element.openingElement.name;
  return (
    nameNode.type === "JSXIdentifier" &&
    NATIVE_HTML_TAG_PATTERN.test(nameNode.name)
  );
}

/**
 * Formats any JSX element name into a stable tag string for ancestor chains.
 */
export function getJsxElementTagName(name: JSXElementName): string {
  switch (name.type) {
    case "JSXIdentifier":
      return name.name;
    case "JSXMemberExpression":
      return `${getJsxMemberObjectName(name.object)}.${name.property.name}`;
    case "JSXNamespacedName":
      return `${name.namespace.name}:${name.name.name}`;
  }
}

function getJsxMemberObjectName(
  obj: JSXElementName | { type: "JSXThisExpression" }
): string {
  if (obj.type === "JSXThisExpression") {
    return "this";
  }
  return getJsxElementTagName(obj);
}

/**
 * Checks whether an expression is the provably-simple static pattern:
 * `["px-4", "py-2"].join(" ")` where every array item is a string literal
 * and the join separator is a single space `" "`.
 */
export function matchStaticArrayJoin(
  expr: Expression
): StaticArrayJoinClassName | null {
  if (expr.type !== "CallExpression" || expr.optional) {
    return null;
  }
  const callExpr: CallExpression = expr;
  if (
    callExpr.callee.type !== "MemberExpression" ||
    callExpr.callee.computed ||
    callExpr.callee.optional
  ) {
    return null;
  }
  if (
    callExpr.callee.property.type !== "Identifier" ||
    callExpr.callee.property.name !== "join"
  ) {
    return null;
  }
  if (callExpr.arguments.length !== 1) {
    return null;
  }
  const sepArg = callExpr.arguments[0];
  if (
    !sepArg ||
    sepArg.type !== "Literal" ||
    typeof sepArg.value !== "string" ||
    sepArg.value !== " "
  ) {
    return null;
  }
  if (callExpr.callee.object.type !== "ArrayExpression") {
    return null;
  }
  const arrayExpr = callExpr.callee.object;
  const literals: StringLiteral[] = [];
  for (const item of arrayExpr.elements) {
    if (
      item === null ||
      item.type !== "Literal" ||
      typeof item.value !== "string"
    ) {
      return null;
    }
    literals.push(item);
  }
  return {
    array: arrayExpr,
    elements: literals,
  };
}

/**
 * Matches a provably static allowlisted class-helper call such as
 * `clsx("px-4", "py-2")` or `twMerge("px-4", "py-2")` ONLY when:
 * 1. `allowedHelpers` explicitly includes the callee identifier (never guesses arbitrary `cn()`), AND
 * 2. every argument is a static string literal (no spreads, conditionals, objects, or identifiers).
 */
export function matchStaticHelperCall(
  expr: Expression,
  allowedHelpers?: readonly string[]
): StaticHelperClassName | null {
  if (!allowedHelpers || allowedHelpers.length === 0) {
    return null;
  }
  if (expr.type !== "CallExpression" || expr.optional) {
    return null;
  }
  const callExpr: CallExpression = expr;
  if (callExpr.callee.type !== "Identifier") {
    return null;
  }
  const helperName = callExpr.callee.name;
  if (!allowedHelpers.includes(helperName)) {
    return null;
  }
  const literals: StringLiteral[] = [];
  for (const arg of callExpr.arguments) {
    if (arg.type !== "Literal" || typeof arg.value !== "string") {
      return null;
    }
    literals.push(arg);
  }
  return {
    call: callExpr,
    helperName,
    args: literals,
  };
}

/**
 * Finds all JSXAttribute nodes matching a specific attribute name on an opening element.
 */
export function findJsxAttributes(
  opening: JSXOpeningElement,
  attrName: string
): JSXAttribute[] {
  const matches: JSXAttribute[] = [];
  for (const attr of opening.attributes) {
    if (
      attr.type === "JSXAttribute" &&
      attr.name.type === "JSXIdentifier" &&
      attr.name.name === attrName
    ) {
      matches.push(attr);
    }
  }
  return matches;
}

/**
 * Returns true if the opening element contains any JSX spread attribute (`{...props}`).
 */
export function hasJsxSpreadAttribute(opening: JSXOpeningElement): boolean {
  return opening.attributes.some((attr) => attr.type === "JSXSpreadAttribute");
}

function extractStaticAttributeString(
  attr: JSXAttribute,
  allowArrayJoin: boolean
): string | null {
  const val = attr.value;
  if (!val) {
    return null;
  }
  if (val.type === "Literal" && typeof val.value === "string") {
    return val.value;
  }
  if (val.type === "JSXExpressionContainer") {
    const expr = val.expression;
    if (expr.type === "JSXEmptyExpression") {
      return null;
    }
    if (expr.type === "Literal" && typeof expr.value === "string") {
      return expr.value;
    }
    if (
      expr.type === "TemplateLiteral" &&
      expr.expressions.length === 0 &&
      expr.quasis.length === 1
    ) {
      const quasi = expr.quasis[0];
      return quasi ? (quasi.value.cooked ?? quasi.value.raw) : null;
    }
    if (allowArrayJoin) {
      const arrayJoin = matchStaticArrayJoin(expr);
      if (arrayJoin) {
        return arrayJoin.elements.map((el) => el.value).join(" ");
      }
    }
  }
  return null;
}

function getFirstStaticAttrValue(
  opening: JSXOpeningElement,
  attrName: string,
  allowArrayJoin = false
): string | null {
  const attrs = findJsxAttributes(opening, attrName);
  if (attrs.length !== 1) {
    return null;
  }
  const attr = attrs[0];
  return attr ? extractStaticAttributeString(attr, allowArrayJoin) : null;
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints) {
    return text;
  }
  return chars.slice(0, maxCodePoints).join("");
}

function extractStaticTextSnippet(element: JSXElement): string | null {
  const textParts: string[] = [];
  for (const child of element.children) {
    if (child.type === "JSXText") {
      const normalized = child.value.replace(/\s+/g, " ").trim();
      if (normalized.length > 0) {
        textParts.push(normalized);
      }
    }
  }
  if (textParts.length === 0) {
    return null;
  }
  return truncateCodePoints(textParts.join(" "), 32);
}

/**
 * Computes a deterministic structural fingerprint for a native React JSX element.
 *
 * Encodes enclosing component/function scope path, JSX ancestor tag chain, native tag name,
 * and static identifying attributes (`id`, `data-testid`, `name`, static `className` prefix,
 * or static direct text snippet).
 *
 * Intentionally omits line numbers, byte/UTF-16 offsets, and sibling positions so:
 * - inserting lines above preserves the exact fingerprint for unique relocation;
 * - structurally identical sibling nodes share the same fingerprint and trigger `AMBIGUOUS_RELOCATION`.
 */
export function computeReactElementFingerprint(
  element: JSXElement,
  context: ReactElementContext
): string {
  const opening = element.openingElement;
  const tagName = getJsxElementTagName(opening.name);
  const scopePart =
    context.scopePath.length > 0 ? context.scopePath.join(".") : "<root>";
  const pathPart =
    context.ancestorTags.length > 0
      ? `${context.ancestorTags.join(">")}>${tagName}`
      : tagName;

  const segments: string[] = [`scope=${scopePart}`, `path=${pathPart}`];

  const idAttr = getFirstStaticAttrValue(opening, "id");
  if (idAttr && idAttr.length > 0) {
    segments.push(`id=${JSON.stringify(idAttr)}`);
  }

  const testIdAttr = getFirstStaticAttrValue(opening, "data-testid");
  if (testIdAttr && testIdAttr.length > 0) {
    segments.push(`testid=${JSON.stringify(testIdAttr)}`);
  }

  const nameAttr = getFirstStaticAttrValue(opening, "name");
  if (nameAttr && nameAttr.length > 0) {
    segments.push(`name=${JSON.stringify(nameAttr)}`);
  }

  const classAttr = getFirstStaticAttrValue(opening, "className", true);
  if (classAttr) {
    const tokens = classAttr.trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0) {
      const prefix = truncateCodePoints(tokens.slice(0, 3).join(" "), 40);
      segments.push(`cls=${JSON.stringify(prefix)}`);
    }
  }

  const textSnippet = extractStaticTextSnippet(element);
  if (textSnippet) {
    segments.push(`txt=${JSON.stringify(textSnippet)}`);
  }

  return segments.join("|");
}

function isAstNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof (value as { type: unknown }).type === "string"
  );
}

function extractStaticKeyName(key: unknown): string | null {
  if (!isAstNode(key)) {
    return null;
  }
  if (key.type === "Identifier") {
    return key.name;
  }
  if (key.type === "Literal" && typeof key.value === "string") {
    return key.value;
  }
  return null;
}

function isAnonymousDefaultDeclaration(decl: Node): boolean {
  switch (decl.type) {
    case "ArrowFunctionExpression":
    case "JSXElement":
    case "JSXFragment":
    case "CallExpression":
      return true;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ClassDeclaration":
    case "ClassExpression":
      return decl.id === null;
    default:
      return false;
  }
}

/**
 * Walks an `oxc-parser` Program AST and collects every native lowercase JSXElement
 * along with its enclosing scope path, JSX ancestor tag chain, and structural fingerprint.
 */
export function collectNativeJsxElements(
  program: Program
): CollectedNativeJsxElement[] {
  const collected: CollectedNativeJsxElement[] = [];
  const scopeStack: string[] = [];
  const ancestorTags: string[] = [];

  const visitChildValue = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isAstNode(item)) {
          visitNode(item);
        }
      }
      return;
    }
    if (isAstNode(value)) {
      visitNode(value);
    }
  };

  const visitChildren = (node: Node): void => {
    const keys = visitorKeys[node.type];
    if (!keys) {
      return;
    }
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      visitChildValue(record[key]);
    }
  };

  const visitNode = (node: Node): void => {
    switch (node.type) {
      case "JSXElement": {
        const tagName = getJsxElementTagName(node.openingElement.name);
        if (isNativeJsxElement(node)) {
          const scopeSnapshot = [...scopeStack];
          const ancestorSnapshot = [...ancestorTags];
          collected.push({
            element: node,
            tagName,
            scopePath: scopeSnapshot,
            ancestorTags: ancestorSnapshot,
            fingerprint: computeReactElementFingerprint(node, {
              scopePath: scopeSnapshot,
              ancestorTags: ancestorSnapshot,
            }),
          });
        }
        ancestorTags.push(tagName);
        visitChildren(node);
        ancestorTags.pop();
        return;
      }

      case "JSXFragment": {
        ancestorTags.push("<>");
        visitChildren(node);
        ancestorTags.pop();
        return;
      }

      case "FunctionDeclaration": {
        const fnName = node.id?.name ?? "<anonymous>";
        const shouldPush = scopeStack[scopeStack.length - 1] !== fnName;
        if (shouldPush) {
          scopeStack.push(fnName);
        }
        visitChildren(node);
        if (shouldPush) {
          scopeStack.pop();
        }
        return;
      }

      case "FunctionExpression": {
        const fnName = node.id?.name;
        const shouldPush =
          fnName !== undefined && scopeStack[scopeStack.length - 1] !== fnName;
        if (shouldPush) {
          scopeStack.push(fnName);
        }
        visitChildren(node);
        if (shouldPush) {
          scopeStack.pop();
        }
        return;
      }

      case "ClassDeclaration":
      case "ClassExpression": {
        const className = node.id?.name;
        const shouldPush =
          className !== undefined &&
          scopeStack[scopeStack.length - 1] !== className;
        if (shouldPush) {
          scopeStack.push(className);
        }
        visitChildren(node);
        if (shouldPush) {
          scopeStack.pop();
        }
        return;
      }

      case "MethodDefinition": {
        const methodName = !node.computed
          ? extractStaticKeyName(node.key)
          : null;
        if (methodName) {
          scopeStack.push(methodName);
        }
        visitChildren(node);
        if (methodName) {
          scopeStack.pop();
        }
        return;
      }

      case "VariableDeclarator": {
        visitChildValue(node.id);
        if (node.init) {
          const varName =
            node.id.type === "Identifier" ? node.id.name : undefined;
          if (varName) {
            scopeStack.push(varName);
          }
          visitNode(node.init);
          if (varName) {
            scopeStack.pop();
          }
        }
        return;
      }

      case "Property": {
        if (!node.computed) {
          const propName = extractStaticKeyName(node.key);
          if (
            propName &&
            (node.value.type === "ArrowFunctionExpression" ||
              node.value.type === "FunctionExpression" ||
              node.value.type === "ClassExpression" ||
              node.value.type === "JSXElement" ||
              node.value.type === "JSXFragment")
          ) {
            scopeStack.push(propName);
            visitNode(node.value);
            scopeStack.pop();
            return;
          }
        }
        visitChildren(node);
        return;
      }

      case "ExportDefaultDeclaration": {
        const shouldPushDefault = isAnonymousDefaultDeclaration(
          node.declaration
        );
        if (shouldPushDefault) {
          scopeStack.push("default");
        }
        visitNode(node.declaration);
        if (shouldPushDefault) {
          scopeStack.pop();
        }
        return;
      }

      default:
        visitChildren(node);
    }
  };

  visitNode(program);
  return collected;
}
