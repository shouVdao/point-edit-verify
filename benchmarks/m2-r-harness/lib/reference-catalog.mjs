/**
 * Read-only loader for Layer 1 candidate summaries and Layer 2 exact markdown
 * from `docs/reference-skills/*.md`.
 *
 * Strictly read-only: NEVER writes to or modifies `docs/reference-skills/**`.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS_DIR = path.resolve(THIS_DIR, "..");
export const REPO_ROOT = path.resolve(HARNESS_DIR, "..", "..");
export const REFERENCE_SKILLS_DIR = path.join(REPO_ROOT, "docs", "reference-skills");

/**
 * Curated Layer 1 metadata index anchored to the exact files in `docs/reference-skills/`.
 * Key counterexamples mirror `docs/reference-skills/README.md §1`.
 */
export const REFERENCE_SKILL_INDEX = Object.freeze([
  {
    id: "retry-one-business-effect",
    refCode: "R1",
    file: "checkout-retry.md",
    keyCounterexample:
      "Deduplicating only by orderId or a page-level constant key swallows subsequent legitimate operations (e.g. partial refunds / installments) and causes cross-order/cross-tenant collision or silent key overwrite without 409.",
  },
  {
    id: "optimistic-rollback-is-compensation",
    refCode: "R3",
    file: "optimistic-update-rollback.md",
    keyCounterexample:
      "Restoring a whole-object snapshot on error (or relying only on mutationFn-level scope) clobbers confirmed concurrent field writes or resurrects earlier failed optimistic values when refetch is offline; temp IDs must be replaced by server IDs on success.",
  },
  {
    id: "visual-hierarchy-interaction-feedback",
    refCode: "R8",
    file: "visual-hierarchy-interaction-feedback.md",
    keyCounterexample:
      "Red borders + disabled submit without readable reason, 1s double-click debounce mistaken for idempotency on slow >1s responses, document.getElementById failing across Shadow DOM, re-render focus theft, or using role='alert'+auto-focus on high-frequency auto-save.",
  },
  {
    id: "transaction-boundary-outbox",
    refCode: "R9",
    file: "transaction-boundaries.md",
    keyCounterexample:
      "Using outbox without a relay or atomic consumer eventId dedup loses events/duplicates side effects; copying eShop's no-request-hash or catch-and-persist handler skips 409 and poisons failed keys; local-only multi-row writes without external events do not need outbox; orderId-level dedup swallows multiple partial refunds.",
  },
  {
    id: "async-retry-dedup",
    refCode: "R10",
    file: "async-task-retry-dedup.md",
    keyCounterexample:
      "Treating queue dedup as business idempotency fails on stalled re-delivery/TTL expiry; overly coarse dedup key or TTL > period swallows next legitimate periodic trigger; setting worker-wide maxStartedAttempts truncates unrelated high-retry batch jobs.",
  },
]);

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) return { meta: {}, body: markdown };
  const rawYaml = match[1];
  const meta = {};
  for (const line of rawYaml.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_]+):\s*(.+)$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[kv[1]] = val;
  }
  return { meta, body: markdown.slice(match[0].length) };
}

function extractTitle(meta, body) {
  if (meta.title) return meta.title;
  const h1 = body.match(/^#\s+(.+)$/m);
  return h1 ? h1[1].trim() : meta.id ?? "Untitled";
}

function extractApplicableWhen(body) {
  const m = body.match(/^\*\*(?:适用条件|适用前提)\*\*\s*([^\r\n]+)/m);
  if (!m) return "";
  return m[1].trim().slice(0, 260);
}

/** @type {Map<string, any> | null} */
let _cachedCatalog = null;

/**
 * Loads all registered Reference Skills directly from `docs/reference-skills/*.md`.
 */
export function loadReferenceCatalog({ forceReload = false } = {}) {
  if (_cachedCatalog && !forceReload) return _cachedCatalog;

  const catalog = new Map();
  for (const entry of REFERENCE_SKILL_INDEX) {
    const absPath = path.join(REFERENCE_SKILLS_DIR, entry.file);
    if (!existsSync(absPath)) {
      throw new Error(`Reference Skill file not found: ${absPath}`);
    }
    const buf = readFileSync(absPath);
    const markdown = buf.toString("utf8");
    const { meta, body } = parseFrontmatter(markdown);
    const frontmatterId = meta.id ?? entry.id;
    if (frontmatterId !== entry.id) {
      throw new Error(
        `Reference Skill id mismatch in ${entry.file}: expected "${entry.id}", found "${frontmatterId}"`
      );
    }
    const title = extractTitle(meta, body);
    const applicableWhen = extractApplicableWhen(body);
    const bytes = buf.length;
    const estTokens = Math.ceil(bytes / 4);
    const sha256 = sha256Buffer(buf);

    catalog.set(entry.id, {
      id: entry.id,
      refCode: entry.refCode,
      file: entry.file,
      relPath: `docs/reference-skills/${entry.file}`,
      absPath,
      title,
      domain: meta.domain ?? "general",
      status: meta.status ?? "reviewed",
      authority: meta.authority ?? "reference_advisory",
      applicableWhen,
      keyCounterexample: entry.keyCounterexample,
      bytes,
      estTokens,
      sha256,
      markdown,
    });
  }

  _cachedCatalog = catalog;
  return catalog;
}

/**
 * Returns Layer 1 candidate summary objects (NO Layer 2 body text) for the given skill IDs.
 * @param {string[]} ids
 */
export function getLayer1CandidateSummaries(ids) {
  const catalog = loadReferenceCatalog();
  return ids.map((id) => {
    const item = catalog.get(id);
    if (!item) {
      throw new Error(`Unknown reference skill id: "${id}"`);
    }
    return {
      id: item.id,
      refCode: item.refCode,
      title: item.title,
      domain: item.domain,
      applicableWhen: item.applicableWhen,
      keyCounterexample: item.keyCounterexample,
      estTokens: item.estTokens,
      authority: item.authority,
    };
  });
}

/**
 * Returns exact Layer 2 markdown text for a single Reference Skill ID, restricted
 * optionally to the task's allowed candidate IDs.
 *
 * @param {string} id
 * @param {{ allowedIds?: string[] }} [options]
 */
export function getLayer2ReferenceSkill(id, { allowedIds = null } = {}) {
  const catalog = loadReferenceCatalog();
  const normalizedId = String(id ?? "").trim();
  if (Array.isArray(allowedIds) && !allowedIds.includes(normalizedId)) {
    return null;
  }
  const item = catalog.get(normalizedId);
  if (!item) return null;
  return {
    id: item.id,
    refCode: item.refCode,
    title: item.title,
    domain: item.domain,
    authority: item.authority,
    status: item.status,
    sha256: item.sha256,
    estTokens: item.estTokens,
    markdown: item.markdown,
  };
}
