import {
  PathEscapeError,
  normalizeAndContainPath,
  type StaticImportGraph,
} from "@pev/core";
import type {
  FeatureMatchReason,
  FeatureRouteRule,
  RelationSource,
  VerifiableInvariantRef,
} from "@pev/protocol";
import {
  DEFAULT_MAX_SKILLS,
  DEFAULT_SKILL_DIR,
  HARD_MAX_SKILLS,
  TRUTH_HIERARCHY_NOTICE,
  loadValidatedFeatureMap,
  type LoadedFeatureMap,
} from "./feature-map-validator.js";

function normalizePosix(inputPath: string): string {
  return inputPath.replaceAll("\\", "/").replace(/^\.\//, "");
}

function normalizeRoutePathname(rawRoute: string): string | null {
  const trimmed = rawRoute.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.pathname || "/";
    } catch {
      return null;
    }
  }
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  return withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
}

function matchesFilePattern(normalizedFile: string, rawPattern: string): boolean {
  const normalizedPattern = normalizePosix(rawPattern.trim());
  if (normalizedPattern.length === 0) {
    return false;
  }
  if (normalizedPattern.endsWith("/")) {
    return normalizedFile.startsWith(normalizedPattern);
  }
  return (
    normalizedFile === normalizedPattern ||
    normalizedFile.startsWith(`${normalizedPattern}/`)
  );
}

function matchesRoutePattern(pathname: string, rawPattern: string): boolean {
  const normalizedPattern = normalizeRoutePathname(rawPattern);
  if (!normalizedPattern) {
    return false;
  }
  if (normalizedPattern === "/") {
    return pathname === "/";
  }
  const cleanPattern = normalizedPattern.replace(/\/+$/, "");
  const cleanPathname = pathname.replace(/\/+$/, "") || "/";
  return (
    cleanPathname === cleanPattern ||
    cleanPathname.startsWith(`${cleanPattern}/`)
  );
}

function normalizeSource(source: unknown): RelationSource {
  if (
    source === "declared" ||
    source === "static_analysis" ||
    source === "runtime_observed" ||
    source === "heuristic"
  ) {
    return source;
  }
  return "declared";
}

function isValidInvariant(value: unknown): value is VerifiableInvariantRef {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.id === "string" &&
    rec.id.trim().length > 0 &&
    typeof rec.description === "string" &&
    rec.description.trim().length > 0 &&
    (rec.severity === "warning" || rec.severity === "critical")
  );
}

function matchRuleFilePatterns(
  rule: FeatureRouteRule,
  targetFile: string
): boolean {
  const patterns = [
    ...(Array.isArray(rule.invariantFiles) ? rule.invariantFiles : []),
    ...(Array.isArray(rule.files) ? rule.files : []),
  ];
  return patterns.some((p) => matchesFilePattern(targetFile, p));
}

export interface ResolveFeatureInvariantsInput {
  projectRoot: string;
  skillDir?: string;
  files: readonly string[];
  importGraph?: StaticImportGraph;
  includeImportGraph?: boolean;
  /**
   * When true, silently skip uncontained candidate paths instead of throwing
   * `PathEscapeError` (used during untrusted report ingestion where malformed
   * file paths are reported via `attributionStatus: "malformed"`).
   */
  ignoreInvalidFiles?: boolean;
}

/**
 * Pure, read-only invariant resolver matching a batch of project-relative files
 * (plus optional 1-hop Oxc static import graph referrers) against a validated
 * `feature-map.json` with ZERO Skill `.md` body reads.
 */
export function resolveFeatureInvariants(
  input: ResolveFeatureInvariantsInput
): VerifiableInvariantRef[] {
  const normalizedFiles: string[] = [];
  const seenFiles = new Set<string>();
  for (const rawFile of input.files) {
    if (typeof rawFile !== "string" || rawFile.trim().length === 0) {
      continue;
    }
    try {
      const normalized = normalizeAndContainPath(input.projectRoot, rawFile);
      if (!seenFiles.has(normalized)) {
        seenFiles.add(normalized);
        normalizedFiles.push(normalized);
      }
    } catch (err) {
      if (!input.ignoreInvalidFiles) {
        throw err;
      }
    }
  }

  if (normalizedFiles.length === 0) {
    return [];
  }

  const loaded = loadValidatedFeatureMap(input.projectRoot, input.skillDir);
  if (!loaded) {
    return [];
  }

  const { config } = loaded;
  const invariants = new Map<string, VerifiableInvariantRef>();
  const collectRuleInvariants = (rule: FeatureRouteRule): void => {
    if (!Array.isArray(rule.invariants)) {
      return;
    }
    for (const inv of rule.invariants) {
      if (isValidInvariant(inv) && !invariants.has(inv.id)) {
        invariants.set(inv.id, structuredClone(inv));
      }
    }
  };

  for (const normalizedFile of normalizedFiles) {
    for (const rule of config.rules) {
      if (!rule || typeof rule !== "object") {
        continue;
      }
      if (matchRuleFilePatterns(rule, normalizedFile)) {
        collectRuleInvariants(rule);
      }
    }
  }

  const includeImportGraph = input.includeImportGraph ?? true;
  if (includeImportGraph && input.importGraph) {
    for (const normalizedFile of normalizedFiles) {
      const impact = input.importGraph.getReferrers(normalizedFile);
      for (const referrer of impact.referrers) {
        const normalizedRef = normalizePosix(referrer);
        for (const rule of config.rules) {
          if (!rule || typeof rule !== "object") {
            continue;
          }
          if (matchRuleFilePatterns(rule, normalizedRef)) {
            collectRuleInvariants(rule);
          }
        }
      }
    }
  }

  return Array.from(invariants.values());
}

interface SkillCandidate {
  skillPath: string;
  ruleIds: Set<string>;
  matchedBy: Set<FeatureMatchReason>;
  source: RelationSource;
  directMatch: boolean;
}

function recordRuleMatch(
  rule: FeatureRouteRule,
  reason: FeatureMatchReason,
  source: RelationSource,
  directMatch: boolean,
  projectRoot: string,
  skillDir: string,
  candidates: Map<string, SkillCandidate>,
  invariants: Map<string, VerifiableInvariantRef>
): void {
  if (!Array.isArray(rule.skills)) {
    return;
  }

  if (Array.isArray(rule.invariants)) {
    for (const inv of rule.invariants) {
      if (isValidInvariant(inv) && !invariants.has(inv.id)) {
        invariants.set(inv.id, inv);
      }
    }
  }

  for (const rawSkill of rule.skills) {
    if (typeof rawSkill !== "string" || rawSkill.trim().length === 0) {
      continue;
    }
    const normalizedSkill = normalizeAndContainPath(projectRoot, rawSkill);
    if (
      !normalizedSkill.startsWith(`${skillDir}/`) ||
      !normalizedSkill.endsWith(".md")
    ) {
      throw new PathEscapeError(
        `Skill path "${rawSkill}" must resolve to a .md file strictly inside "${skillDir}/".`
      );
    }

    let entry = candidates.get(normalizedSkill);
    if (!entry) {
      entry = {
        skillPath: normalizedSkill,
        ruleIds: new Set<string>(),
        matchedBy: new Set<FeatureMatchReason>(),
        source,
        directMatch,
      };
      candidates.set(normalizedSkill, entry);
    }
    if (typeof rule.id === "string" && rule.id.length > 0) {
      entry.ruleIds.add(rule.id);
    }
    entry.matchedBy.add(reason);
    if (directMatch) {
      entry.directMatch = true;
      entry.source = source;
    }
  }
}


export interface FeatureSkillMetadata {
  path: string;
  ruleIds: string[];
  matchedBy: FeatureMatchReason[];
  source: RelationSource;
}

export interface ResolveFeatureMetadataInput {
  projectRoot: string;
  skillDir?: string;
  file?: string;
  /** Additional project-relative files for one batch metadata/invariant lookup. */
  files?: readonly string[];
  components?: readonly string[];
  route?: string;
  importGraph?: StaticImportGraph;
  includeImportGraph?: boolean;
  maxSkills?: number;
}

export interface ResolvedFeatureMetadata {
  skillDir: string;
  sourceFile?: string;
  route?: string;
  trustLevel: "repo_advisory";
  truthHierarchyNotice: string;
  skills: FeatureSkillMetadata[];
  invariants: VerifiableInvariantRef[];
  omittedCount: number;
}

interface NormalizedFeatureQuery {
  normalizedFile?: string;
  normalizedFiles: string[];
  normalizedRoute?: string;
  componentSet: Set<string>;
}

function normalizeFeatureMetadataQuery(
  input: ResolveFeatureMetadataInput
): NormalizedFeatureQuery {
  const normalizedFile =
    input.file !== undefined && input.file.trim().length > 0
      ? normalizeAndContainPath(input.projectRoot, input.file)
      : undefined;
  const normalizedFiles: string[] = [];
  const addNormalizedFile = (file: string): void => {
    if (!normalizedFiles.includes(file)) {
      normalizedFiles.push(file);
    }
  };
  if (normalizedFile !== undefined) {
    addNormalizedFile(normalizedFile);
  }
  for (const rawFile of input.files ?? []) {
    if (typeof rawFile !== "string" || rawFile.trim().length === 0) {
      continue;
    }
    addNormalizedFile(normalizeAndContainPath(input.projectRoot, rawFile));
  }
  const normalizedRoute =
    input.route !== undefined
      ? normalizeRoutePathname(input.route) ?? undefined
      : undefined;
  const componentSet = new Set(
    (input.components ?? [])
      .map((component) => component.trim())
      .filter((component) => component.length > 0)
  );
  return {
    ...(normalizedFile !== undefined ? { normalizedFile } : {}),
    normalizedFiles,
    ...(normalizedRoute !== undefined ? { normalizedRoute } : {}),
    componentSet,
  };
}

/**
 * Pure in-memory metadata/invariant matching over an already validated map.
 * Performs ZERO Skill file reads, hash computations, stats, or title parsing.
 */
function matchFeatureMetadataFromLoaded(
  loaded: LoadedFeatureMap | null,
  input: ResolveFeatureMetadataInput,
  query: NormalizedFeatureQuery
): ResolvedFeatureMetadata {
  const fallbackSkillDir = normalizePosix(
    input.skillDir ?? DEFAULT_SKILL_DIR
  ).replace(/\/+$/, "");
  if (!loaded) {
    return {
      skillDir: fallbackSkillDir,
      ...(query.normalizedFile !== undefined
        ? { sourceFile: query.normalizedFile }
        : {}),
      ...(query.normalizedRoute !== undefined
        ? { route: query.normalizedRoute }
        : {}),
      trustLevel: "repo_advisory",
      truthHierarchyNotice: TRUTH_HIERARCHY_NOTICE,
      skills: [],
      invariants: [],
      omittedCount: 0,
    };
  }

  const { config, skillDir } = loaded;
  const candidates = new Map<string, SkillCandidate>();
  const invariants = new Map<string, VerifiableInvariantRef>();
  const matchRuleFiles = (rule: FeatureRouteRule, targetFile: string): boolean => {
    const patterns = [
      ...(Array.isArray(rule.invariantFiles) ? rule.invariantFiles : []),
      ...(Array.isArray(rule.files) ? rule.files : []),
    ];
    return patterns.some((pattern) => matchesFilePattern(targetFile, pattern));
  };

  for (const rule of config.rules) {
    if (!rule || typeof rule !== "object") {
      continue;
    }
    const ruleSource = normalizeSource(rule.source);

    if (query.normalizedFiles.some((file) => matchRuleFiles(rule, file))) {
      recordRuleMatch(
        rule,
        "file",
        ruleSource,
        true,
        input.projectRoot,
        skillDir,
        candidates,
        invariants
      );
    }

    if (
      query.componentSet.size > 0 &&
      Array.isArray(rule.components) &&
      rule.components.some((component) => query.componentSet.has(component.trim()))
    ) {
      recordRuleMatch(
        rule,
        "owner_chain",
        ruleSource,
        true,
        input.projectRoot,
        skillDir,
        candidates,
        invariants
      );
    }

    if (
      query.normalizedRoute &&
      Array.isArray(rule.routes) &&
      rule.routes.some((route) =>
        matchesRoutePattern(query.normalizedRoute!, route)
      )
    ) {
      recordRuleMatch(
        rule,
        "route",
        ruleSource,
        true,
        input.projectRoot,
        skillDir,
        candidates,
        invariants
      );
    }
  }

  const includeImportGraph = input.includeImportGraph ?? true;
  if (includeImportGraph && query.normalizedFiles.length > 0 && input.importGraph) {
    for (const normalizedFile of query.normalizedFiles) {
      const impact = input.importGraph.getReferrers(normalizedFile);
      for (const referrer of impact.referrers) {
        const normalizedRef = normalizePosix(referrer);
        for (const rule of config.rules) {
          if (!rule || typeof rule !== "object") {
            continue;
          }
          if (matchRuleFiles(rule, normalizedRef)) {
            recordRuleMatch(
              rule,
              "import_graph_1hop",
              "static_analysis",
              false,
              input.projectRoot,
              skillDir,
              candidates,
              invariants
            );
          }
        }
      }
    }
  }

  const ordered = Array.from(candidates.values()).sort((a, b) => {
    if (a.directMatch !== b.directMatch) {
      return a.directMatch ? -1 : 1;
    }
    return a.skillPath.localeCompare(b.skillPath);
  });
  const requestedMaxSkills = input.maxSkills ?? DEFAULT_MAX_SKILLS;
  const maxSkills = Math.max(
    1,
    Math.min(Math.floor(requestedMaxSkills), HARD_MAX_SKILLS)
  );
  const selected = ordered.slice(0, maxSkills);
  const omittedCount = Math.max(0, ordered.length - selected.length);
  const skills: FeatureSkillMetadata[] = selected.map((item) => ({
    path: item.skillPath,
    ruleIds: Array.from(item.ruleIds).sort(),
    matchedBy: Array.from(item.matchedBy).sort(),
    source: item.source,
  }));

  return {
    skillDir,
    ...(query.normalizedFile !== undefined
      ? { sourceFile: query.normalizedFile }
      : {}),
    ...(query.normalizedRoute !== undefined
      ? { route: query.normalizedRoute }
      : {}),
    trustLevel: "repo_advisory",
    truthHierarchyNotice: TRUTH_HIERARCHY_NOTICE,
    skills,
    invariants: Array.from(invariants.values()),
    omittedCount,
  };
}

/**
 * Layered matching entry point: validates/caches the feature map once, then
 * matches files/routes/components/import-graph referrers purely in memory.
 * Skill markdown bodies, hashes, titles, and file stats are NOT touched here.
 */
export function resolveFeatureMetadata(
  input: ResolveFeatureMetadataInput
): ResolvedFeatureMetadata {
  const query = normalizeFeatureMetadataQuery(input);
  const loaded = loadValidatedFeatureMap(input.projectRoot, input.skillDir);
  return matchFeatureMetadataFromLoaded(loaded, input, query);
}

/**
 * Pure in-memory variant for callers that already validated/loaded the feature
 * map for this request (e.g. ContextRouter's single-load orchestration).
 */
export function matchFeatureMetadata(
  loaded: LoadedFeatureMap | null,
  input: ResolveFeatureMetadataInput
): ResolvedFeatureMetadata {
  const query = normalizeFeatureMetadataQuery(input);
  return matchFeatureMetadataFromLoaded(loaded, input, query);
}

/** Backwards-compatible synchronous alias delegating to the batch resolver. */
export function resolveFeatureInvariantsForFilesSync(
  input: ResolveFeatureInvariantsInput
): VerifiableInvariantRef[] {
  return resolveFeatureInvariants(input);
}
