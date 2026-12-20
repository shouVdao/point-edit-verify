/**
 * Deterministic, dependency-free tokenisation used for lexical routing only.
 * No embeddings, no learned weights, no LLM.
 */

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "by",
  "from", "at", "is", "are", "be", "as", "that", "this", "it", "its", "into",
  "per", "when", "any", "all", "each", "after", "before", "one", "only",
  "must", "should", "never", "more", "than", "then", "same", "new", "but",
  "not", "no", "if", "so", "do", "does", "done", "has", "have", "use", "used",
  "using", "via", "across", "within", "while", "their", "there", "these",
  "those", "which", "who", "what", "where", "how", "why", "can", "could",
  "will", "would", "may", "might", "still", "also", "just", "very", "about",
  "over", "under", "between", "without", "both", "either", "other", "some",
  "such", "up", "out", "we", "you", "they", "he", "she", "i", "me", "my",
  "our", "your", "them", "his", "her", "been", "being", "was", "were", "had",
  "here", "own", "too", "off", "own", "its", "it's", "please", "need", "needs",
  "want", "find", "inspect", "look", "give", "make", "sure", "part", "one",
  "add", "adds", "across", "inside", "back", "stay", "stays", "keep", "keeps",
  "other", "others", "unchanged", "logic", "implements", "existing", "exactly",
]);

/**
 * Generic identifier words are weak evidence when they appear in symbol names:
 * every `*Service`, `list*`, `get*` or `*Response` would otherwise match any
 * query that happens to say "service", "list" or "response".
 */
export const NAME_TOKEN_WEIGHT = new Map([
  ["service", 0.3], ["deps", 0.15], ["props", 0.2], ["page", 0.4], ["pages", 0.4],
  ["list", 0.4], ["get", 0.3], ["set", 0.3], ["save", 0.3], ["find", 0.4],
  ["create", 0.4], ["build", 0.4], ["to", 0.25], ["by", 0.25], ["with", 0.4],
  ["new", 0.3], ["update", 0.3], ["load", 0.3], ["use", 0.4], ["store", 0.4],
  ["repository", 0.4], ["api", 0.4], ["input", 0.6], ["request", 0.6],
  ["result", 0.6], ["record", 0.6], ["item", 0.6], ["data", 0.4], ["model", 0.4],
  ["status", 0.6], ["type", 0.4], ["types", 0.4],
]);

/**
 * Lightweight, domain-agnostic CJK-to-English software engineering term bridge.
 * Only consulted when input text contains CJK Unified Ideographs; zero effect
 * on ASCII/English queries. Deterministic, zero-LLM, no embeddings.
 */
const CJK_TERM_BRIDGE = [
  ["结账", "checkout"],
  ["下单", "checkout order"],
  ["支付", "payment pay"],
  ["扣款", "capture payment"],
  ["付款", "payment pay"],
  ["回执", "receipt"],
  ["订单", "order"],
  ["库存", "inventory stock"],
  ["预留", "reserve reservation"],
  ["扣减", "deduct"],
  ["回补", "restock"],
  ["计费", "billing"],
  ["账单", "invoice billing"],
  ["发票", "invoice"],
  ["费率", "fee"],
  ["手续费", "fee"],
  ["四舍五入", "round rounding"],
  ["舍入", "round rounding"],
  ["小计", "subtotal"],
  ["退款", "refund"],
  ["通知", "notification notifications"],
  ["投递", "deliver delivery"],
  ["入队", "enqueue"],
  ["发件箱", "outbox"],
  ["去重", "dedupe deduplicate"],
  ["重试", "retry"],
  ["重放", "replay"],
  ["并发", "concurrent"],
  ["幂等", "idempotency"],
  ["事务", "transaction"],
  ["原子", "atomic"],
  ["回滚", "rollback"],
  ["超时", "timeout"],
  ["契约", "contract"],
  ["按钮", "button"],
  ["内边距", "padding"],
  ["外边距", "margin"],
  ["间距", "spacing"],
  ["样式", "style"],
  ["文案", "label text"],
  ["提交", "submit"],
  ["禁用", "disabled"],
  ["渲染", "render"],
  ["组件", "component"],
  ["页面", "page"],
  ["校验", "validation schema"],
  ["兼容", "compatible"],
  ["路由", "route"],
  ["接口", "api endpoint"],
  ["响应", "response"],
  ["请求", "request"],
  ["网关", "gateway"],
];

const HAS_CJK_RE = /[\u4e00-\u9fff]/;

function expandCjkBridge(text) {
  if (!HAS_CJK_RE.test(text)) return text;
  const extras = [];
  for (const [zh, en] of CJK_TERM_BRIDGE) {
    if (text.includes(zh)) extras.push(en);
  }
  return extras.length > 0 ? `${text} ${extras.join(" ")}` : text;
}

/** Split camelCase / snake_case / kebab-case / paths into lowercase word tokens. */
export function rawTokens(text) {
  const bridged = expandCjkBridge(String(text));
  const spaced = bridged
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ");
  return spaced
    .split(/\s+/)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 2);
}

/**
 * Light, additive stemming. A token keeps its surface form and gains plausible
 * base forms (plural, -ing, -ed) so "reservations" matches "reservation" and
 * "rounded"/"rounding" match "round". Purely lexical; no language model.
 */
export function stemVariants(token) {
  const variants = new Set([token]);
  if (token.length > 4 && token.endsWith("ies")) {
    variants.add(`${token.slice(0, -3)}y`);
  }
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("us")) {
    variants.add(token.slice(0, -1));
  }
  if (token.length > 5 && token.endsWith("ing")) {
    variants.add(token.slice(0, -3));
    variants.add(`${token.slice(0, -3)}e`);
  }
  if (token.length > 4 && token.endsWith("y")) {
    // delivery -> deliver, summary -> summar (harmless extra surface match)
    variants.add(token.slice(0, -1));
  }
  if (token.length > 4 && token.endsWith("ed")) {
    variants.add(token.slice(0, -2));
    variants.add(token.slice(0, -1));
  }
  return variants;
}

/** Tokenise text into an ordered, de-duplicated list of surface+stem variants. */
export function tokenize(text, { keepStopwords = false } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of rawTokens(text)) {
    if (!keepStopwords && STOPWORDS.has(raw)) continue;
    for (const variant of stemVariants(raw)) {
      if (variant.length < 2) continue;
      if (!keepStopwords && STOPWORDS.has(variant)) continue;
      if (!seen.has(variant)) {
        seen.add(variant);
        out.push(variant);
      }
    }
  }
  return out;
}

export function tokenSet(text, options) {
  return new Set(tokenize(text, options));
}

/**
 * Collapse morphological variants to one comparison key so that a query
 * containing "reservations" (raw) and "reservation" (stem) does not get
 * counted twice against a symbol that happens to contain both.
 */
export function canonicalToken(token) {
  let x = token;
  if (x.length > 4 && x.endsWith("ies")) x = `${x.slice(0, -3)}y`;
  else if (x.length > 3 && x.endsWith("s") && !x.endsWith("ss") && !x.endsWith("us")) x = x.slice(0, -1);
  if (x.length > 5 && x.endsWith("ing")) x = x.slice(0, -3);
  if (x.length > 4 && x.endsWith("ed")) x = x.slice(0, -2);
  if (x.length > 4 && x.endsWith("y")) x = x.slice(0, -1);
  if (x.length > 4 && x.endsWith("e")) x = x.slice(0, -1);
  return x;
}

/** Count a query token set against a target token set, one hit per canonical word. */
export function uniqueHits(queryTokens, targetSet) {
  const seen = new Set();
  let count = 0;
  let weighted = 0;
  for (const token of queryTokens) {
    if (!targetSet.has(token)) continue;
    const canon = canonicalToken(token);
    if (seen.has(canon)) continue;
    seen.add(canon);
    count += 1;
    weighted += NAME_TOKEN_WEIGHT.get(token) ?? NAME_TOKEN_WEIGHT.get(canon) ?? 1;
  }
  return { count, weighted };
}

/** Weighted overlap between a token set and a weighted token map. */
export function overlapScore(queryTokens, weightedTokens) {
  let score = 0;
  const hits = [];
  for (const token of queryTokens) {
    const weight = weightedTokens.get(token);
    if (weight !== undefined && weight > 0) {
      score += weight;
      hits.push(token);
    }
  }
  return { score, hits: hits.sort() };
}

/** Stable tie-break comparison for path strings. */
export function byPath(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
