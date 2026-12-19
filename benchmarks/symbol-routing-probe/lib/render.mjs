/**
 * Renders a routed context into a compact, prompt-ready plain-text block.
 * Both the symbol-level measurement and human review use exactly this text.
 */

function symbolLine(sym) {
  const flags = [sym.kind, sym.exported ? "exported" : null, sym.visibility === "private" ? "private" : null].filter(Boolean).join(", ");
  return `- [${flags}] ${sym.qualifiedName} L${sym.startLine}-${sym.endLine} :: ${sym.signature}`;
}

function schemaLine(schema) {
  const fields = schema.fields.map((f) => `${f.name}${f.required ? "*" : ""}: ${f.type}`).join("; ");
  return `- ${schema.name} { ${fields} }`;
}

export function renderContext(context, { repoLabel = "benchmarks/midsize-commerce-probe" } = {}) {
  const lines = [];
  lines.push(`# PEV symbol context (repo: ${repoLabel})`);
  lines.push(`query: ${context.target.kind} ${JSON.stringify(context.target.input)}`);
  lines.push(`status: ${context.status} | confidence: ${context.confidence}`);
  if (context.target.kind === "file" && context.target.resolvedFile) lines.push(`target file: ${context.target.resolvedFile}`);
  if (context.target.routePattern) lines.push(`route pattern: ${context.target.routePattern}`);
  if (context.target.routeLiterals?.length) lines.push(`route literals: ${context.target.routeLiterals.join("; ")}`);
  if (context.target.mapping) lines.push(`mapping: ${context.target.mapping}`);

  if (context.status !== "ok" && context.status !== "test_only") {
    if (context.candidates?.length) {
      lines.push("candidates (unresolved; no domain was selected):");
      for (const c of context.candidates) {
        lines.push(`- ${c.file ? `${c.file}` : `rule ${c.ruleId}`}${c.ruleId ? ` (rule ${c.ruleId})` : ""}${c.score !== undefined ? ` score=${c.score}` : ""}${c.component ? ` component=${c.component}` : ""}`);
      }
    }
    if (context.message) lines.push(`note: ${context.message}`);
    return `${lines.join("\n")}\n`;
  }

  if (context.status === "test_only") {
    lines.push(`scope: test_only | owner rule(s): ${(context.ownerRules ?? []).join(", ") || "none"}`);
    lines.push("## Tests (target file only; no production symbols emitted)");
    for (const t of context.tests) lines.push(`- ${t.fullName} [${t.file}:${t.line}]`);
    if (context.oneHop?.dependencies?.length) lines.push(`1-hop dependencies: ${context.oneHop.dependencies.join(", ")}`);
    if (context.message) lines.push(`note: ${context.message}`);
    return `${lines.join("\n")}\n`;
  }

  if (context.rules?.length) {
    lines.push(`rule: ${context.rules.map((r) => r.id).join(", ")} (declared in .agent/skill/feature-map.json)`);
  } else {
    lines.push("rule: none (file is not owned by a FeatureMap rule)");
  }
  if (context.invariants?.length) {
    lines.push(`declared invariants: ${context.invariants.map((i) => `${i.id}${i.severity ? ` (${i.severity})` : ""}${i.testFile ? ` -> ${i.testId} @ ${i.testFile}` : ""}`).join("; ")}`);
  }
  if (context.components?.length) lines.push(`matched components: ${context.components.join(", ")}`);

  lines.push("");
  lines.push("## Symbols (rule-relevant; file + exact line span + source signature)");
  if (context.symbols.length === 0) lines.push("(none)");
  let currentFile = null;
  for (const sym of context.symbols) {
    if (sym.file !== currentFile) {
      currentFile = sym.file;
      const rank = context.fileRanking?.find((f) => f.file === sym.file);
      lines.push(`### ${sym.file} (role: ${sym.role}, file score: ${rank?.score ?? "n/a"})`);
    }
    lines.push(symbolLine(sym));
  }

  const oh = context.oneHop;
  lines.push("");
  lines.push("## 1-hop static graph (from primary files: " + (oh.ofFiles.join(", ") || "none") + ")");
  if (oh.excludedHubFiles?.length) {
    lines.push(`high-fan-in hubs listed in files but not expanded: ${oh.excludedHubFiles.map((h) => `${h.file} (${h.referrers} referrers)`).join(", ")}`);
  }
  lines.push(`dependencies: ${oh.dependencies.join(", ") || "(none)"}`);
  lines.push(`referrers: ${oh.referrers.join(", ") || "(none)"}`);
  if (oh.imports.length) {
    lines.push("imports (resolved, with imported names):");
    for (const imp of oh.imports) lines.push(`- ${imp.from} -> ${imp.to}: ${imp.names.join(", ")}`);
  }
  if (oh.importedSymbols.length) {
    lines.push("imported symbols (1-hop dependency signatures, not already listed above):");
    for (const sym of oh.importedSymbols) {
      lines.push(`- [${sym.kind}${sym.exported ? ", exported" : ""}, ${sym.importKind ?? "value"}] ${sym.qualifiedName} L${sym.startLine}-${sym.endLine} :: ${sym.signature}  (${sym.file}; imported by ${sym.importedBy.join(", ")})`);
    }
  }

  lines.push("");
  lines.push("## Contracts (OpenAPI operations + schema fields; * = required)");
  if (context.contracts.length === 0) lines.push("(none)");
  for (const contract of context.contracts) {
    lines.push(`### ${contract.file} — ${contract.title} (OpenAPI ${contract.openapiVersion})`);
    for (const op of contract.operations) {
      lines.push(`- ${op.method} ${op.path} (operationId: ${op.operationId}) — ${op.summary ?? ""}`);
    }
    for (const schema of contract.schemas) lines.push(schemaLine(schema));
  }

  lines.push("");
  lines.push("## Tests (public Vitest cases; file + line + full test name)");
  if (context.tests.length === 0) lines.push("(none)");
  for (const t of context.tests) {
    const declared = t.declaredInvariantFor ? `[declared invariant: ${t.declaredInvariantFor}] ` : "";
    lines.push(`- ${declared}${t.fullName} [${t.file}:${t.line}]`);
  }

  if (context.message) {
    lines.push("");
    lines.push(`note: ${context.message}`);
  }
  return `${lines.join("\n")}\n`;
}
