import type {
  FeatureContextResult,
  FeatureContextSummaryItem,
  SelectionFeatureContextSummary,
} from "@pev/protocol";
import type { StaticImportGraph } from "@pev/core";
import {
  TRUTH_HIERARCHY_NOTICE,
  clearValidatedFeatureMapCache,
  loadValidatedFeatureMap,
} from "./feature-map-validator.js";
import {
  matchFeatureMetadata,
} from "./feature-matcher.js";
import {
  clearFeatureSkillContentCache,
  resolveFeatureContentWithLoadedMap,
} from "./skill-content-loader.js";

export {
  DEFAULT_FEATURE_MAP_FILENAME,
  DEFAULT_MAX_BYTES_PER_SKILL,
  DEFAULT_MAX_SKILLS,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_SKILL_DIR,
  FeatureMapValidationError,
  HARD_MAX_SKILLS,
  TRUTH_HIERARCHY_NOTICE,
  clearValidatedFeatureMapCache,
  loadFeatureMap,
  loadFeatureMapSync,
  loadValidatedFeatureMap,
  validateFeatureMapConfig,
  type LoadedFeatureMap,
} from "./feature-map-validator.js";
export {
  resolveFeatureInvariants,
  resolveFeatureInvariantsForFilesSync,
  resolveFeatureMetadata,
  matchFeatureMetadata,
  type FeatureSkillMetadata,
  type ResolveFeatureInvariantsInput,
  type ResolveFeatureMetadataInput,
  type ResolvedFeatureMetadata,
} from "./feature-matcher.js";
export {
  clearFeatureSkillContentCache,
  getFeatureSkillContentCacheSize,
  resolveFeatureContent,
  type ResolveFeatureContentInput,
} from "./skill-content-loader.js";

export interface ResolveFeatureContextInput {
  projectRoot: string;
  skillDir?: string;
  file?: string;
  components?: readonly string[];
  route?: string;
  importGraph?: StaticImportGraph;
  includeContent?: boolean;
  includeImportGraph?: boolean;
  maxSkills?: number;
  maxBytesPerSkill?: number;
  maxTotalBytes?: number;
}

/** Clears both validated-map and Skill-content caches (project-root isolated caches). */
export function clearContextRouterCaches(): void {
  clearValidatedFeatureMapCache();
  clearFeatureSkillContentCache();
}

/**
 * Deterministic, read-only Feature Skill context router.
 *
 * Layered flow (v0.3 M1.2-2):
 *   1. loadValidatedFeatureMap / resolveFeatureMetadata match rules purely in memory;
 *   2. resolveFeatureContent runs only for the selected Skill candidates and
 *      performs realpath containment + mtime/realpath-validated caching;
 *   3. includeContent=false validates containment and file size but performs
 *      ZERO Skill body reads, hash computations, or title parsing.
 *
 * Public input/output shape remains backwards compatible. Optional fields tied
 * to reading a body (content/title/fileHash) are omitted when not read.
 */
export async function resolveFeatureContext(
  input: ResolveFeatureContextInput
): Promise<FeatureContextResult> {
  const loaded = loadValidatedFeatureMap(input.projectRoot, input.skillDir);
  const metadata = matchFeatureMetadata(loaded, input);
  const includeContent = input.includeContent ?? true;
  const skills = await resolveFeatureContentWithLoadedMap(loaded, {
    projectRoot: input.projectRoot,
    ...(input.skillDir !== undefined ? { skillDir: input.skillDir } : {}),
    skills: metadata.skills,
    includeContent,
    ...(input.maxBytesPerSkill !== undefined
      ? { maxBytesPerSkill: input.maxBytesPerSkill }
      : {}),
    ...(input.maxTotalBytes !== undefined
      ? { maxTotalBytes: input.maxTotalBytes }
      : {}),
  });

  return {
    skillDir: metadata.skillDir,
    ...(metadata.sourceFile !== undefined
      ? { sourceFile: metadata.sourceFile }
      : {}),
    ...(metadata.route !== undefined ? { route: metadata.route } : {}),
    trustLevel: "repo_advisory",
    truthHierarchyNotice: TRUTH_HIERARCHY_NOTICE,
    skills,
    invariants: metadata.invariants,
    omittedCount: metadata.omittedCount,
  };
}

/**
 * Resolves metadata-only Feature Context for browser Overlay display.
 * Raw Skill markdown bodies are NEVER read for or sent over the browser channel.
 */
export async function resolveSelectionFeatureSummary(
  input: Omit<ResolveFeatureContextInput, "includeContent">
): Promise<SelectionFeatureContextSummary | undefined> {
  try {
    const result = await resolveFeatureContext({
      ...input,
      includeContent: false,
    });
    if (result.skills.length === 0 && result.invariants.length === 0) {
      return undefined;
    }
    const summarySkills: FeatureContextSummaryItem[] = result.skills.map(
      (skill) => ({
        path: skill.path,
        ruleIds: skill.ruleIds,
        matchedBy: skill.matchedBy,
        source: skill.source,
        ...(skill.title ? { title: skill.title } : {}),
        byteLength: skill.byteLength,
      })
    );
    return {
      skillDir: result.skillDir,
      skills: summarySkills,
      invariants: result.invariants,
    };
  } catch {
    return undefined;
  }
}
