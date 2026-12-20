/**
 * Builds strictly fair, deterministic initial context briefs for the
 * symbol-routing A/B worker pilot:
 *
 *   - Arm A (`file_baseline`): full file contents (`===== FILE: ... =====`) of
 *     the matched FeatureMap rule(s)'s `invariantFiles + files + skills +
 *     declared invariant testFiles`.
 *   - Arm B (`symbol_routed`): compact symbol-level output from
 *     `renderContext(router.build({ kind: "text", input: PROMPTS[taskId] }))`.
 *
 * Fairness & anti-leakage guarantees:
 *   1. Rule selection ALWAYS comes from the router's own deterministic routing
 *      on the verbatim frozen `PROMPTS[taskId]` — NEVER from gold rule metadata.
 *   2. When `cloneDir` is provided (live worker run), ALL source/test/contract
 *      contents and Oxc AST spans are read strictly from `cloneDir` (the
 *      task-start buggy snapshot), while read-only `.agent/skill/**` metadata
 *      falls back to `s0Dir`. This guarantees ZERO leakage of clean S0 answers
 *      into Arm A or Arm B for T2/T4/T5/T6.
 *   3. Both arms receive identical neutral prompt framing.
 */
import path from "node:path";
import { PROMPTS } from "../../../m2-harness/lib/prompts.mjs";
import { buildIndex } from "../../lib/load.mjs";
import { createRouter } from "../../lib/router.mjs";
import { renderContext } from "../../lib/render.mjs";
import { baselineTextForFiles, estimateText, ruleFileBaseline } from "../../lib/measure.mjs";
import { byPath } from "../../lib/tokens.mjs";
import { DEFAULT_S0_DIR } from "./workspace.mjs";

export const BRIEF_FRAMING_NOTE =
  "This read-only context brief was pre-computed from repository metadata. You may still use all repository tools to inspect, search, edit, or verify files.";

export const PILOT_ARM_LABELS = Object.freeze({
  A: "file_baseline",
  B: "symbol_routed",
});

const indexCache = new Map();

function unique(list) {
  return [...new Set(list)];
}

async function getIndexedRouter({ repoDir, skillSourceDir }) {
  const key = `${path.resolve(repoDir)}|${skillSourceDir ? path.resolve(skillSourceDir) : ""}`;
  if (indexCache.has(key)) return indexCache.get(key);
  const index = await buildIndex({ repoArg: repoDir, skillSourceDir });
  const router = createRouter(index);
  const entry = { index, router };
  indexCache.set(key, entry);
  return entry;
}

export function clearBriefCache() {
  indexCache.clear();
}

/**
 * Formats the final user message combining the frozen task prompt and the
 * neutral read-only context brief section (identical framing for Arm A and B).
 *
 * @param {string} taskPrompt
 * @param {string} briefBody
 */
export function formatUserPromptWithBrief(taskPrompt, briefBody) {
  return [
    taskPrompt,
    "",
    "## Initial Repository Context Brief",
    BRIEF_FRAMING_NOTE,
    "",
    briefBody.trimEnd(),
  ].join("\n");
}

/**
 * Computes both Arm A (file_baseline) and Arm B (symbol_routed) briefs for one
 * M2 task (`T1..T6`), using the router's own deterministic rule selection on
 * `PROMPTS[taskId]` (never gold rules).
 *
 * @param {{
 *   taskId: string,
 *   cloneDir?: string | null,
 *   s0Dir?: string,
 * }} options
 */
export async function computeTaskBriefs(options) {
  const taskId = String(options.taskId ?? "").toUpperCase();
  const taskPrompt = PROMPTS[taskId];
  if (!taskPrompt) {
    throw new Error(`Unknown taskId "${taskId}": not found in m2-harness/lib/prompts.mjs`);
  }
  const s0Dir = path.resolve(options.s0Dir ?? DEFAULT_S0_DIR);
  const codeDir = options.cloneDir ? path.resolve(options.cloneDir) : s0Dir;
  const { index, router } = await getIndexedRouter({
    repoDir: codeDir,
    skillSourceDir: s0Dir,
  });

  const { decision, context } = router.build({ kind: "text", input: taskPrompt });

  let matchedRuleIds = [];
  let routingNote = null;
  if (context.status === "ok" && context.rules.length > 0) {
    matchedRuleIds = context.rules.map((r) => r.id);
  } else if (context.status === "ambiguous") {
    matchedRuleIds = unique((context.candidates ?? []).map((c) => c.ruleId).filter(Boolean)).sort();
    routingNote = `Router returned ambiguous (${decision.reason ?? "tied"}); Arm A includes union of candidate rule baselines and Arm B renders the router's unresolved candidate output honestly.`;
  } else {
    routingNote = `Router returned ${context.status} (${decision.reason ?? "no match"}); neither arm injects rule files.`;
  }

  // Arm A: full file contents of matched rule(s) (invariantFiles + files + skills + declared invariant testFiles)
  let armAFiles = [];
  let armAText = "";
  if (matchedRuleIds.length === 1) {
    const base = ruleFileBaseline(index, matchedRuleIds[0]);
    armAFiles = base.files;
    armAText = base.text;
  } else if (matchedRuleIds.length > 1) {
    const allFiles = unique(matchedRuleIds.flatMap((id) => ruleFileBaseline(index, id).files)).sort(byPath);
    const built = baselineTextForFiles(index, allFiles);
    armAFiles = built.files;
    armAText = built.text;
  } else {
    armAText = "(No repository FeatureMap rule matched automatically for this prompt.)\n";
  }

  // Arm B: compact symbol-level output from renderContext(...)
  const armBText = renderContext(context, { repoLabel: "benchmarks/midsize-commerce-probe" });
  const armBFiles = unique([
    ...(context.files?.primary ?? []),
    ...(context.symbols ?? []).map((s) => s.file),
    ...(context.oneHop?.importedSymbols ?? []).map((s) => s.file),
    ...(context.contracts ?? []).map((c) => c.file),
    ...(context.tests ?? []).map((t) => t.file),
  ]).sort(byPath);

  const armAEst = estimateText(armAText);
  const armBEst = estimateText(armBText);
  const compressionRatio =
    armBEst.estTokens > 0 ? Number((armAEst.estTokens / armBEst.estTokens).toFixed(3)) : null;
  const savingsPct =
    armAEst.estTokens > 0 ? Number(((1 - armBEst.estTokens / armAEst.estTokens) * 100).toFixed(1)) : null;

  return {
    taskId,
    taskPrompt,
    codeSource: options.cloneDir ? "task_clone" : "s0_static",
    routing: {
      status: context.status,
      confidence: context.confidence,
      mapping: context.target?.mapping ?? decision.via ?? null,
      reason: decision.reason ?? null,
      matchedRuleIds,
      primaryFiles: context.files?.primary ?? [],
      symbolCount: context.symbols?.length ?? 0,
      importedSymbolCount: context.oneHop?.importedSymbols?.length ?? 0,
      contractCount: context.contracts?.length ?? 0,
      testCount: context.tests?.length ?? 0,
      topRuleScores: (decision.ruleScores ?? []).slice(0, 3).map((s) => ({
        ruleId: s.ruleId,
        score: s.score,
      })),
      note: routingNote,
    },
    arms: {
      A: {
        arm: "A",
        label: PILOT_ARM_LABELS.A,
        briefText: armAText,
        userMessage: formatUserPromptWithBrief(taskPrompt, armAText),
        briefFiles: armAFiles,
        fileCount: armAFiles.length,
        estimate: armAEst,
      },
      B: {
        arm: "B",
        label: PILOT_ARM_LABELS.B,
        briefText: armBText,
        userMessage: formatUserPromptWithBrief(taskPrompt, armBText),
        briefFiles: armBFiles,
        fileCount: armBFiles.length,
        estimate: armBEst,
      },
    },
    staticComparison: {
      armAEstTokens: armAEst.estTokens,
      armBEstTokens: armBEst.estTokens,
      compressionRatio,
      savingsPct,
    },
  };
}

/**
 * Computes static Arm A vs Arm B brief table across T1..T6.
 */
export async function computeAllTaskBriefs({ s0Dir = DEFAULT_S0_DIR, tasks = ["T1", "T2", "T3", "T4", "T5", "T6"] } = {}) {
  const results = [];
  for (const taskId of tasks) {
    results.push(await computeTaskBriefs({ taskId, s0Dir }));
  }
  return results;
}
