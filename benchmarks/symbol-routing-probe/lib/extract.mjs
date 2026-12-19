/**
 * Real Oxc AST extraction: declarations (symbols), imports, route literals and
 * test cases. Every emitted symbol is a slice of real source text with its
 * exact 1-based line span; nothing is synthesised.
 */

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]);

export function makeLineIndex(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export function lineAt(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function collapse(text) {
  return text.replace(/\s+/g, " ").trim();
}

function clip(text, max) {
  const c = collapse(text);
  return c.length <= max ? c : `${c.slice(0, max - 3).trimEnd()}...`;
}

function isTestFile(file) {
  return /(^|\/)test\/.*\.test\.tsx?$/.test(file);
}

function isSourceFile(file) {
  return /\.(ts|tsx)$/.test(file) && !isTestFile(file);
}

function calleeName(call) {
  const callee = call?.callee;
  if (!callee) return null;
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" || callee.type === "StaticMemberExpression") {
    return callee.property?.name ?? callee.property?.value ?? null;
  }
  return null;
}

function stringLiteral(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions?.length === 0) {
    return node.quasis?.[0]?.value?.cooked ?? node.quasis?.[0]?.value?.raw ?? null;
  }
  return null;
}

function propertyKey(prop) {
  if (!prop || prop.type !== "Property") return null;
  const key = prop.key;
  if (key?.type === "Identifier") return key.name;
  if (key?.type === "Literal") return String(key.value);
  return null;
}

function collectIdentifiers(node, out = new Set()) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectIdentifiers(child, out);
    return out;
  }
  if (typeof node.type !== "string") return out;
  if (node.type === "Identifier") out.add(node.name);
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "start" || key === "end" || key === "type") continue;
    if (value && typeof value === "object") collectIdentifiers(value, out);
  }
  return out;
}

/**
 * Extract `method` / `path` / `handler` route object literals. Returns the
 * identifiers referenced by each handler so route -> handler -> service method
 * links can be derived from the AST.
 */
function extractRoutes(program, lineStarts) {
  const routes = [];
  const seen = new Set();
  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node.type !== "string") return;
    if (node.type === "ObjectExpression" && Array.isArray(node.properties)) {
      const map = new Map();
      for (const prop of node.properties) {
        const key = propertyKey(prop);
        if (key) map.set(key, prop.value);
      }
      const method = stringLiteral(map.get("method"));
      const routePath = stringLiteral(map.get("path"));
      if (method && HTTP_METHODS.has(method.toUpperCase()) && routePath && routePath.startsWith("/") && map.has("handler")) {
        const handler = map.get("handler");
        const refs = new Set();
        collectIdentifiers(handler, refs);
        const dedupeKey = `${method} ${routePath} @${node.start}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          routes.push({
            method: method.toUpperCase(),
            path: routePath,
            line: lineAt(lineStarts, node.start),
            start: node.start,
            end: node.end,
            handlerRefs: Array.from(refs).filter((n) => n.length > 1).sort(),
          });
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "parent" || key === "start" || key === "end" || key === "type") continue;
      if (value && typeof value === "object") walk(value);
    }
  }
  walk(program);
  return routes;
}

/** Extract nested describe/it/test call titles and line spans from test files. */
function extractTests(program, lineStarts) {
  const tests = [];
  const describeStack = [];
  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node.type !== "string") return;
    if (node.type === "CallExpression") {
      const name = node.callee?.type === "Identifier" ? node.callee.name : null;
      const title = stringLiteral(node.arguments?.[0]);
      if (name === "describe" && title !== null) {
        describeStack.push(title);
        for (const arg of node.arguments ?? []) walk(arg);
        describeStack.pop();
        return;
      }
      if ((name === "it" || name === "test") && title !== null) {
        const testId = title.includes(":") ? title.split(":", 1)[0].trim() : null;
        tests.push({
          name: title,
          testId,
          describePath: [...describeStack],
          fullName: [...describeStack, title].join(" > "),
          line: lineAt(lineStarts, node.start),
          endLine: lineAt(lineStarts, node.end),
          start: node.start,
          end: node.end,
        });
        return;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "parent" || key === "start" || key === "end" || key === "type") continue;
      if (value && typeof value === "object") walk(value);
    }
  }
  walk(program);
  return tests;
}

function interfaceOrTypeSignature(source, node, kind) {
  const max = kind === "interface" ? 340 : 260;
  return clip(source.slice(node.start, node.end), max);
}

function signatureUntilBody(source, node, bodyStart) {
  return collapse(source.slice(node.start, bodyStart)).replace(/\s+$/, "");
}

function constSignature(source, declarator, init) {
  if (init && (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression")) {
    const head = collapse(source.slice(declarator.start, init.body.start));
    if (init.body?.type === "BlockStatement") return head.replace(/\s*=>$/, " =>");
    return `${head} ${clip(source.slice(init.body.start, init.body.end), 70)}`;
  }
  return clip(source.slice(declarator.start, declarator.end), 150);
}

function classSignature(source, cls) {
  return collapse(source.slice(cls.start, cls.body.start));
}

function methodSignature(source, member) {
  const bodyStart = member.value?.body?.start ?? member.value?.start ?? member.end;
  return signatureUntilBody(source, member, bodyStart);
}

/**
 * @param {string} file repo-relative POSIX path
 * @param {string} source file text
 * @param {object} parsed Oxc parseSync result
 */
export function extractFile(file, source, parsed) {
  const lineStarts = makeLineIndex(source);
  const program = parsed.program;
  const symbols = [];
  const imports = [];
  const parseErrors = (parsed.errors ?? []).length;

  const pushSymbol = (entry) => {
    const startLine = lineAt(lineStarts, entry.start);
    const endLine = lineAt(lineStarts, entry.end);
    symbols.push({
      file,
      name: entry.name,
      qualifiedName: entry.qualifiedName ?? entry.name,
      kind: entry.kind,
      exported: Boolean(entry.exported),
      parent: entry.parent ?? null,
      signature: entry.signature,
      doc: entry.doc ?? null,
      visibility: entry.visibility ?? null,
      startLine,
      endLine,
      start: entry.start,
      end: entry.end,
    });
  };

  const processDeclaration = (decl, exported) => {
    if (!decl) return;
    switch (decl.type) {
      case "FunctionDeclaration": {
        const name = decl.id?.name ?? (exported ? "default" : null);
        if (!name) return;
        pushSymbol({
          name,
          kind: "function",
          exported,
          signature: signatureUntilBody(source, decl, decl.body?.start ?? decl.end),
          start: decl.start,
          end: decl.end,
        });
        return;
      }
      case "ClassDeclaration": {
        const name = decl.id?.name;
        if (!name) return;
        pushSymbol({
          name,
          kind: "class",
          exported,
          signature: classSignature(source, decl),
          start: decl.start,
          end: decl.end,
        });
        for (const member of decl.body?.body ?? []) {
          if (member.type !== "MethodDefinition") continue;
          const methodName = member.key?.name ?? member.key?.value;
          if (!methodName || methodName === "constructor") continue;
          const isPrivate = member.key?.type === "PrivateIdentifier" || member.accessibility === "private";
          pushSymbol({
            name: `${name}.${methodName}`,
            qualifiedName: `${name}.${methodName}`,
            parent: name,
            kind: "method",
            exported: exported && !isPrivate,
            signature: methodSignature(source, member),
            start: member.start,
            end: member.end,
            // Marker used by rendering; not part of the source text.
            visibility: isPrivate ? "private" : "public",
          });
        }
        return;
      }
      case "TSInterfaceDeclaration": {
        const name = decl.id?.name;
        if (!name) return;
        pushSymbol({
          name,
          kind: "interface",
          exported,
          signature: interfaceOrTypeSignature(source, decl, "interface"),
          start: decl.start,
          end: decl.end,
        });
        return;
      }
      case "TSTypeAliasDeclaration": {
        const name = decl.id?.name;
        if (!name) return;
        pushSymbol({
          name,
          kind: "type",
          exported,
          signature: interfaceOrTypeSignature(source, decl, "type"),
          start: decl.start,
          end: decl.end,
        });
        return;
      }
      case "TSEnumDeclaration": {
        const name = decl.id?.name;
        if (!name) return;
        const members = (decl.body?.members ?? []).map((m) => m.id?.name ?? m.id?.value).filter(Boolean);
        pushSymbol({
          name,
          kind: "enum",
          exported,
          signature: clip(`${source.slice(decl.start, decl.body?.start ?? decl.end)}${members.join(", ")} }`, 200),
          start: decl.start,
          end: decl.end,
        });
        return;
      }
      case "VariableDeclaration": {
        for (const declarator of decl.declarations ?? []) {
          if (declarator.id?.type !== "Identifier") continue;
          const name = declarator.id.name;
          const init = declarator.init;
          const fnLike = init && (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression");
          pushSymbol({
            name,
            kind: fnLike ? "function" : "const",
            exported,
            signature: constSignature(source, declarator, init),
            start: declarator.start,
            end: declarator.end,
          });
        }
        return;
      }
      case "TSDeclareFunction": {
        const name = decl.id?.name;
        if (!name) return;
        pushSymbol({ name, kind: "function", exported, signature: collapse(source.slice(decl.start, decl.end)), start: decl.start, end: decl.end });
        return;
      }
      default:
        return;
    }
  };

  for (const stmt of program.body ?? []) {
    if (stmt.type === "ImportDeclaration") {
      const sourceValue = stringLiteral(stmt.source);
      if (!sourceValue) continue;
      const specifiers = [];
      for (const spec of stmt.specifiers ?? []) {
        if (spec.type === "ImportSpecifier") {
          specifiers.push({
            local: spec.local?.name ?? null,
            imported: spec.imported?.name ?? spec.imported?.value ?? null,
            kind: spec.importKind ?? stmt.importKind ?? "value",
          });
        } else if (spec.type === "ImportDefaultSpecifier") {
          specifiers.push({ local: spec.local?.name ?? null, imported: "default", kind: "value" });
        } else if (spec.type === "ImportNamespaceSpecifier") {
          specifiers.push({ local: spec.local?.name ?? null, imported: "*", kind: "value" });
        }
      }
      imports.push({
        source: sourceValue,
        file,
        line: lineAt(lineStarts, stmt.start),
        importKind: stmt.importKind ?? "value",
        specifiers,
      });
      continue;
    }
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.declaration) {
        processDeclaration(stmt.declaration, true);
      }
      continue;
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      processDeclaration(stmt.declaration, true);
      continue;
    }
    processDeclaration(stmt, false);
  }

  // Sort by source offset; deterministic even if AST walk order changes.
  symbols.sort((a, b) => a.start - b.start || a.name.localeCompare(b.name));

  const routes = isSourceFile(file) ? extractRoutes(program, lineStarts) : [];
  const tests = isTestFile(file) ? extractTests(program, lineStarts) : [];

  return { file, parseErrors, symbols, imports, routes, tests, lineCount: lineStarts.length };
}
