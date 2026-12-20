/**
 * Deterministic symbol-level context router.
 *
 * Inputs: real FeatureMap v1 + Oxc AST index + @pev/core StaticImportGraph +
 * parsed OpenAPI contracts. No LLM, no embeddings, no network, no randomness.
 *
 * Routing pipeline:
 *   query -> kind detection -> rule/target resolution (exact file / route /
 *   invariant / component / lexical text score) -> ranked files -> symbol
 *   selection -> contracts -> tests -> 1-hop graph -> compact context.
 */

import path from "node:path";
import { tokenize, overlapScore, byPath, uniqueHits } from "./tokens.mjs";

export const ROUTER_VERSION = "symbol-routing-probe-router/2";
export const MIN_RULE_SCORE = 3.0;
export const RULE_DOMINANCE = 1.25;

const GENERIC_PATH_TOKENS = new Set([
  "server", "domains", "shared", "src", "features", "components", "pages", "hooks",
  "packages", "examples", "scripts", "mjs", "cjs",
  "ts", "tsx", "js", "jsx", "json", "openapi", "contracts", "agent", "skill", "md",
  "test", "tests", "unit", "ui", "index", "app", "readme", "file", "files",
]);

const VISUAL_STYLE_CUES = new Set([
  "padding", "px", "py", "pl", "pr", "pt", "pb", "margin", "mx", "my",
  "color", "colors", "class", "classname", "classes", "style", "styles", "styling",
  "button", "buttons", "label", "labels", "css", "tailwind", "layout", "text",
  "font", "icon", "icons", "spacing", "gap", "border", "rounded", "width", "height",
  "badge", "visual", "appearance", "alignment", "align", "horizontal", "vertical",
  "bg", "hover", "shadow", "panel", "card", "component", "components", "ui",
  "copy", "wording", "caption",
]);

const TAILWIND_CLASS_RE = /\b(?:px|py|pl|pr|pt|pb|mx|my|ml|mr|mt|mb|p|m|gap|w|h|text|bg|border|rounded|font|tracking|leading|shadow)-[a-z0-9[\]./]+\b/gi;

const CROSS_LAYER_CUES = new Set([
  "api", "endpoint", "endpoints", "route", "routes", "openapi", "contract", "contracts",
  "schema", "schemas", "service", "services", "repository", "repositories",
  "database", "db", "transaction", "transactional", "atomic", "atomically", "rollback",
  "outbox", "idempotency", "idempotencykey", "retry", "retries", "replay", "replayed",
  "response", "responses", "request", "requests", "payload", "server", "backend",
  "capture", "gateway", "stock", "deduct", "deducted", "deduction", "restock", "restocked",
  "reserve", "reservation", "reservations", "fee", "fees", "rounding", "round",
  "pricing", "subtotal", "dispatch", "dispatcher", "deliver", "delivery", "enqueue",
  "concurrent", "concurrency", "timeout", "http", "post", "put", "patch", "delete",
  "mapper", "dto", "ledger", "eventkey", "unit", "work", "hook", "hooks", "fetch",
  "submit", "submitting", "payment", "payments", "charge", "charged", "persist",
  "persistence", "store", "storage", "calculation", "calculate", "compute",
  "invariant", "invariants", "compat", "compatible", "backward", "backwards",
  "paidat", "iso", "field", "fields", "status", "handler", "webhook",
]);

const GENERIC_SYMBOL_NAMES = new Set([
  "constructor", "requireText", "asRecord", "requirePositiveInteger", "requireNonNegativeInteger",
  "requireInteger", "applySeed", "buildInvoice", "defaultSeedData", "createApp", "createHttpServer",
  "createCheckoutRoutes", "createInventoryRoutes", "createBillingRoutes", "createRefundRoutes",
  "createNotificationsRoutes", "getOrder", "getItem", "getStock", "getRefund", "getInvoice",
  "listItems", "listOrders", "listPayments", "listRefunds", "listInvoices", "listReservations",
  "listRestocks", "listNotifications", "listOutbox", "save", "find", "list",
]);

function round(value, digits = 3) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function unique(list) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function weightMap(tokens, weight = 1) {
  const m = new Map();
  for (const t of tokens) m.set(t, weight);
  return m;
}

function countOverlap(setA, setB) {
  let n = 0;
  for (const t of setA) if (setB.has(t)) n += 1;
  return n;
}

function isWordMention(text, word) {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(word)}(?![A-Za-z0-9_])`, "i").test(text);
}

function isSymbolMention(text, name) {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(name)}(?:s|d|ed|ing)?(?![A-Za-z0-9_])`, "i").test(text);
}

export function normalizePathname(raw) {
  let s = String(raw ?? "").trim();
  if (/^https?:\/\//i.test(s)) {
    try {
      s = new URL(s).pathname;
    } catch {
      // keep raw
    }
  }
  s = s.split(/[?#]/, 1)[0] ?? s;
  if (!s.startsWith("/")) s = `/${s}`;
  s = s.replace(/\/+/g, "/");
  if (s.length > 1) s = s.replace(/\/+$/, "");
  return s;
}

function pathSegments(p) {
  const n = normalizePathname(p);
  return n === "/" ? [] : n.split("/").filter(Boolean);
}

function isParamSegment(seg) {
  return seg.startsWith(":") || (seg.startsWith("{") && seg.endsWith("}"));
}

/** Match a FeatureMap route pattern (may contain {param}) or an Express-style literal against a concrete pathname. */
export function matchRouteTemplate(pattern, pathname) {
  const pSegs = pathSegments(pattern);
  const aSegs = pathSegments(pathname);
  if (pSegs.length !== aSegs.length) return { matched: false, literalSegments: 0 };
  let literalSegments = 0;
  for (let i = 0; i < pSegs.length; i += 1) {
    if (isParamSegment(pSegs[i])) continue;
    if (pSegs[i] !== aSegs[i]) return { matched: false, literalSegments: 0 };
    literalSegments += 1;
  }
  return { matched: true, literalSegments };
}

/** Canonical template key: every :param / {param} segment becomes "*". */
export function templateKey(route) {
  return pathSegments(route).map((s) => (isParamSegment(s) ? "*" : s)).join("/");
}

function roleBase(file) {
  if (/^server\/domains\/[^/]+\/service\.ts$/.test(file)) return 70;
  if (/^server\/domains\/[^/]+\/routes\.ts$/.test(file)) return 60;
  if (/^server\/domains\/[^/]+\/schemas\.ts$/.test(file)) return 60;
  if (file === "shared/domain-types.ts") return 56;
  if (/^server\/domains\/[^/]+\/(pricing|policy|reservation-policy|payment-gateway|outbox)\.ts$/.test(file)) return 68;
  if (file === "server/infra/unit-of-work.ts") return 67;
  if (/^server\/domains\/[^/]+\/repository\.ts$/.test(file)) return 56;
  if (/^server\/infra\//.test(file)) return 52;
  if (/^src\/features\/[^/]+\/components\//.test(file)) return 58;
  if (/^src\/features\/[^/]+\/pages\//.test(file)) return 50;
  if (/^src\/features\/[^/]+\/api\.ts$/.test(file)) return 48;
  if (/^src\//.test(file)) return 46;
  if (/^(packages|examples)\/.*\/src\/index\.tsx?$/.test(file)) return 48;
  if (/^packages\/protocol\/src\//.test(file)) return 55;
  if (/^packages\/.*\/src\//.test(file)) return 62;
  if (/^(packages\/.*\/)?scripts\/.*\.mjs$/.test(file)) return 56;
  if (/^examples\/.*\/src\//.test(file)) return 50;
  return 45;
}

function packageRootForFile(file) {
  const m = /^(packages\/(?:adapters|integrations)\/[^/]+|packages\/[^/]+|examples\/[^/]+)\//.exec(file);
  return m ? m[1] : null;
}

function buildRuleModel(index, rule) {
  const expand = typeof index.expandPaths === "function" ? (entries) => index.expandPaths(entries) : (entries) => entries ?? [];
  const resolveCmd = typeof index.resolveCommandTests === "function" ? (cmd) => index.resolveCommandTests(cmd) : () => [];
  const expandedInvariantFiles = expand(rule.invariantFiles ?? []);
  const expandedRuleFiles = expand(rule.files ?? []);
  const files = unique([...expandedInvariantFiles, ...expandedRuleFiles]);
  const sourceFiles = files.filter((f) => index.sourceTexts.has(f));
  const contractFiles = files.filter((f) => index.contracts.has(f));
  const testFileSet = new Set(index.scanned.testFiles);
  const domain = rule.id.split("-")[0];
  let domainKeywords;
  if (index.scanned.layout === "monorepo") {
    const parts = rule.id.split("-").filter((w) => w.length >= 3 && !["and", "the", "for", "with"].includes(w));
    const expanded = [];
    for (const p of parts) {
      expanded.push(p);
      if (p.endsWith("ies") && p.length > 4) expanded.push(`${p.slice(0, -3)}y`);
      else if (p.endsWith("s") && p.length > 4 && !p.endsWith("ss")) expanded.push(p.slice(0, -1));
    }
    domainKeywords = unique(expanded.length ? expanded : [domain]);
  } else {
    domainKeywords = domain === "notifications" ? ["notifications", "notification"] : [domain];
  }
  const declaredInvariantTestFiles = unique([
    ...(rule.invariants ?? []).flatMap((inv) => {
      const out = [];
      if (inv.verification?.testFile) out.push(inv.verification.testFile);
      if (inv.verification?.type === "test_command" && inv.verification?.command) {
        out.push(...resolveCmd(inv.verification.command));
      }
      return out;
    }),
    ...files.filter((f) => testFileSet.has(f)),
  ]);
  const packageDirs = unique(sourceFiles.map(packageRootForFile).filter(Boolean));

  // lexically weighted rule document (surface tokens, before IDF)
  const raw = new Map();
  const addField = (text, weight) => {
    if (!text) return;
    for (const t of new Set(tokenize(text))) raw.set(t, Math.max(raw.get(t) ?? 0, weight));
  };
  addField(rule.id, 3);
  addField(rule.description, 1);
  for (const inv of rule.invariants ?? []) {
    addField(inv.id, 3);
    addField(inv.description, 1);
  }
  for (const component of rule.components ?? []) addField(component, 2.2);
  for (const route of rule.routes ?? []) addField(route, 1.5);
  for (const file of files) {
    const base = path.posix.basename(file).replace(/\.[^.]+$/, "");
    addField(base, 0.9);
    const parts = file.split("/").filter((p) => !GENERIC_PATH_TOKENS.has(p) && !/\.[^.]+$/.test(p));
    addField(parts.join(" "), 0.7);
  }
  return {
    id: rule.id,
    rule,
    domain,
    domainKeywords,
    expandedInvariantFiles,
    expandedRuleFiles,
    files,
    sourceFiles,
    contractFiles,
    declaredInvariantTestFiles,
    packageDirs,
    rawWeights: raw,
    weights: null, // filled after IDF pass
    contextTokens: new Set(),
    symbols: sourceFiles.flatMap((f) => index.symbolsByFile.get(f) ?? []),
    testMentions: new Set(),
  };
}

export function createRouter(index) {
  const models = index.featureMap.rules.map((rule) => buildRuleModel(index, rule));
  const modelById = new Map(models.map((m) => [m.id, m]));
  const ruleCount = models.length;

  // IDF over the five rule documents.
  const df = new Map();
  for (const model of models) {
    for (const token of model.rawWeights.keys()) df.set(token, (df.get(token) ?? 0) + 1);
  }
  for (const model of models) {
    const weights = new Map();
    for (const [token, rawWeight] of model.rawWeights) {
      const idf = 1 + Math.log(ruleCount / (df.get(token) ?? 1));
      weights.set(token, rawWeight * idf);
    }
    model.weights = weights;
    model.contextTokens = new Set([...weights.keys()]);
  }

  // Test files that mention each rule's domain anywhere in their source: used
  // only to expand test coverage, never to route the primary target.
  for (const model of models) {
    for (const file of index.scanned.testFiles) {
      const lower = index.read(file).toLowerCase();
      if (model.domainKeywords.some((k) => isWordMention(lower, k))) model.testMentions.add(file);
    }
  }

  // Exported / public symbol names owned by exactly one rule. "Owned" means the
  // file lives under that rule's domain directory, or is one of the rule's
  // declared frontend files. A file merely cross-referenced by another rule's
  // invariantFiles (e.g. inventory/service.ts inside refund-lifecycle) does not
  // steal ownership. Shared hubs produce no unique-symbol bonus.
  const isMonorepo = index.scanned.layout === "monorepo";
  const modelOwnsSymbolFile = (model, file) => {
    const domainDir = /^server\/domains\/([^/]+)\//.exec(file)?.[1] ?? null;
    if (domainDir) return model.domain === domainDir;
    if (isMonorepo) {
      return model.expandedRuleFiles.includes(file) || model.expandedInvariantFiles.includes(file);
    }
    return model.expandedRuleFiles.includes(file);
  };
  const nameToRules = new Map();
  for (const model of models) {
    for (const sym of model.symbols) {
      if (!modelOwnsSymbolFile(model, sym.file)) continue;
      if (sym.kind === "method" && sym.visibility === "private") continue;
      const simple = sym.qualifiedName.split(".").pop();
      if (!simple || simple.length < 6 || GENERIC_SYMBOL_NAMES.has(simple)) continue;
      if (!nameToRules.has(simple)) nameToRules.set(simple, new Set());
      nameToRules.get(simple).add(model.id);
    }
  }
  const uniqueSymbolNames = [...nameToRules.entries()].filter(([, set]) => set.size === 1).map(([name]) => name);

  const ownerRulesForFile = (file) => {
    const domainDir = /^server\/domains\/([^/]+)\//.exec(file)?.[1] ?? null;
    if (domainDir) {
      return models
        .filter((m) => m.expandedRuleFiles.includes(file) || m.domain === domainDir || m.contractFiles.includes(file))
        .map((m) => m.id);
    }
    const explicit = models
      .filter((m) => m.expandedRuleFiles.includes(file) || m.contractFiles.includes(file))
      .map((m) => m.id);
    if (explicit.length > 0 || !isMonorepo) return explicit;
    return models.filter((m) => m.expandedInvariantFiles.includes(file)).map((m) => m.id);
  };
  const referencingRulesForFile = (file) => models.filter((m) => m.files.includes(file)).map((m) => m.id);
  const matchesDomainHint = (ruleId, domain) => {
    if (!domain) return true;
    const hintTokens = tokenize(domain);
    const model = modelById.get(ruleId);
    return hintTokens.some((t) => model.domainKeywords.includes(t) || model.domain === t || model.id.split("-").includes(t) || model.contextTokens.has(t));
  };

  // ---------------------------------------------------------------------
  // Query resolution
  // ---------------------------------------------------------------------

  function findInvariantExact(input) {
    for (const model of models) {
      for (const inv of model.rule.invariants ?? []) {
        if (inv.id === input || inv.verification?.testId === input) return { model, invariant: inv };
      }
    }
    return null;
  }

  function detectComponents(input) {
    const found = [];
    for (const [component, entries] of index.components) {
      if (isWordMention(input, component)) found.push({ component, entries });
    }
    return found;
  }

  function filterComponentEntries(entries, domain, queryTokens) {
    if (domain) {
      const filtered = entries.filter((e) => matchesDomainHint(e.ruleId, domain));
      if (filtered.length) return filtered;
    }
    // Textual domain disambiguation: "checkout OrderSummary" / "refund OrderSummary".
    const domainMentioned = new Set();
    for (const model of models) {
      if (model.domainKeywords.some((k) => queryTokens.has(k))) domainMentioned.add(model.id);
    }
    const matched = entries.filter((e) => domainMentioned.has(e.ruleId));
    if (matched.length > 0 && matched.length < entries.length) return matched;
    return entries;
  }

  function scoreRules(input, queryTokens) {
    const scored = models.map((model) => {
      const overlap = overlapScore(queryTokens, model.weights);
      let total = overlap.score;
      const bonuses = [];
      for (const inv of model.rule.invariants ?? []) {
        if (inv.id && input.includes(inv.id)) {
          total += 12;
          bonuses.push(`invariant-id:${inv.id}`);
        }
      }
      let symbolBonus = 0;
      for (const name of uniqueSymbolNames) {
        if (nameToRules.get(name)?.has(model.id) && isSymbolMention(input, name)) {
          symbolBonus += 6;
          bonuses.push(`symbol:${name}`);
        }
      }
      total += Math.min(symbolBonus, 18);
      for (const kw of model.domainKeywords) {
        if (isWordMention(input, kw)) {
          total += 1.5;
          bonuses.push(`domain:${kw}`);
        }
      }
      if (total > 0) {
        total += 0; // keep numeric shape stable
      }
      return {
        ruleId: model.id,
        score: round(total),
        lexicalScore: round(overlap.score),
        hits: overlap.hits,
        bonuses,
      };
    });
    scored.sort((a, b) => b.score - a.score || a.ruleId.localeCompare(b.ruleId));
    return scored;
  }

  function decideText(input, domain) {
    const queryTokens = new Set(tokenize(input));
    const components = detectComponents(input);
    if (components.length > 0) {
      const allEntries = components.flatMap((c) => c.entries.map((e) => ({ ...e, component: c.component })));
      const entries = filterComponentEntries(allEntries, domain, queryTokens);
      const ruleIds = unique(entries.map((e) => e.ruleId));
      if (ruleIds.length === 1) {
        const ruleEntries = entries.filter((e) => e.ruleId === ruleIds[0]);
        const files = unique(ruleEntries.map((e) => e.file));
        return {
          status: "ok",
          kind: "text",
          via: "component",
          ruleId: ruleIds[0],
          targetFile: files[0],
          components: unique(components.map((c) => c.component)),
          queryTokens,
        };
      }
      return {
        status: "ambiguous",
        kind: "text",
        reason: "component_name_matches_multiple_rules",
        candidates: entries.map((e) => ({ ruleId: e.ruleId, files: [e.file], component: e.component })),
        queryTokens,
      };
    }

    // Exact invariant id embedded in free text.
    const invMatches = [];
    for (const model of models) {
      for (const inv of model.rule.invariants ?? []) {
        if ((inv.id && input.includes(inv.id)) || (inv.verification?.testId && input.includes(inv.verification.testId))) {
          invMatches.push({ ruleId: model.id, invariantId: inv.id });
        }
      }
    }
    if (invMatches.length > 0) {
      const ruleIds = unique(invMatches.map((m) => m.ruleId));
      if (ruleIds.length === 1) {
        const finalTokens = new Set([...queryTokens, ...modelById.get(ruleIds[0]).contextTokens]);
        return { status: "ok", kind: "text", via: "invariant_in_text", ruleId: ruleIds[0], invariantIds: invMatches.map((m) => m.invariantId), queryTokens: finalTokens };
      }
    }

    const scored = scoreRules(input, queryTokens);
    const top = scored[0];
    const second = scored[1];
    if (!top || top.score < MIN_RULE_SCORE) {
      return { status: "not_found", kind: "text", reason: "no_rule_reaches_lexical_threshold", threshold: MIN_RULE_SCORE, ruleScores: scored, queryTokens };
    }
    if (second && second.score > 0 && top.score < second.score * RULE_DOMINANCE) {
      const tied = scored.filter((s) => s.score >= second.score - 0.001);
      return {
        status: "ambiguous",
        kind: "text",
        reason: "rule_scores_within_dominance_margin",
        dominance: RULE_DOMINANCE,
        candidates: tied.map((s) => ({ ruleId: s.ruleId, score: s.score })),
        ruleScores: scored,
        queryTokens,
      };
    }
    return { status: "ok", kind: "text", via: "lexical", ruleId: top.ruleId, ruleScores: scored, queryTokens };
  }

  function decideInvariant(input, domain) {
    const found = findInvariantExact(input);
    if (!found) return { status: "not_found", kind: "invariant", reason: "no_declared_invariant_or_testid_with_this_id", input };
    if (!matchesDomainHint(found.model.id, domain)) {
      return { status: "not_found", kind: "invariant", reason: "domain_hint_excludes_matching_rule", input };
    }
    const inv = found.invariant;
    const text = [inv.id, inv.description, inv.testId, found.model.rule.description].filter(Boolean).join(" ");
    return {
      status: "ok",
      kind: "invariant",
      via: "invariant_id",
      ruleId: found.model.id,
      invariantIds: [inv.id],
      queryTokens: new Set(tokenize(text)),
    };
  }

  function decideRoute(input, domain, method) {
    const pathname = normalizePathname(input);
    const queryTokens = new Set([...tokenize(pathname), ...tokenize(method ?? "")]);
    const featureMatches = [];
    for (const model of models) {
      for (const pattern of model.rule.routes ?? []) {
        const m = matchRouteTemplate(pattern, pathname);
        if (m.matched) {
          featureMatches.push({ ruleId: model.id, pattern, specificity: m.literalSegments * 100 + pattern.length, literalSegments: m.literalSegments });
        }
      }
    }
    const literalMatches = index.extracted.routes.filter(
      (r) => matchRouteTemplate(r.path, pathname).matched && (!method || r.method === method.toUpperCase())
    );
    if (featureMatches.length > 0) {
      const bestSpec = Math.max(...featureMatches.map((m) => m.specificity));
      const best = featureMatches.filter((m) => m.specificity === bestSpec);
      let ruleIds = unique(best.map((m) => m.ruleId));
      if (domain) {
        const filtered = ruleIds.filter((id) => matchesDomainHint(id, domain));
        if (filtered.length) ruleIds = filtered;
      }
      if (ruleIds.length > 1) {
        return {
          status: "ambiguous",
          kind: "route",
          reason: "route_pattern_declared_by_multiple_rules",
          candidates: best.map((m) => ({ ruleId: m.ruleId, files: [m.pattern], pattern: m.pattern })),
          pathname,
          queryTokens,
        };
      }
      return {
        status: "ok",
        kind: "route",
        via: "feature_map_route",
        ruleId: ruleIds[0],
        routePattern: best[0].pattern,
        pathname,
        routeLiterals: literalMatches,
        queryTokens,
      };
    }
    if (literalMatches.length > 0) {
      const files = unique(literalMatches.map((l) => l.file));
      const ruleIds = unique(files.flatMap((f) => ownerRulesForFile(f)));
      if (ruleIds.length === 1) {
        return { status: "ok", kind: "route", via: "route_literal", ruleId: ruleIds[0], pathname, routeLiterals: literalMatches, queryTokens };
      }
      if (ruleIds.length === 0) {
        return { status: "ok", kind: "route", via: "route_literal_unmapped", ruleId: null, targetFile: files[0], pathname, routeLiterals: literalMatches, queryTokens, confidence: "low" };
      }
      return {
        status: "ambiguous",
        kind: "route",
        reason: "route_literal_files_belong_to_multiple_rules",
        candidates: files.map((f) => ({ ruleId: ownerRulesForFile(f)[0] ?? null, files: [f], pattern: pathname })),
        pathname,
        queryTokens,
      };
    }
    return { status: "not_found", kind: "route", reason: "no_feature_route_or_route_literal_matches", pathname, queryTokens };
  }

  function decideFile(input, domain) {
    const normalized = String(input).trim().replaceAll("\\", "/").replace(/^\.\//, "");
    const indexed = [...index.scanned.sourceFiles, ...index.scanned.testCodeFiles, ...index.scanned.contractFiles];
    const indexedSet = new Set(indexed);
    let candidates;
    if (normalized.includes("/")) {
      if (indexedSet.has(normalized)) candidates = [normalized];
      else if (index.scanned.all.includes(normalized)) {
        return { status: "unsupported_file", kind: "file", reason: "file_exists_but_is_not_an_indexed_code_or_contract_file", input: normalized };
      } else {
        return { status: "not_found", kind: "file", reason: "no_such_indexed_file", input: normalized };
      }
    } else {
      candidates = indexed.filter((f) => path.posix.basename(f) === normalized).sort(byPath);
      if (candidates.length === 0) return { status: "not_found", kind: "file", reason: "no_indexed_file_with_this_basename", input: normalized };
      if (candidates.length > 1 && domain) {
        const filtered = candidates.filter((f) => {
          const owners = ownerRulesForFile(f);
          return owners.length > 0 && owners.some((id) => matchesDomainHint(id, domain));
        });
        if (filtered.length > 0) candidates = filtered;
      }
      if (candidates.length > 1) {
        return {
          status: "ambiguous",
          kind: "file",
          reason: "bare_filename_matches_multiple_directories",
          candidates: candidates.map((file) => ({
            file,
            ruleIds: ownerRulesForFile(file).length ? ownerRulesForFile(file) : referencingRulesForFile(file),
          })),
        };
      }
    }
    const file = candidates[0];
    const queryTokens = new Set(tokenize(file));

    if (/(^|\/)test\/.*\.test\.tsx?$/.test(file)) {
      const ownerRules = unique([
        ...models.filter((m) => m.declaredInvariantTestFiles.includes(file)).map((m) => m.id),
        ...models.filter((m) => m.domainKeywords.some((k) => isWordMention(file, k))).map((m) => m.id),
        ...models.filter((m) => m.testMentions.has(file)).map((m) => m.id),
      ]);
      return { status: "test_only", kind: "file", via: "test_file", file, ownerRules, queryTokens };
    }
    if (/(^|\/)contracts\/.*\.openapi\.json$/.test(file)) {
      const owners = ownerRulesForFile(file);
      return { status: "ok", kind: "file", via: "contract_file", ruleId: owners[0] ?? null, targetFile: file, contractTarget: true, queryTokens };
    }
    let owners = ownerRulesForFile(file);
    if (domain) {
      const filtered = owners.filter((id) => matchesDomainHint(id, domain));
      if (filtered.length) owners = filtered;
    }
    if (owners.length === 1) {
      return { status: "ok", kind: "file", via: "file_path", ruleId: owners[0], targetFile: file, queryTokens };
    }
    if (owners.length > 1) {
      return {
        status: "ambiguous",
        kind: "file",
        reason: "file_is_owned_by_multiple_rules",
        candidates: owners.map((id) => ({ ruleId: id, files: [file] })),
        input: file,
        queryTokens,
      };
    }
    // Unmapped code file: may still be reachable by 1-hop static graph.
    const deps = index.graph.getDependencies(file);
    const refs = index.graph.getReferrers(file).referrers;
    const neighbourRules = unique([...deps, ...refs].flatMap((f) => ownerRulesForFile(f)));
    if (neighbourRules.length > 0) {
      return { status: "ok", kind: "file", via: "import_graph_1hop", ruleId: neighbourRules[0], targetFile: file, confidence: "low", queryTokens };
    }
    return { status: "unmapped", kind: "file", via: "file_path", ruleId: null, targetFile: file, queryTokens };
  }

  function decide(query) {
    const input = String(query.input ?? query.query ?? "").trim();
    const domain = query.domain ?? null;
    const method = query.method ?? null;
    let kind = query.kind ?? null;
    if (!kind) {
      if (/^https?:\/\//i.test(input) || input.startsWith("/")) kind = "route";
      else if (findInvariantExact(input)) kind = "invariant";
      else if (index.components.has(input)) kind = "component";
      else if (/\.(tsx?|mjs|cjs|jsx?|json)$/i.test(input) || input.includes("/")) kind = "file";
      else kind = "text";
    }
    let decision;
    if (kind === "file") decision = decideFile(input, domain);
    else if (kind === "route") decision = decideRoute(input, domain, method);
    else if (kind === "invariant") decision = decideInvariant(input, domain);
    else if (kind === "component") {
      const entries = filterComponentEntries(index.components.get(input).map((e) => ({ ...e, component: input })), domain, new Set(tokenize(input)));
      const ruleIds = unique(entries.map((e) => e.ruleId));
      if (ruleIds.length === 1) {
        decision = { status: "ok", kind: "component", via: "component_name", ruleId: ruleIds[0], targetFile: entries.find((e) => e.ruleId === ruleIds[0]).file, queryTokens: new Set(tokenize(input)) };
      } else {
        decision = { status: "ambiguous", kind: "component", reason: "component_name_matches_multiple_rules", candidates: entries.map((e) => ({ ruleId: e.ruleId, files: [e.file] })) };
      }
    } else decision = decideText(input, domain);
    return { ...decision, input, domain, method, kind };
  }

  // ---------------------------------------------------------------------
  // Context building
  // ---------------------------------------------------------------------

  function isPureVisualUiQuery(input, queryTokens) {
    const text = String(input ?? "");
    if (/(?:^|[\s`"'(/])\/api\//i.test(text)) return false;
    let hasVisualCue = TAILWIND_CLASS_RE.test(text);
    TAILWIND_CLASS_RE.lastIndex = 0;
    for (const t of queryTokens) {
      if (CROSS_LAYER_CUES.has(t)) return false;
      if (VISUAL_STYLE_CUES.has(t)) hasVisualCue = true;
    }
    return hasVisualCue;
  }

  function rankFiles(model, decision, queryTokens, { pureUi = false } = {}) {
    const targetFile = decision.targetFile ?? null;
    const routeLiteralFile = decision.routeLiterals?.[0]?.file ?? null;
    const handlerRefs = new Set((decision.routeLiterals ?? []).flatMap((l) => l.handlerRefs ?? []));
    const inputText = String(decision.input ?? "");
    const twClasses = pureUi ? unique((inputText.match(TAILWIND_CLASS_RE) ?? []).map((s) => s.toLowerCase())) : [];
    const quotedPhrases = pureUi
      ? unique([...inputText.matchAll(/["“'`]([^"”'`]{3,40})["”'`]/g)].map((m) => m[1].trim()).filter((s) => /[A-Za-z]/.test(s)))
      : [];
    const scored = model.sourceFiles.map((file) => {
      let score = roleBase(file);
      const reasons = [];
      if (file === targetFile) {
        score += 200;
        reasons.push("target_file");
      }
      if (routeLiteralFile && file === routeLiteralFile) {
        score += 200;
        reasons.push("route_literal_file");
      }
      if (pureUi) {
        if (/^src\/features\/[^/]+\/components\//.test(file)) {
          score += 35;
          reasons.push("pure_ui_component");
          const srcText = index.sourceTexts.get(file) ?? "";
          const srcLower = srcText.toLowerCase();
          let srcBonus = 0;
          for (const cls of twClasses) {
            if (srcLower.includes(cls)) srcBonus += 12;
          }
          for (const phrase of quotedPhrases) {
            if (srcLower.includes(phrase.toLowerCase())) srcBonus += 10;
          }
          const srcToks = new Set(tokenize(srcText));
          const nonDomainQueryToks = [...queryTokens].filter((t) => !model.domainKeywords.includes(t) && t.length >= 3);
          let srcTokHits = 0;
          for (const t of nonDomainQueryToks) {
            if (srcToks.has(t)) srcTokHits += 1;
          }
          srcBonus += Math.min(srcTokHits * 2, 14);
          if (srcBonus > 0) {
            score += srcBonus;
            reasons.push(`ui_src=${srcBonus}`);
          }
        } else if (/^src\/features\/[^/]+\/pages\//.test(file)) {
          score += 10;
          reasons.push("pure_ui_page");
        }
      }
      const pathToks = new Set(tokenize(file.replace(/\.[^.]+$/, "")));
      const pathHits = countOverlap(queryTokens, pathToks);
      score += 2.2 * pathHits;
      const nameToks = new Set();
      for (const sym of index.symbolsByFile.get(file) ?? []) {
        for (const t of tokenize(sym.qualifiedName.replaceAll(".", " "))) nameToks.add(t);
      }
      const nameHits = countOverlap(queryTokens, nameToks);
      score += 1.8 * nameHits;
      let handlerHits = 0;
      if (handlerRefs.size > 0) {
        for (const sym of index.symbolsByFile.get(file) ?? []) {
          if (handlerRefs.has(sym.qualifiedName.split(".").pop())) handlerHits += 1;
        }
        score += 5 * handlerHits;
      }
      if (pathHits || nameHits || handlerHits) reasons.push(`path=${pathHits},names=${nameHits},handler=${handlerHits}`);
      return { file, score: round(score), reasons };
    });
    scored.sort((a, b) => b.score - a.score || byPath(a.file, b.file));
    return scored;
  }

  /**
   * Two-part relevance for a symbol in a non-target file:
   *   qScore = evidence from the query itself (name, signature, path, handler ref)
   *   cScore = evidence from the owning rule's declared vocabulary
   * A symbol is only a candidate if its file is a primary file, or the file has
   * a strong query hit (>= RELATED_MIN_Q). Output is a single globally ranked,
   * capped pool rather than "every rule file contributes K symbols".
   */
  const MAX_TARGET_SYMBOLS = 14;
  const MAX_NON_TARGET_SYMBOLS = 20;
  const PRIMARY_FILE_CAP = 6;
  const RELATED_FILE_CAP = 2;
  const PRIMARY_MIN_Q = 4.5;
  const RELATED_MIN_Q = 6.5;
  const PRIMARY_MIN_TOTAL = 5.0;
  const RELATED_MIN_TOTAL = 7.5;
  const UI_CUE_TOKENS = new Set([
    "component", "components", "page", "pages", "ui", "button", "buttons", "render",
    "renders", "display", "displays", "show", "shows", "screen", "form", "layout",
    "style", "padding", "px", "class", "receipt", "summary", "label", "click",
    "disabled", "submitting", "span", "div", "tailwind", "css", "visual", "interface",
  ]);

  function collectPrimaryImportBoosts(model, primaryFiles) {
    const modelSourceSet = new Set(model.sourceFiles ?? []);
    const valueImported = new Set();
    const typeImportedByFile = new Map();
    for (const from of primaryFiles) {
      const info = index.extracted.byFile.get(from);
      for (const imp of info?.importsResolved ?? []) {
        const to = imp.resolved;
        if (!to || to === from || !modelSourceSet.has(to)) continue;
        // Skip high-fan-in shared type hubs (e.g. shared/domain-types.ts).
        if (index.graph.getReferrers(to).count > 25) continue;
        for (const spec of imp.specifiers) {
          if (!spec.imported || spec.imported === "*" || spec.imported === "default") continue;
          const isType = spec.kind === "type" || imp.importKind === "type";
          if (!isType) valueImported.add(`${to}#${spec.imported}`);
          if (!typeImportedByFile.has(to)) typeImportedByFile.set(to, new Set());
          typeImportedByFile.get(to).add(spec.imported);
        }
      }
    }
    return { valueImported, typeImportedByFile };
  }

  function symbolEvidence(sym, file, model, queryTokens, handlerRefs, inputLower = "", importBoosts = null, { isTarget = false } = {}) {
    const nameTokens = new Set(tokenize(sym.qualifiedName.replaceAll(".", " ")));
    const isMethod = sym.kind === "method" && Boolean(sym.parent);
    const simpleName = sym.qualifiedName.split(".").pop();
    const ownNameTokens = new Set(tokenize(isMethod ? simpleName : sym.qualifiedName.replaceAll(".", " ")));
    const sigTokens = new Set(tokenize(sym.signature));
    const pathTokens = new Set(tokenize(file.replace(/\.[^.]+$/, "")));
    const simple = simpleName;
    const qName = uniqueHits(queryTokens, ownNameTokens);
    const qSig = uniqueHits(queryTokens, sigTokens);
    const qPath = uniqueHits(queryTokens, pathTokens);
    const cName = uniqueHits(model.contextTokens, nameTokens);
    const cSig = uniqueHits(model.contextTokens, sigTokens);
    const explicitMention =
      simple.length >= 6 &&
      !GENERIC_SYMBOL_NAMES.has(simple) &&
      new RegExp(`(?<![a-z0-9_])${escapeRegex(simple.toLowerCase())}(?:s|d|ed|ing)?(?![a-z0-9_])`).test(inputLower);
    const isPassiveType = sym.kind === "interface" || sym.kind === "type";
    // Cap passive type/interface signature hits when not explicitly named so
    // wide DTO definitions do not crowd out executable methods/functions.
    const effectiveSigCount = !isTarget && isPassiveType && !explicitMention ? Math.min(qSig.count, 3) : qSig.count;
    let qScore = 3.2 * qName.weighted + 1.5 * effectiveSigCount + 1.0 * qPath.count;
    let cScore = 0.45 * cName.count + 0.2 * cSig.count;
    if (sym.exported) {
      qScore += 0.8;
      cScore += 0.5;
    }
    if (!isTarget) {
      if (sym.kind === "function" || sym.kind === "method") qScore += 1.4;
      else if ((sym.kind === "const" || sym.kind === "enum") && sym.exported) qScore += 1.2;
      else if (isPassiveType && !explicitMention) qScore -= 1.2;
    }
    if (handlerRefs.has(simple)) qScore += 8;
    // An explicit mention of the symbol's own name in the query is the
    // strongest deterministic signal available (e.g. "completeRefund",
    // "priceInvoiceLines", "InventoryService.reserve").
    if (explicitMention) {
      qScore += 6;
    }
    // Structural relevance from the 1-hop static import graph: symbols
    // explicitly imported/consumed by primary rule files (or factories
    // producing an imported interface) receive a moderate structural boost.
    let importedBoost = false;
    if (!isTarget && importBoosts) {
      if (importBoosts.valueImported.has(`${file}#${sym.qualifiedName}`) || importBoosts.valueImported.has(`${file}#${sym.name}`)) {
        qScore += 3.2;
        cScore += 0.5;
        importedBoost = true;
      } else if (sym.exported && sym.kind === "function") {
        const importedNames = importBoosts.typeImportedByFile.get(file);
        if (importedNames) {
          for (const typeName of importedNames) {
            if (isWordMention(sym.signature, typeName)) {
              qScore += 2.8;
              cScore += 0.5;
              importedBoost = true;
              break;
            }
          }
        }
      } else if (sym.kind === "method" && sym.parent && importBoosts.valueImported.has(`${file}#${sym.parent}`) && qName.count > 0) {
        qScore += 2.5;
        cScore += 0.4;
        importedBoost = true;
      }
    }
    return {
      qScore: round(qScore),
      cScore: round(cScore),
      total: round(qScore + cScore),
      qName: qName.count,
      qSig: qSig.count,
      qPath: qPath.count,
      handler: handlerRefs.has(simple),
      explicitMention,
      importedBoost,
    };
  }

  function selectSymbols(model, decision, files, queryTokens, { narrowFastpath = false, targetFileOverride = null } = {}) {
    const targetFile = targetFileOverride ?? decision.targetFile ?? null;
    const routeLiteralFile = decision.routeLiterals?.[0]?.file ?? null;
    const handlerRefs = new Set((decision.routeLiterals ?? []).flatMap((l) => l.handlerRefs ?? []));
    const primarySet = new Set(files.primary);
    const inputLower = String(decision.input ?? "").toLowerCase();
    const importBoosts = narrowFastpath ? null : collectPrimaryImportBoosts(model, files.primary);
    const selected = [];
    const seen = new Set();
    const push = (sym, file, role, score, evidence = null) => {
      const key = `${file}#${sym.qualifiedName}`;
      if (seen.has(key)) return;
      seen.add(key);
      selected.push({
        file,
        name: sym.name,
        qualifiedName: sym.qualifiedName,
        kind: sym.kind,
        exported: sym.exported,
        visibility: sym.visibility ?? null,
        signature: sym.signature,
        startLine: sym.startLine,
        endLine: sym.endLine,
        role,
        score: round(score),
        ...(evidence ? { evidence: { query: evidence.qScore, rule: evidence.cScore } } : {}),
        source: `${file}:${sym.startLine}-${sym.endLine}`,
      });
    };

    // 1) Explicit target file (path / component / narrow UI fastpath):
    //    its full public surface, in source order.
    if (targetFile && index.symbolsByFile.has(targetFile)) {
      const syms = index.symbolsByFile.get(targetFile) ?? [];
      const scored = syms.map((sym) => ({ sym, ev: symbolEvidence(sym, targetFile, model, queryTokens, handlerRefs, inputLower, null, { isTarget: true }) }));
      const pathOnly = decision.kind === "file" && decision.via === "file_path";
      const exported = scored.filter((x) => x.sym.exported);
      const inner = pathOnly
        ? []
        : scored
            .filter((x) => !x.sym.exported && x.ev.total >= 4.0)
            .sort((a, b) => b.ev.total - a.ev.total || a.sym.start - b.sym.start)
            .slice(0, 2);
      const classStart = new Map();
      for (const x of [...exported, ...inner]) {
        if (x.sym.kind === "class") classStart.set(x.sym.name, x.sym.start);
      }
      // Main declarations first (class + its public methods, standalone
      // functions), then supporting interfaces/types. This makes the leading
      // emitted symbol the file's primary entry point rather than a prop/deps
      // interface that happens to be declared earlier.
      const sortKey = (x) => {
        const mainKinds = x.sym.kind === "function" || x.sym.kind === "class" || x.sym.kind === "const" || x.sym.kind === "enum";
        if (x.sym.kind === "method" && x.sym.parent && classStart.has(x.sym.parent)) return [0, classStart.get(x.sym.parent), x.sym.start];
        if (mainKinds) return [0, x.sym.start, x.sym.start];
        return [1, x.sym.start, x.sym.start];
      };
      const picked = [...exported, ...inner]
        .sort((a, b) => {
          const ka = sortKey(a);
          const kb = sortKey(b);
          return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
        })
        .slice(0, MAX_TARGET_SYMBOLS);
      for (const x of picked) push(x.sym, targetFile, "target", x.ev.total, x.ev);
    }

    // Narrow single-file UI/component edit fastpath: emit ONLY target component's
    // public surface; do not pull in the global backend rule pool.
    if (narrowFastpath) return selected;

    // 2) Route-literal handler file: its exported route factory is the entry point.
    if (routeLiteralFile && routeLiteralFile !== targetFile && index.symbolsByFile.has(routeLiteralFile)) {
      for (const sym of index.symbolsByFile.get(routeLiteralFile) ?? []) {
        if (!sym.exported) continue;
        const ev = symbolEvidence(sym, routeLiteralFile, model, queryTokens, handlerRefs, inputLower, importBoosts);
        push(sym, routeLiteralFile, primarySet.has(routeLiteralFile) ? "rule" : "related", ev.total, ev);
      }
    }

    // 3) Global pool from the other rule files.
    const pool = [];
    for (const file of [...files.primary, ...files.related]) {
      if (file === targetFile || file === routeLiteralFile) continue;
      for (const sym of index.symbolsByFile.get(file) ?? []) {
        const simple = sym.qualifiedName.split(".").pop();
        // Dependency / prop / state bags describe wiring, not behaviour; they
        // are only emitted when they are the explicit target file's surface.
        if (/(Deps|Props|State)$/.test(simple)) continue;
        const ev = symbolEvidence(sym, file, model, queryTokens, handlerRefs, inputLower, importBoosts);
        pool.push({ sym, file, ev });
      }
    }
    const bestQueryByFile = new Map();
    for (const x of pool) {
      bestQueryByFile.set(x.file, Math.max(bestQueryByFile.get(x.file) ?? 0, x.ev.qScore));
    }
    const hasUiCue = [...queryTokens].some((t) => UI_CUE_TOKENS.has(t));
    const handlerFiles = new Set(pool.filter((x) => x.ev.handler).map((x) => x.file));
    const allowed = (file) => {
      if (file.startsWith("src/features/") && !hasUiCue) return false;
      if (primarySet.has(file) && ((bestQueryByFile.get(file) ?? 0) >= PRIMARY_MIN_Q || handlerFiles.has(file))) return true;
      return (bestQueryByFile.get(file) ?? 0) >= RELATED_MIN_Q;
    };
    const sorted = pool.filter((x) => allowed(x.file)).sort((a, b) => b.ev.total - a.ev.total || byPath(a.file, b.file) || a.sym.start - b.sym.start);
    const perFile = new Map();
    const chosen = [];
    for (const x of sorted) {
      if (chosen.length >= MAX_NON_TARGET_SYMBOLS) break;
      const isPrimary = primarySet.has(x.file);
      const cap = isPrimary ? PRIMARY_FILE_CAP : RELATED_FILE_CAP;
      if ((perFile.get(x.file) ?? 0) >= cap) continue;
      if (x.ev.total < (isPrimary ? PRIMARY_MIN_TOTAL : RELATED_MIN_TOTAL)) continue;
      perFile.set(x.file, (perFile.get(x.file) ?? 0) + 1);
      chosen.push(x);
    }
    chosen.sort((a, b) => b.ev.total - a.ev.total || byPath(a.file, b.file) || a.sym.start - b.sym.start);

    // Per-primary-file diversity top-slice: keep top 4 overall by score (plus any
    // explicitly named symbols), then promote the leading behavioral symbol from
    // each remaining qualified primary file that is structurally coupled
    // (imported by primary) or scores strongly (>= 65% of top score).
    const isBehavioral = (sym) => sym.kind === "function" || sym.kind === "method" || sym.kind === "class" || sym.kind === "const" || sym.kind === "enum";
    const keyOf = (x) => `${x.file}#${x.sym.qualifiedName}`;
    const topScore = chosen[0]?.ev.total ?? 0;
    const topPrefix = [];
    const placed = new Set();
    for (const x of chosen.slice(0, 4)) {
      topPrefix.push(x);
      placed.add(keyOf(x));
    }
    for (const x of chosen) {
      if (x.ev.explicitMention && !placed.has(keyOf(x)) && topPrefix.length < 6) {
        topPrefix.push(x);
        placed.add(keyOf(x));
      }
    }
    const coveredPrimary = new Set(topPrefix.filter((x) => primarySet.has(x.file)).map((x) => x.file));
    const promoted = [];
    for (const file of files.primary) {
      if (file === targetFile || file === routeLiteralFile || coveredPrimary.has(file)) continue;
      if (index.graph.getReferrers(file).count > 25) continue;
      if (decision.kind !== "route" && /\/routes\.ts$/.test(file)) continue;
      const bestForFile = chosen.find(
        (x) =>
          x.file === file &&
          !placed.has(keyOf(x)) &&
          isBehavioral(x.sym) &&
          x.ev.qScore >= PRIMARY_MIN_Q &&
          (x.ev.importedBoost || x.ev.total >= topScore * 0.65)
      );
      if (bestForFile) {
        promoted.push(bestForFile);
        placed.add(keyOf(bestForFile));
      }
    }
    promoted.sort((a, b) => b.ev.total - a.ev.total || byPath(a.file, b.file) || a.sym.start - b.sym.start);
    const rest = chosen.filter((x) => !placed.has(keyOf(x)));
    for (const x of [...topPrefix, ...promoted, ...rest]) {
      push(x.sym, x.file, primarySet.has(x.file) ? "rule" : "related", x.ev.total, x.ev);
    }
    return selected;
  }

  function selectOneHop(model, decision, files, selectedSymbols) {
    // Expand 1-hop from the explicit target (if any), the route-literal handler
    // file (if any), then the first primary files. High-fan-in shared hubs
    // (> 25 static referrers, e.g. shared/domain-types.ts) stay in `files` but
    // are not expanded here, otherwise the referrer list alone dwarfs the
    // symbol context. The exclusion is explicit in `excludedHubFiles`.
    const candidates = unique([
      ...(decision.targetFile ? [decision.targetFile] : []),
      ...(decision.routeLiterals?.[0]?.file ? [decision.routeLiterals[0].file] : []),
      ...files.primary,
    ]).filter((f) => index.sourceTexts.has(f) || index.testTexts.has(f));
    const excludedHubFiles = [];
    const ofFiles = [];
    for (const f of candidates) {
      const refCount = index.graph.getReferrers(f).count;
      if (refCount > 25) {
        excludedHubFiles.push({ file: f, referrers: refCount });
        continue;
      }
      ofFiles.push(f);
      if (ofFiles.length >= 3) break;
    }
    const depSet = new Set();
    const refSet = new Set();
    for (const f of ofFiles) {
      for (const d of index.graph.getDependencies(f)) depSet.add(d);
      for (const r of index.graph.getReferrers(f).referrers) refSet.add(r);
    }
    const dependencies = [...depSet].sort(byPath);
    const referrers = [...refSet].sort(byPath);
    const imports = [];
    for (const from of ofFiles) {
      const info = index.extracted.byFile.get(from);
      for (const imp of info?.importsResolved ?? []) {
        if (!imp.resolved) continue;
        const names = imp.specifiers.map((s) => s.imported).filter(Boolean);
        if (names.length === 0) continue;
        imports.push({ from, to: imp.resolved, names, importKind: imp.importKind });
      }
    }
    const selectedKeys = new Set(selectedSymbols.map((s) => `${s.file}#${s.qualifiedName}`));
    const importedSymbols = [];
    const seen = new Set();
    for (const from of ofFiles) {
      const info = index.extracted.byFile.get(from);
      for (const imp of info?.importsResolved ?? []) {
        if (!imp.resolved) continue;
        const targetSyms = index.symbolsByFile.get(imp.resolved) ?? [];
        if (importedSymbols.length >= 14) break;
        for (const spec of imp.specifiers) {
          if (!spec.imported || spec.imported === "*" || spec.imported === "default") continue;
          const sym = targetSyms.find((s) => s.qualifiedName === spec.imported);
          if (!sym) continue;
          const key = `${imp.resolved}#${sym.qualifiedName}`;
          if (selectedKeys.has(key) || seen.has(key)) continue;
          seen.add(key);
          importedSymbols.push({
            file: imp.resolved,
            name: sym.name,
            qualifiedName: sym.qualifiedName,
            kind: sym.kind,
            exported: sym.exported,
            signature: sym.signature,
            startLine: sym.startLine,
            endLine: sym.endLine,
            role: "one_hop_import",
            importedBy: [from],
            importKind: spec.kind ?? imp.importKind,
            source: `${imp.resolved}:${sym.startLine}-${sym.endLine}`,
          });
        }
      }
    }
    return { ofFiles, excludedHubFiles, dependencies, referrers, imports, importedSymbols };
  }

  function orderedClosure(contract, roots) {
    const order = [];
    const seen = new Set();
    const queue = roots.filter(Boolean);
    while (queue.length) {
      const name = queue.shift();
      if (!name || seen.has(name) || name === "ErrorResponse" || !contract.schemaMap[name]) continue;
      seen.add(name);
      order.push(name);
      for (const field of contract.schemaMap[name].fields) {
        for (const ref of field.refs ?? []) if (!seen.has(ref)) queue.push(ref);
      }
    }
    return order;
  }

  function opTokens(op) {
    return tokenize(
      [op.method, op.path, op.operationId, op.summary, op.description, ...op.parameters, ...op.requestSchemas, ...op.responseSchemas.flatMap((r) => r.schemas)]
        .filter(Boolean)
        .join(" ")
    );
  }

  function selectContracts(model, decision, queryTokens, selectedOpHints, targetFile) {
    const output = [];
    const contextTokens = model.contextTokens;
    for (const cf of model.contractFiles) {
      const contract = index.contracts.get(cf);
      if (!contract) continue;
      let selectedOps = [];
      let match = "text";
      if (decision.kind === "file" && decision.contractTarget) {
        selectedOps = [...contract.operations];
        match = "contract_file";
      } else if (decision.kind === "route" && (decision.routeLiterals?.length || decision.routePattern)) {
        const keys = new Set([
          ...(decision.routeLiterals ?? []).map((l) => `${l.method} ${templateKey(l.path)}`),
          ...(decision.routePattern ? [`* ${templateKey(decision.routePattern)}`] : []),
        ]);
        selectedOps = contract.operations.filter((op) => keys.has(`${op.method} ${templateKey(op.path)}`) || keys.has(`* ${templateKey(op.path)}`));
        match = "route";
      }
      let scoredOps = [];
      if (selectedOps.length === 0) {
        scoredOps = contract.operations
          .map((op) => {
            const toks = opTokens(op);
            const qScore = overlapScore(queryTokens, weightMap(toks)).score;
            const rScore = overlapScore(contextTokens, weightMap(toks)).score;
            return { op, score: round(2.0 * qScore + 0.6 * rScore) };
          })
          .sort((a, b) => b.score - a.score || a.op.path.localeCompare(b.op.path) || a.op.method.localeCompare(b.op.method));
        const topScore = scoredOps[0]?.score ?? 0;
        const picked = scoredOps.filter((x) => x.score >= Math.max(2.0, topScore * 0.45)).slice(0, 3).map((x) => x.op);
        selectedOps = picked.length > 0 ? picked : contract.operations.slice(0, 3);
        match = "text";
      }
      // Preserve contract declaration order.
      selectedOps = contract.operations.filter((op) => selectedOps.includes(op));
      const rootNames = unique([
        ...(selectedOpHints ?? []),
        ...selectedOps.flatMap((op) => [...op.requestSchemas, ...op.responseSchemas.flatMap((r) => r.schemas)]),
      ]);
      const schemaNames = orderedClosure(contract, rootNames).slice(0, 12);
      output.push({
        file: cf,
        title: contract.title,
        openapiVersion: contract.openapiVersion,
        match,
        operations: selectedOps.map((op) => ({
          method: op.method,
          path: op.path,
          operationId: op.operationId,
          summary: op.summary,
          requestSchemas: op.requestSchemas,
          responseSchemas: op.responseSchemas.filter((r) => r.status.startsWith("2") || r.schemas.some((s) => s !== "ErrorResponse")).map((r) => ({ status: r.status, schemas: r.schemas })),
        })),
        schemas: schemaNames.map((name) => contract.schemaMap[name]),
      });
    }
    return output;
  }

  function selectTests(model, decision, queryTokens, targetFile, { narrowFastpath = false } = {}) {
    const querySet = new Set(queryTokens);
    const declaredInvariantByTestId = new Map();
    for (const inv of model.rule.invariants ?? []) {
      if (inv.verification?.testFile) declaredInvariantByTestId.set(`${inv.verification.testFile}::${inv.verification.testId ?? inv.id}`, inv.id);
    }

    if (narrowFastpath && targetFile) {
      const targetStem = path.posix.basename(targetFile).replace(/\.[^.]+$/, "");
      const directReferrers = new Set(index.graph.getReferrers(targetFile).referrers);
      const indirectTestImporters = new Set();
      for (const ref of directReferrers) {
        if (/(^|\/)test\//.test(ref)) indirectTestImporters.add(ref);
        for (const r2 of index.graph.getReferrers(ref).referrers) {
          if (/(^|\/)test\//.test(r2)) indirectTestImporters.add(r2);
        }
      }
      const uiCandidates = [];
      for (const file of index.scanned.testFiles) {
        const info = index.extracted.byFile.get(file);
        const tests = info?.tests ?? [];
        if (tests.length === 0) continue;
        const isUiPath = /(^|\/)test\/ui\//.test(file);
        const importsTarget = indirectTestImporters.has(file);
        const pathHit = model.domainKeywords.some((k) => isWordMention(file.replaceAll("/", " ").replaceAll("-", " "), k) || file.includes(`/${k}`));
        const srcText = index.testTexts.get(file) ?? "";
        const mentionsTarget = isWordMention(srcText, targetStem);
        if (!importsTarget && !mentionsTarget && !(isUiPath && pathHit)) continue;
        for (const test of tests) {
          const titleToks = new Set(tokenize(test.fullName));
          const titleHits = countOverlap(querySet, titleToks);
          const contextHits = countOverlap(model.contextTokens, titleToks);
          let score = 4.0 * titleHits + 1.5 * contextHits;
          const matchedBy = [];
          if (importsTarget) {
            score += 12;
            matchedBy.push("imports_target_component");
          }
          if (mentionsTarget) {
            score += 6;
            matchedBy.push("mentions_target_component");
          }
          if (isUiPath && pathHit) {
            score += 8;
            matchedBy.push("ui_test_matches_domain");
          }
          if (titleHits > 0) matchedBy.push("title_overlap");
          uiCandidates.push({
            file,
            line: test.line,
            testId: test.testId,
            name: test.name,
            fullName: test.fullName,
            declaredInvariantFor: null,
            matchedBy,
            score: round(score),
          });
        }
      }
      uiCandidates.sort((a, b) => b.score - a.score || byPath(a.file, b.file) || a.line - b.line);
      if (uiCandidates.length > 0) {
        return uiCandidates.slice(0, 5).map(({ score, ...rest }) => ({ ...rest, relevanceScore: score }));
      }
    }

    const targetPkgDir = targetFile ? packageRootForFile(targetFile) : null;
    const targetTestReferrers = new Set(
      targetFile ? index.graph.getReferrers(targetFile).referrers.filter((r) => /(^|\/)test\//.test(r)) : []
    );
    const candidates = [];
    for (const file of index.scanned.testFiles) {
      const info = index.extracted.byFile.get(file);
      const tests = info?.tests ?? [];
      if (tests.length === 0) continue;
      const declared = model.declaredInvariantTestFiles.includes(file);
      const pathHit = model.domainKeywords.some((k) => isWordMention(file.replaceAll("/", " ").replaceAll("-", " "), k) || file.includes(`/${k}`));
      const mention = model.testMentions.has(file);
      const crossInvariant = !isMonorepo && mention && /^test\/invariants\//.test(file) && !declared;
      const contractTest = !isMonorepo && mention && /contracts\.openapi\.test\.ts$/.test(file);
      const samePkg = isMonorepo && model.packageDirs.some((dir) => file.startsWith(`${dir}/test/`));
      const importsTarget = targetTestReferrers.has(file);
      const sameTargetPkg = Boolean(targetPkgDir && file.startsWith(`${targetPkgDir}/test/`));
      if (!declared && !pathHit && !crossInvariant && !contractTest && !samePkg && !importsTarget) continue;
      const filePathToks = new Set(tokenize(file.replace(/\.[^.]+$/, "")));
      const filePathQueryHits = countOverlap(querySet, filePathToks);
      for (const test of tests) {
        const titleToks = new Set(tokenize(test.fullName));
        const titleHits = countOverlap(querySet, titleToks);
        const contextHits = countOverlap(model.contextTokens, titleToks);
        const titleHasDomain = model.domainKeywords.some((k) => isWordMention(test.fullName, k) || titleToks.has(k));
        if (contractTest && !declared && !pathHit) {
          if (titleHits === 0 && !titleHasDomain) continue;
        }
        if (crossInvariant && !declared && !pathHit && titleHits === 0 && !titleHasDomain) continue;
        if (samePkg && !declared && !pathHit && !importsTarget && titleHits === 0 && filePathQueryHits === 0) continue;
        let score = 3.0 * titleHits + 2.2 * contextHits + (isMonorepo ? 2.5 * filePathQueryHits : 0);
        const matchedBy = [];
        if (importsTarget) {
          score += 12;
          matchedBy.push("imports_target_file");
        }
        if (sameTargetPkg) {
          score += 8;
          matchedBy.push("same_package_as_target");
        }
        if (declared) {
          score += 6;
          matchedBy.push("declared_invariant_test_file");
        }
        if (pathHit) {
          score += 3;
          matchedBy.push("test_path_matches_domain");
        }
        if (mention) matchedBy.push("test_source_mentions_domain");
        if (titleHasDomain) {
          score += 4;
          matchedBy.push("title_mentions_domain");
        }
        if (titleHits > 0) matchedBy.push("title_overlap");
        candidates.push({
          file,
          line: test.line,
          testId: test.testId,
          name: test.name,
          fullName: test.fullName,
          declaredInvariantFor: declared ? declaredInvariantByTestId.get(`${file}::${test.testId}`) ?? null : null,
          matchedBy,
          score: round(score),
        });
      }
    }
    candidates.sort((a, b) => b.score - a.score || byPath(a.file, b.file) || a.line - b.line);
    return candidates.slice(0, 10).map(({ score, ...rest }) => ({ ...rest, relevanceScore: score }));
  }

  function emptyContext(decision, message) {
    return {
      status: decision.status,
      confidence: "none",
      target: { kind: decision.kind, input: decision.input ?? null },
      rules: [],
      candidates: decision.candidates ?? [],
      files: { primary: [], related: [] },
      symbols: [],
      oneHop: { ofFiles: [], dependencies: [], referrers: [], imports: [], importedSymbols: [] },
      contracts: [],
      tests: [],
      message,
    };
  }

  function build(query) {
    const decision = decide(query);
    if (decision.status === "not_found") return { decision, context: emptyContext(decision, "No indexed file, route, invariant, component or vocabulary match. Nothing is returned rather than guessing.") };
    if (decision.status === "unsupported_file") return { decision, context: emptyContext(decision, "The file exists in the repository but is not an indexed code/contract file. No symbols are emitted.") };
    if (decision.status === "ambiguous") {
      const files = unique((decision.candidates ?? []).flatMap((c) => c.files ?? []).filter((f) => /\.[a-z]+$/i.test(f) && !f.startsWith("/")));
      return {
        decision,
        context: {
          ...emptyContext(decision, "Query is ambiguous. Candidates are listed without choosing one; add a path, route, component or domain hint."),
          confidence: "low",
          candidates: decision.candidates,
          candidateFiles: files,
        },
      };
    }
    if (decision.status === "test_only") {
      const info = index.extracted.byFile.get(decision.file);
      const tests = (info?.tests ?? []).map((t) => ({
        file: decision.file,
        line: t.line,
        testId: t.testId,
        name: t.name,
        fullName: t.fullName,
        declaredInvariantFor: findInvariantExact(t.testId ?? "")?.invariant?.id ?? null,
        matchedBy: ["target_test_file"],
      }));
      const rawOneHop = selectOneHop({}, decision, { primary: [decision.file] }, []);
      const oneHop = {
        ...rawOneHop,
        importedSymbols: rawOneHop.importedSymbols.filter((s) => /(^|\/)test\//.test(s.file)),
      };
      return {
        decision,
        context: {
          status: "test_only",
          confidence: "low",
          target: { kind: "file", input: decision.input, resolvedFile: decision.file, scope: "test_only" },
          rules: [],
          ownerRules: decision.ownerRules,
          candidates: [],
          files: { primary: [decision.file], related: [] },
          symbols: [],
          oneHop,
          contracts: [],
          tests,
          message: "Target is a test file. Only its own test cases are returned; no production symbol is attributed to this file.",
        },
      };
    }

    const model = decision.ruleId ? modelById.get(decision.ruleId) : null;
    if (!model) {
      // Unmapped / route-literal-unmapped code file: symbols from the target only.
      const targetFile = decision.targetFile ?? null;
      const queryTokens = decision.queryTokens ?? new Set(tokenize(decision.input ?? ""));
      const files = { primary: targetFile ? [targetFile] : [], related: [] };
      const ctx = {
        status: "ok",
        confidence: decision.confidence ?? "low",
        target: { kind: decision.kind, input: decision.input, resolvedFile: targetFile, mapping: decision.via ?? "unmapped" },
        rules: [],
        candidates: [],
        files,
        symbols: [],
        oneHop: selectOneHop({}, decision, files, []),
        contracts: [],
        tests: [],
        message: "File is not owned by a FeatureMap rule; returning target symbols and 1-hop graph only.",
      };
      if (targetFile) {
        const modelShim = { contextTokens: new Set(), sourceFiles: [targetFile] };
        ctx.symbols = selectSymbols(modelShim, decision, files, queryTokens);
      }
      return { decision, context: ctx };
    }

    // Query tokens are kept separate from the owning rule's vocabulary:
    // `qScore` uses only query evidence, `cScore` uses rule vocabulary, and a
    // non-primary file only enters the symbol pool on strong query evidence.
    const queryTokens = new Set(decision.queryTokens ?? tokenize(decision.input ?? ""));
    const pureUi = (decision.kind === "text" || decision.kind === "component") && isPureVisualUiQuery(decision.input, queryTokens);
    const fileScores = rankFiles(model, decision, queryTokens, { pureUi });

    // Narrow single-file UI/component edit fastpath: when a text/component query
    // carries visual/style cues, zero cross-layer/backend cues, and cleanly
    // resolves to a single frontend component under src/features/*/components/.
    let targetFile = decision.targetFile ?? null;
    let narrowFastpath = false;
    if (pureUi) {
      if (targetFile && /^src\/features\/[^/]+\/components\//.test(targetFile)) {
        narrowFastpath = true;
      } else if (!targetFile && fileScores[0] && /^src\/features\/[^/]+\/components\//.test(fileScores[0].file)) {
        const second = fileScores[1];
        if (!second || fileScores[0].score >= second.score + 4) {
          targetFile = fileScores[0].file;
          narrowFastpath = true;
        }
      }
    }

    let primary;
    let related;
    if (narrowFastpath && targetFile) {
      primary = [targetFile];
      related = [];
    } else if (decision.kind === "file" && decision.contractTarget) {
      primary = [];
      related = fileScores.map((s) => s.file);
    } else if (decision.kind === "file" && targetFile) {
      primary = [targetFile];
      related = fileScores.map((s) => s.file).filter((f) => f !== targetFile);
    } else {
      primary = fileScores.slice(0, 5).map((s) => s.file);
      related = fileScores.slice(5).map((s) => s.file);
    }
    const files = { primary, related };
    const effectiveDecision = targetFile && targetFile !== decision.targetFile ? { ...decision, targetFile, narrowFastpath } : { ...decision, narrowFastpath };
    const selectedSymbols = selectSymbols(model, effectiveDecision, files, queryTokens, { narrowFastpath, targetFileOverride: targetFile });
    const oneHop = selectOneHop(model, effectiveDecision, files, selectedSymbols);
    const contracts = narrowFastpath ? [] : selectContracts(model, effectiveDecision, queryTokens, decision.kind === "route" ? [] : null, targetFile);
    const tests = selectTests(model, effectiveDecision, queryTokens, targetFile, { narrowFastpath });
    const ruleScore = (decision.ruleScores ?? []).find((s) => s.ruleId === model.id) ?? null;
    let confidence = "high";
    if (decision.kind === "text") confidence = ruleScore && decision.ruleScores[1]?.score > 0 && ruleScore.score < decision.ruleScores[1].score * 1.75 ? "medium" : "high";
    if (decision.confidence === "low") confidence = "low";

    return {
      decision: effectiveDecision,
      context: {
        status: "ok",
        confidence,
        target: {
          kind: decision.kind,
          input: decision.input,
          ...(targetFile ? { resolvedFile: targetFile } : {}),
          ...(decision.routePattern ? { routePattern: decision.routePattern } : {}),
          ...(decision.routeLiterals?.length ? { routeLiterals: decision.routeLiterals.map((l) => `${l.method} ${l.path}`) } : {}),
          mapping: narrowFastpath ? `${decision.via ?? "lexical"}:narrow_ui_fastpath` : decision.via,
        },
        rules: [{ id: model.id, role: "primary", ...(ruleScore ? { lexicalScore: ruleScore.score } : {}) }],
        ...(model.rule.invariants?.length ? { invariants: model.rule.invariants.map((inv) => ({ id: inv.id, severity: inv.severity, testFile: inv.verification?.testFile ?? null, testId: inv.verification?.testId ?? null })) } : {}),
        candidates: [],
        files,
        fileRanking: fileScores.map((s) => ({ file: s.file, score: s.score, primary: primary.includes(s.file) })),
        symbols: selectedSymbols,
        oneHop,
        contracts,
        tests,
        message: null,
      },
    };
  }

  return { build, models, modelById, scoreRules, decide, MIN_RULE_SCORE, RULE_DOMINANCE };
}
