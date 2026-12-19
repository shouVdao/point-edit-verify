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

/** Split camelCase / snake_case / kebab-case / paths into lowercase word tokens. */
export function rawTokens(text) {
  const spaced = String(text)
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
