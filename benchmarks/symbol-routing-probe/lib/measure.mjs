/**
 * Static measurement: token estimates, file-level baselines, gold checks and
 * aggregate metrics. No LLM, no tokenizer download, no wall-clock timing.
 *
 * Token estimate: ceil(UTF-8 byte length / 4). This is a cheap approximation
 * (documented as an estimate, NOT a tokenizer count). Character counts are
 * JS string lengths (UTF-16 code units).
 */

import { byPath } from "./tokens.mjs";

export function estimateText(text) {
  const chars = text.length;
  const bytes = Buffer.byteLength(text, "utf8");
  return { chars, bytes, estTokens: Math.ceil(bytes / 4) };
}

function uniq(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function mean(values) {
  if (values.length === 0) return null;
  return Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(4));
}

function median(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return Number((s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2).toFixed(4));
}

function sum(values) {
  return values.reduce((a, b) => a + b, 0);
}

export function baselineTextForFiles(index, files) {
  const present = files.filter((f) => {
    try {
      return index.read(f).length >= 0;
    } catch {
      return false;
    }
  });
  const blocks = present.map((file) => `===== FILE: ${file} =====\n${index.read(file)}`);
  return { files: present, text: blocks.join("\n\n") };
}

/** The file-level baseline: all files the FeatureMap rule points at + skill notes + declared invariant tests. */
export function ruleFileBaseline(index, ruleId) {
  const rule = index.featureMap.rules.find((r) => r.id === ruleId);
  if (!rule) return { files: [], text: "", ...estimateText("") };
  const expand = typeof index.expandPaths === "function" ? (entries) => index.expandPaths(entries) : (entries) => entries ?? [];
  const resolveCmd = typeof index.resolveCommandTests === "function" ? (cmd) => index.resolveCommandTests(cmd) : () => [];
  const declaredTests = (rule.invariants ?? []).flatMap((inv) => {
    const out = [];
    if (inv.verification?.testFile) out.push(inv.verification.testFile);
    if (inv.verification?.type === "test_command" && inv.verification?.command) {
      out.push(...resolveCmd(inv.verification.command));
    }
    return out;
  });
  const files = uniq([
    ...expand(rule.invariantFiles ?? []),
    ...expand(rule.files ?? []),
    ...(rule.skills ?? []),
    ...declaredTests,
  ]).sort(byPath);
  const { files: present, text } = baselineTextForFiles(index, files);
  return { files: present, text, ...estimateText(text) };
}

/** Fairer same-answer baseline: full text of every file the symbol output actually cites. */
export function matchedFileBaseline(index, context) {
  const files = uniq([
    ...context.symbols.map((s) => s.file),
    ...context.oneHop.importedSymbols.map((s) => s.file),
    ...context.contracts.map((c) => c.file),
    ...context.tests.map((t) => t.file),
  ]).sort(byPath);
  const { files: present, text } = baselineTextForFiles(index, files);
  return { files: present, text, ...estimateText(text) };
}

function symbolKey(item) {
  return `${item.file}#${item.name}`;
}

function flattenContractItems(contracts) {
  const items = [];
  for (const contract of contracts) {
    for (const op of contract.operations) items.push({ kind: "operation", contract: contract.file, method: op.method, path: op.path, raw: op });
    for (const schema of contract.schemas) items.push({ kind: "schema", contract: contract.file, name: schema.name, raw: schema });
  }
  return items;
}

function contractItemMatches(item, expected) {
  if (expected.kind === "operation") {
    return item.kind === "operation" && item.contract === expected.contract && item.method === expected.method && item.path === expected.path;
  }
  if (expected.kind === "schema") {
    if (item.kind !== "schema" || item.contract !== expected.contract || item.name !== expected.name) return false;
    return (expected.fields ?? []).every((f) => item.raw.fields.some((x) => x.name === f));
  }
  return false;
}

function testMatches(test, expected) {
  if (test.file !== expected.file) return false;
  if (expected.testId) return test.testId === expected.testId || test.name.startsWith(`${expected.testId}:`);
  if (expected.nameIncludes) return test.name.includes(expected.nameIncludes);
  return false;
}

function importMatched(imports, expected) {
  return imports.some((imp) => {
    if (imp.from !== expected.from || imp.to !== expected.to) return false;
    return expected.names.every((name) => imp.names.includes(name));
  });
}

function firstMissing(list, items, predicate) {
  return list.filter((item) => !items.some((candidate) => predicate(candidate, item)));
}

export function evaluatePrimary(index, entry, context, renderText) {
  const gold = entry.gold;
  const ruleOk = context.rules[0]?.id === gold.expectedRule;
  const focusFiles = gold.focusFiles;
  const primary = context.files.primary;
  const focusAt1 = primary.length > 0 && focusFiles.includes(primary[0]);
  const focusInTop3 = primary.slice(0, 3).some((f) => focusFiles.includes(f));
  const focusRecallAt3 = focusFiles.filter((f) => primary.slice(0, 3).includes(f)).length / focusFiles.length;
  const focusRecallAt5 = focusFiles.filter((f) => primary.slice(0, 5).includes(f)).length / focusFiles.length;

  const symbolKeys = context.symbols.map((s) => `${s.file}#${s.qualifiedName}`);
  const mustSymbolKeys = gold.mustSymbols.map((s) => `${s.file}#${s.name}`);
  const mustSymbolRanks = mustSymbolKeys.map((key) => {
    const idx = symbolKeys.indexOf(key);
    return idx === -1 ? null : idx + 1;
  });
  const recallAt = (k) => {
    if (mustSymbolKeys.length === 0) return null;
    return mustSymbolKeys.filter((key) => symbolKeys.slice(0, k).includes(key)).length / mustSymbolKeys.length;
  };
  const symbolRecallAt5 = recallAt(5);
  const symbolRecallAt10 = recallAt(10);
  const symbolRecallAt20 = recallAt(20);
  const firstSymbolAt1 = mustSymbolKeys.includes(symbolKeys[0]);
  const firstSymbolInTop3 = symbolKeys.slice(0, 3).some((key) => mustSymbolKeys.includes(key));

  const contractItems = flattenContractItems(context.contracts);
  const mustContracts = gold.mustContracts ?? [];
  const contractRanks = mustContracts.map((expected) => {
    const idx = contractItems.findIndex((item) => contractItemMatches(item, expected));
    return idx === -1 ? null : idx + 1;
  });
  const contractRecallAt10 = mustContracts.length === 0 ? null : contractRanks.filter((r) => r !== null && r <= 10).length / mustContracts.length;

  const testsTop10 = context.tests.slice(0, 10);
  const mustTests = gold.mustTests ?? [];
  const testRanks = mustTests.map((expected) => {
    const idx = testsTop10.findIndex((t) => testMatches(t, expected));
    return idx === -1 ? null : idx + 1;
  });
  const testRecallAt10 = mustTests.length === 0 ? null : testRanks.filter((r) => r !== null).length / mustTests.length;

  const mustImports = gold.mustImports ?? [];
  const importRanks = mustImports.map((expected) => {
    const idx = context.oneHop.imports.findIndex((imp) => importMatched([imp], expected));
    return idx === -1 ? null : idx + 1;
  });
  const importRecall = mustImports.length === 0 ? null : importRanks.filter((r) => r !== null).length / mustImports.length;

  const missingSymbols = gold.mustSymbols.filter((s) => !symbolKeys.includes(`${s.file}#${s.name}`));
  const missingContracts = mustContracts.filter((c) => !contractItems.some((item) => contractItemMatches(item, c)));
  const missingTests = mustTests.filter((t) => !testsTop10.some((candidate) => testMatches(candidate, t)));
  const missingImports = mustImports.filter((imp) => !importMatched(context.oneHop.imports, imp));

  const mustTotal = mustSymbolKeys.length + mustContracts.length + mustTests.length + mustImports.length;
  const mustHit = mustTotal - (missingSymbols.length + missingContracts.length + missingTests.length + missingImports.length);
  const goldItemCoverage = mustTotal === 0 ? null : mustHit / mustTotal;

  // Compression vs. both baselines.
  const baseRule = ruleFileBaseline(index, gold.expectedRule);
  const baseMatched = matchedFileBaseline(index, context);
  const symbolEst = estimateText(renderText);
  const compress = (base) => ({
    baselineChars: base.chars,
    baselineEstTokens: base.estTokens,
    symbolChars: symbolEst.chars,
    symbolEstTokens: symbolEst.estTokens,
    ratio: Number((base.estTokens / symbolEst.estTokens).toFixed(3)),
    savingsPct: Number(((1 - symbolEst.estTokens / base.estTokens) * 100).toFixed(1)),
  });

  // Gold symbol span share proxy: how much of the file baseline is the exact
  // must-symbol source spans that the task needs (upper bound on "gold tokens").
  const spanSeen = new Set();
  const spanTexts = [];
  for (const expected of gold.mustSymbols) {
    const sym = (index.symbolsByFile.get(expected.file) ?? []).find((s) => s.qualifiedName === expected.name);
    if (!sym) continue;
    const key = `${expected.file}#${sym.start}-${sym.end}`;
    if (spanSeen.has(key)) continue;
    spanSeen.add(key);
    const source = index.read(expected.file);
    spanTexts.push(source.slice(sym.start, sym.end));
  }
  const goldSpanEstTokens = estimateText(spanTexts.join("\n")).estTokens;
  const baselineGoldSpanShare = baseRule.estTokens === 0 ? null : Number((goldSpanEstTokens / baseRule.estTokens).toFixed(4));

  // Noise: a returned symbol is relevant if it is a must symbol, or if it is an
  // exported symbol of a gold focus file. Everything else counts as noise.
  const relevantKeys = new Set(mustSymbolKeys);
  for (const sym of context.symbols) {
    if (sym.exported && focusFiles.includes(sym.file)) relevantKeys.add(`${sym.file}#${sym.qualifiedName}`);
  }
  const relevantReturned = context.symbols.filter((s) => relevantKeys.has(`${s.file}#${s.qualifiedName}`)).length;
  const symbolNoiseRatio = context.symbols.length === 0 ? null : Number((1 - relevantReturned / context.symbols.length).toFixed(4));
  const mustPurity = context.symbols.length === 0 ? null : Number((mustSymbolKeys.filter((k) => symbolKeys.includes(k)).length / context.symbols.length).toFixed(4));
  const focusSymbolShare = context.symbols.length === 0 ? null : Number((context.symbols.filter((s) => focusFiles.includes(s.file)).length / context.symbols.length).toFixed(4));

  const checks = [
    { name: "rule", ok: ruleOk, detail: `expected=${gold.expectedRule} got=${context.rules[0]?.id ?? null}` },
    { name: "first_file_at_1", ok: focusAt1, detail: `primary[0]=${primary[0] ?? null}` },
    { name: "focus_file_in_top3", ok: focusInTop3, detail: `primary[:3]=${primary.slice(0, 3).join(", ")}` },
    { name: "symbol_recall@10", ok: (symbolRecallAt10 ?? 1) === 1, detail: missingSymbols.length ? `missing=${missingSymbols.map(symbolKey).join(", ")}` : "all must symbols in top 10" },
    { name: "contract_recall@10", ok: (contractRecallAt10 ?? 1) === 1, detail: missingContracts.length ? `missing=${missingContracts.map((c) => c.name ?? `${c.method} ${c.path}`).join(", ")}` : "ok" },
    { name: "test_recall@10", ok: (testRecallAt10 ?? 1) === 1, detail: missingTests.length ? `missing=${missingTests.map((t) => `${t.file}::${t.testId ?? t.nameIncludes}`).join(", ")}` : "ok" },
    { name: "import_recall", ok: (importRecall ?? 1) === 1, detail: missingImports.length ? `missing=${missingImports.map((i) => `${i.from}->${i.to}`).join(", ")}` : "ok" },
    { name: "first_symbol_in_top3", ok: firstSymbolInTop3, detail: `symbols[:3]=${symbolKeys.slice(0, 3).join(", ")}` },
  ];
  const corePass = ruleOk && focusInTop3 && missingSymbols.length === 0 && missingContracts.length === 0 && missingTests.length === 0 && missingImports.length === 0;
  const strictPass = corePass && firstSymbolInTop3;
  return {
    passed: strictPass,
    corePass,
    strictPass,
    ruleOk,
    firstFileAt1: focusAt1,
    focusFileInTop3: focusInTop3,
    focusFileRecallAt3: Number(focusRecallAt3.toFixed(4)),
    focusFileRecallAt5: Number(focusRecallAt5.toFixed(4)),
    symbolRecallAt5,
    symbolRecallAt10,
    symbolRecallAt20,
    firstSymbolAt1,
    firstSymbolInTop3,
    mustSymbolRanks,
    contractRecallAt10,
    contractRanks,
    testRecallAt10,
    testRanks,
    importRecall,
    importRanks,
    goldItemCoverage: goldItemCoverage === null ? null : Number(goldItemCoverage.toFixed(4)),
    missingSymbols,
    missingContracts: missingContracts.map((c) => c.name ?? `${c.method} ${c.path}`),
    missingTests: missingTests.map((t) => `${t.file}::${t.testId ?? t.nameIncludes}`),
    missingImports,
    noise: {
      definition: "noise = 1 - |returned symbols that are must symbols or exported symbols of gold focus files| / |returned symbols|",
      symbolNoiseRatio,
      mustPurity,
      focusSymbolShare,
      relevantReturned,
      returnedSymbols: context.symbols.length,
    },
    baseline: {
      rule: { fileCount: baseRule.files.length, files: baseRule.files, chars: baseRule.chars, bytes: baseRule.bytes, estTokens: baseRule.estTokens },
      matched: { fileCount: baseMatched.files.length, files: baseMatched.files, chars: baseMatched.chars, bytes: baseMatched.bytes, estTokens: baseMatched.estTokens },
      goldSpanEstTokens,
      baselineGoldSpanShare,
      baselineNoiseProxy: baselineGoldSpanShare === null ? null : Number((1 - baselineGoldSpanShare).toFixed(4)),
    },
    compression: { rule: compress(baseRule), matched: compress(baseMatched) },
    symbolOutputEstimate: symbolEst,
    checks,
  };
}

export function evaluateAdversarial(index, entry, context, renderText) {
  const gold = entry.gold;
  const checks = [];
  const check = (name, ok, detail = "") => checks.push({ name, ok: Boolean(ok), detail });
  const statusOk = context.status === gold.expectedStatus;
  check("status", statusOk, `expected=${gold.expectedStatus} got=${context.status}`);
  const candidates = context.candidates ?? [];
  const candidateFiles = uniq(candidates.flatMap((c) => c.files ?? (c.file ? [c.file] : []))).sort(byPath);
  const candidateRules = uniq(candidates.flatMap((c) => c.ruleIds ?? (c.ruleId ? [c.ruleId] : []))).sort();

  if (gold.expectedStatus === "ambiguous") {
    if (gold.expectedCandidateFiles) {
      check("candidate_files_exact", JSON.stringify(candidateFiles) === JSON.stringify([...gold.expectedCandidateFiles].sort(byPath)), candidateFiles.join(", "));
    }
    if (gold.expectedCandidateRules) {
      check("candidate_rules_exact", JSON.stringify(candidateRules) === JSON.stringify([...gold.expectedCandidateRules].sort()), candidateRules.join(", "));
    }
    check("no_rule_selected", context.rules.length === 0, context.rules.map((r) => r.id).join(","));
    check("empty_files", context.files.primary.length === 0 && context.files.related.length === 0);
    check("empty_symbols", context.symbols.length === 0);
    check("empty_contracts", context.contracts.length === 0);
    check("empty_tests", context.tests.length === 0);
  } else if (gold.expectedStatus === "test_only") {
    check("target_file", context.target.resolvedFile === gold.expectedTargetFile, String(context.target.resolvedFile));
    check("owner_rule", (context.ownerRules ?? []).includes(gold.expectedOwnerRule), (context.ownerRules ?? []).join(","));
    check("no_rules_selected", context.rules.length === 0);
    check("no_symbols", context.symbols.length === 0, context.symbols.map((s) => s.qualifiedName).join(","));
    check("no_contracts", context.contracts.length === 0);
    const testHits = gold.mustTests.every((expected) => context.tests.some((t) => testMatches(t, expected)));
    check("own_tests_present", testHits, context.tests.map((t) => t.name.slice(0, 40)).join(" | "));
    check("only_test_helper_imports", context.oneHop.importedSymbols.every((s) => /(^|\/)test\//.test(s.file)), context.oneHop.importedSymbols.map((s) => s.file).join(","));
  } else if (gold.expectedStatus === "not_found") {
    check("no_candidates", candidates.length === 0, JSON.stringify(candidates));
    check("empty_rules", context.rules.length === 0);
    check("empty_files", context.files.primary.length === 0 && context.files.related.length === 0);
    check("empty_symbols", context.symbols.length === 0);
    check("empty_contracts", context.contracts.length === 0);
    check("empty_tests", context.tests.length === 0);
    check("empty_onehop", context.oneHop.dependencies.length === 0 && context.oneHop.referrers.length === 0 && context.oneHop.imports.length === 0 && context.oneHop.importedSymbols.length === 0);
  } else {
    // ok: cross-domain route or disambiguated same-name
    check("rule", context.rules[0]?.id === gold.expectedRule, `expected=${gold.expectedRule} got=${context.rules[0]?.id ?? null}`);
    const symbolKeys = context.symbols.map((s) => `${s.file}#${s.qualifiedName}`);
    const missingSymbols = gold.mustSymbols.filter((s) => !symbolKeys.includes(`${s.file}#${s.name}`));
    check("must_symbols", missingSymbols.length === 0, missingSymbols.map(symbolKey).join(","));
    const contractItems = flattenContractItems(context.contracts);
    const missingContracts = (gold.mustContracts ?? []).filter((c) => !contractItems.some((item) => contractItemMatches(item, c)));
    check("must_contracts", missingContracts.length === 0, missingContracts.map((c) => c.name ?? `${c.method} ${c.path}`).join(","));
    const missingTests = (gold.mustTests ?? []).filter((t) => !context.tests.some((candidate) => testMatches(candidate, t)));
    check("must_tests", missingTests.length === 0, missingTests.map((t) => `${t.file}::${t.testId ?? t.nameIncludes}`).join(","));
    const focusFiles = gold.focusFiles ?? [];
    check("focus_file_in_top3", context.files.primary.slice(0, 3).some((f) => focusFiles.includes(f)), context.files.primary.slice(0, 3).join(", "));
    const forbidden = gold.forbidden ?? {};
    const forbiddenRules = (forbidden.rules ?? []).filter((id) => context.rules.some((r) => r.id === id));
    check("no_forbidden_rule", forbiddenRules.length === 0, forbiddenRules.join(","));
    const filePrefixes = forbidden.filePrefixes ?? [];
    const allReturnedFiles = uniq([
      ...context.files.primary,
      ...context.files.related,
      ...context.symbols.map((s) => s.file),
      ...context.contracts.map((c) => c.file),
      ...context.tests.map((t) => t.file),
      ...context.oneHop.importedSymbols.map((s) => s.file),
      // 1-hop dependencies/referrers are factual static graph edges and are
      // intentionally NOT treated as leakage: e.g. refund/service.ts is a true
      // referrer of the inventory restock service. Only selected context
      // (rules/files/symbols/contracts/tests/imported symbols) is isolated.
    ]);
    const leakedFiles = allReturnedFiles.filter((f) => filePrefixes.some((p) => f.startsWith(p)));
    check("no_forbidden_files", leakedFiles.length === 0, leakedFiles.join(", "));
    const testPrefixes = forbidden.testPathPrefixes ?? [];
    const leakedTests = uniq(context.tests.map((t) => t.file)).filter((f) => testPrefixes.some((p) => f.startsWith(p)));
    check("no_forbidden_tests", leakedTests.length === 0, leakedTests.join(", "));
  }
  const passed = checks.every((c) => c.ok);
  const baseRule = gold.expectedRule ? ruleFileBaseline(index, gold.expectedRule) : { chars: 0, estTokens: 0, files: [] };
  const symbolEst = estimateText(renderText);
  return {
    passed,
    adversarialType: entry.adversarialType,
    checks,
    failedChecks: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`),
    compression: gold.expectedRule
      ? {
          baselineChars: baseRule.chars,
          baselineEstTokens: baseRule.estTokens,
          symbolEstTokens: symbolEst.estTokens,
          ratio: symbolEst.estTokens === 0 ? null : Number((baseRule.estTokens / symbolEst.estTokens).toFixed(3)),
          savingsPct: baseRule.estTokens === 0 ? null : Number(((1 - symbolEst.estTokens / baseRule.estTokens) * 100).toFixed(1)),
        }
      : null,
  };
}

function aggregateCompression(compressions) {
  if (compressions.length === 0) return null;
  const baseline = compressions.map((c) => c.baselineEstTokens);
  const symbol = compressions.map((c) => c.symbolEstTokens);
  const ratios = compressions.map((c) => c.ratio).filter((v) => v !== null && v !== undefined);
  const savings = compressions.map((c) => c.savingsPct).filter((v) => v !== null && v !== undefined);
  const sumBase = sum(baseline);
  const sumSym = sum(symbol);
  return {
    totalBaselineEstTokens: sumBase,
    totalSymbolEstTokens: sumSym,
    weightedCompressionRatio: sumSym === 0 ? null : Number((sumBase / sumSym).toFixed(3)),
    weightedSavingsPct: sumBase === 0 ? null : Number(((1 - sumSym / sumBase) * 100).toFixed(1)),
    medianCompressionRatio: median(ratios),
    meanCompressionRatio: mean(ratios),
    medianSavingsPct: median(savings),
    minRatio: ratios.length ? Math.min(...ratios) : null,
    maxRatio: ratios.length ? Math.max(...ratios) : null,
  };
}

export function aggregate(results) {
  const primary = results.filter((r) => r.category === "primary");
  const adversarial = results.filter((r) => r.category === "adversarial");
  const pe = primary.map((r) => r.evaluation);
  const ae = adversarial.map((r) => r.evaluation);
  const vals = (fn) => pe.map(fn).filter((v) => v !== null && v !== undefined);
  const primaryMetrics = {
    count: primary.length,
    compression: {
      ruleFileBaseline: aggregateCompression(pe.map((e) => e.compression.rule)),
      matchedFilesBaseline: aggregateCompression(pe.map((e) => e.compression.matched)),
    },
    symbolRecall: {
      at5: mean(vals((e) => e.symbolRecallAt5)),
      at10: mean(vals((e) => e.symbolRecallAt10)),
      at20: mean(vals((e) => e.symbolRecallAt20)),
    },
    contractRecallAt10: mean(vals((e) => e.contractRecallAt10)),
    testRecallAt10: mean(vals((e) => e.testRecallAt10)),
    importRecall: mean(vals((e) => e.importRecall)),
    goldItemCoverage: mean(vals((e) => e.goldItemCoverage)),
    firstFileAt1Rate: mean(vals((e) => (e.firstFileAt1 ? 1 : 0))),
    focusFileInTop3Rate: mean(vals((e) => (e.focusFileInTop3 ? 1 : 0))),
    focusFileRecallAt3: mean(vals((e) => e.focusFileRecallAt3)),
    focusFileRecallAt5: mean(vals((e) => e.focusFileRecallAt5)),
    firstSymbolAt1Rate: mean(vals((e) => (e.firstSymbolAt1 ? 1 : 0))),
    firstSymbolInTop3Rate: mean(vals((e) => (e.firstSymbolInTop3 ? 1 : 0))),
    noise: {
      symbolNoiseRatioMean: mean(vals((e) => e.noise.symbolNoiseRatio)),
      symbolNoiseRatioMedian: median(vals((e) => e.noise.symbolNoiseRatio)),
      mustPurityMean: mean(vals((e) => e.noise.mustPurity)),
      focusSymbolShareMean: mean(vals((e) => e.noise.focusSymbolShare)),
      baselineGoldSpanShareMean: mean(vals((e) => e.baseline.baselineGoldSpanShare)),
      baselineNoiseProxyMean: mean(vals((e) => e.baseline.baselineNoiseProxy)),
    },
    usableContextRate: mean(pe.map((e) => (e.corePass ? 1 : 0))),
    strictPassRate: mean(pe.map((e) => (e.strictPass ? 1 : 0))),
    usableQueries: pe.filter((e) => e.corePass).length,
    strictPassQueries: pe.filter((e) => e.strictPass).length,
  };
  const byType = {};
  for (const r of adversarial) {
    const type = r.adversarialType;
    if (!byType[type]) byType[type] = { count: 0, passed: 0 };
    byType[type].count += 1;
    if (r.evaluation.passed) byType[type].passed += 1;
  }
  const adversarialMetrics = {
    count: adversarial.length,
    passed: ae.filter((e) => e.passed).length,
    passRate: mean(ae.map((e) => (e.passed ? 1 : 0))),
    byType: Object.fromEntries(Object.entries(byType).map(([type, v]) => [type, { ...v, passRate: Number((v.passed / v.count).toFixed(4)) }])),
    failures: adversarial.filter((r) => !r.evaluation.passed).map((r) => ({ id: r.id, type: r.adversarialType, failedChecks: r.evaluation.failedChecks })),
    compressionOnIsolatedQueries: aggregateCompression(adversarial.filter((r) => r.evaluation.compression).map((r) => r.evaluation.compression)),
  };
  const buckets = {};
  for (const r of primary) {
    const b = r.taskBucket;
    if (!buckets[b]) buckets[b] = { queries: [], symbolRecallAt10: [], firstSymbolInTop3: [] };
    buckets[b].queries.push(r.id);
    buckets[b].symbolRecallAt10.push(r.evaluation.symbolRecallAt10);
    buckets[b].firstSymbolInTop3.push(r.evaluation.firstSymbolInTop3 ? 1 : 0);
  }
  const bucketSummary = Object.fromEntries(
    Object.entries(buckets).map(([b, v]) => [b, { queries: v.queries, symbolRecallAt10Mean: mean(v.symbolRecallAt10), firstSymbolInTop3Rate: mean(v.firstSymbolInTop3) }])
  );
  return { primary: primaryMetrics, adversarial: adversarialMetrics, byTaskBucket: bucketSummary };
}

export { mean, median, sum };
