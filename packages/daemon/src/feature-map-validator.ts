import {
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { PathEscapeError, normalizeAndContainPath } from "@pev/core";
import type {
  FeatureMapConfig,
  FeatureMapValidationIssue,
  FeatureMapValidationResult,
  RelationSource,
} from "@pev/protocol";

export class FeatureMapValidationError extends Error {
  readonly code = "INVALID_FEATURE_MAP" as const;
  readonly issues: readonly FeatureMapValidationIssue[];

  constructor(issues: readonly FeatureMapValidationIssue[]) {
    super(
      `Invalid .agent/skill/feature-map.json: ${issues
        .filter((i) => i.severity === "error")
        .map((i) => `${i.path}: ${i.message}`)
        .join("; ")}`
    );
    this.name = "FeatureMapValidationError";
    this.issues = issues;
  }
}

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "$schema",
  "version",
  "skillDir",
  "rules",
]);
const ALLOWED_RULE_KEYS = new Set([
  "id",
  "source",
  "description",
  "invariantFiles",
  "files",
  "components",
  "routes",
  "invariants",
  "skills",
]);
const ALLOWED_INVARIANT_KEYS = new Set([
  "id",
  "description",
  "severity",
  "verification",
]);
const ALLOWED_VERIFICATION_KEYS = new Set([
  "type",
  "testId",
  "testFile",
  "command",
  "executableByPev",
]);
const ALLOWED_SOURCES = new Set<RelationSource>([
  "declared",
  "static_analysis",
  "runtime_observed",
  "heuristic",
]);

/**
 * Strictly validates a parsed `feature-map.json` document:
 * catches unknown fields, duplicate rule/invariant IDs, invalid relation sources,
 * path traversal, skills outside `skillDir`, and executable-command misuse.
 */
export function validateFeatureMapConfig(
  parsed: unknown,
  projectRoot: string,
  fallbackSkillDir: string = DEFAULT_SKILL_DIR
): FeatureMapValidationResult {
  const issues: FeatureMapValidationIssue[] = [];

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      valid: false,
      issues: [
        {
          severity: "error",
          path: "$",
          message: "feature-map.json root must be a JSON object.",
        },
      ],
    };
  }

  const rootRec = parsed as Record<string, unknown>;
  for (const key of Object.keys(rootRec)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      issues.push({
        severity: "error",
        path: `$.${key}`,
        message: `Unknown top-level field "${key}".`,
      });
    }
  }

  if (rootRec.version !== 1) {
    issues.push({
      severity: "error",
      path: "$.version",
      message: `Unsupported feature-map version "${String(rootRec.version)}"; expected 1.`,
    });
  }

  let effectiveSkillDir = normalizePosix(fallbackSkillDir).replace(/\/+$/, "");
  if (rootRec.skillDir !== undefined) {
    if (typeof rootRec.skillDir !== "string" || rootRec.skillDir.trim().length === 0) {
      issues.push({
        severity: "error",
        path: "$.skillDir",
        message: "skillDir must be a non-empty relative path string.",
      });
    } else {
      try {
        effectiveSkillDir = normalizeAndContainPath(
          projectRoot,
          normalizePosix(rootRec.skillDir).replace(/\/+$/, "")
        );
      } catch (err) {
        issues.push({
          severity: "error",
          path: "$.skillDir",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (!Array.isArray(rootRec.rules)) {
    issues.push({
      severity: "error",
      path: "$.rules",
      message: "rules must be an array.",
    });
    return { valid: false, issues };
  }

  const seenRuleIds = new Set<string>();
  const seenInvariantIds = new Set<string>();

  rootRec.rules.forEach((rawRule, idx) => {
    const rPath = `$.rules[${idx}]`;
    if (typeof rawRule !== "object" || rawRule === null || Array.isArray(rawRule)) {
      issues.push({
        severity: "error",
        path: rPath,
        message: "Rule entry must be an object.",
      });
      return;
    }

    const rule = rawRule as Record<string, unknown>;
    for (const key of Object.keys(rule)) {
      if (!ALLOWED_RULE_KEYS.has(key)) {
        issues.push({
          severity: "error",
          path: `${rPath}.${key}`,
          message: `Unknown rule field "${key}".`,
        });
      }
    }

    if (typeof rule.id !== "string" || rule.id.trim().length === 0) {
      issues.push({
        severity: "error",
        path: `${rPath}.id`,
        message: "Rule id must be a non-empty string.",
      });
    } else if (seenRuleIds.has(rule.id)) {
      issues.push({
        severity: "error",
        path: `${rPath}.id`,
        message: `Duplicate rule id "${rule.id}".`,
      });
    } else {
      seenRuleIds.add(rule.id);
    }

    if (
      rule.source !== undefined &&
      (typeof rule.source !== "string" ||
        !ALLOWED_SOURCES.has(rule.source as RelationSource))
    ) {
      issues.push({
        severity: "error",
        path: `${rPath}.source`,
        message: `Invalid relation source "${String(rule.source)}".`,
      });
    }

    for (const listField of ["invariantFiles", "files"] as const) {
      const list = rule[listField];
      if (list === undefined) {
        continue;
      }
      if (!Array.isArray(list)) {
        issues.push({
          severity: "error",
          path: `${rPath}.${listField}`,
          message: `${listField} must be an array of project-relative path patterns.`,
        });
        continue;
      }
      list.forEach((pattern, pIdx) => {
        if (typeof pattern !== "string" || pattern.trim().length === 0) {
          issues.push({
            severity: "error",
            path: `${rPath}.${listField}[${pIdx}]`,
            message: "Path pattern must be a non-empty string.",
          });
          return;
        }
        try {
          const clean = normalizePosix(pattern.trim()).replace(/\/+$/, "");
          normalizeAndContainPath(projectRoot, clean);
        } catch (err) {
          issues.push({
            severity: "error",
            path: `${rPath}.${listField}[${pIdx}]`,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }

    if (!Array.isArray(rule.skills) || rule.skills.length === 0) {
      issues.push({
        severity: "error",
        path: `${rPath}.skills`,
        message: "Rule must declare a non-empty 'skills' array.",
      });
    } else {
      rule.skills.forEach((skillPath, sIdx) => {
        if (typeof skillPath !== "string" || skillPath.trim().length === 0) {
          issues.push({
            severity: "error",
            path: `${rPath}.skills[${sIdx}]`,
            message: "Skill path must be a non-empty string.",
          });
          return;
        }
        try {
          const normalized = normalizeAndContainPath(projectRoot, skillPath);
          if (
            !normalized.startsWith(`${effectiveSkillDir}/`) ||
            !normalized.endsWith(".md")
          ) {
            issues.push({
              severity: "error",
              path: `${rPath}.skills[${sIdx}]`,
              message: `Skill "${skillPath}" must be a .md file inside "${effectiveSkillDir}/".`,
            });
          }
        } catch (err) {
          issues.push({
            severity: "error",
            path: `${rPath}.skills[${sIdx}]`,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }

    if (rule.invariants !== undefined) {
      if (!Array.isArray(rule.invariants)) {
        issues.push({
          severity: "error",
          path: `${rPath}.invariants`,
          message: "invariants must be an array.",
        });
      } else {
        rule.invariants.forEach((rawInv, iIdx) => {
          const iPath = `${rPath}.invariants[${iIdx}]`;
          if (
            typeof rawInv !== "object" ||
            rawInv === null ||
            Array.isArray(rawInv)
          ) {
            issues.push({
              severity: "error",
              path: iPath,
              message: "Invariant entry must be an object.",
            });
            return;
          }
          const inv = rawInv as Record<string, unknown>;
          for (const key of Object.keys(inv)) {
            if (!ALLOWED_INVARIANT_KEYS.has(key)) {
              issues.push({
                severity: "error",
                path: `${iPath}.${key}`,
                message: `Unknown invariant field "${key}".`,
              });
            }
          }
          if (typeof inv.id !== "string" || inv.id.trim().length === 0) {
            issues.push({
              severity: "error",
              path: `${iPath}.id`,
              message: "Invariant id must be a non-empty string.",
            });
          } else if (seenInvariantIds.has(inv.id)) {
            issues.push({
              severity: "error",
              path: `${iPath}.id`,
              message: `Duplicate invariant id "${inv.id}".`,
            });
          } else {
            seenInvariantIds.add(inv.id);
          }
          if (
            typeof inv.description !== "string" ||
            inv.description.trim().length === 0
          ) {
            issues.push({
              severity: "error",
              path: `${iPath}.description`,
              message: "Invariant description must be a non-empty string.",
            });
          }
          if (inv.severity !== "warning" && inv.severity !== "critical") {
            issues.push({
              severity: "error",
              path: `${iPath}.severity`,
              message: `Invariant severity must be "warning" or "critical".`,
            });
          }
          if (inv.verification !== undefined) {
            if (
              typeof inv.verification !== "object" ||
              inv.verification === null ||
              Array.isArray(inv.verification)
            ) {
              issues.push({
                severity: "error",
                path: `${iPath}.verification`,
                message: "Invariant verification must be an object.",
              });
            } else {
              const ver = inv.verification as Record<string, unknown>;
              for (const key of Object.keys(ver)) {
                if (!ALLOWED_VERIFICATION_KEYS.has(key)) {
                  issues.push({
                    severity: "error",
                    path: `${iPath}.verification.${key}`,
                    message: `Unknown verification field "${key}".`,
                  });
                }
              }
              if (
                ver.type !== "test_id" &&
                ver.type !== "test_command" &&
                ver.type !== "manual"
              ) {
                issues.push({
                  severity: "error",
                  path: `${iPath}.verification.type`,
                  message: `Invalid verification type "${String(ver.type)}".`,
                });
              }
              if (ver.executableByPev !== undefined && ver.executableByPev !== false) {
                issues.push({
                  severity: "error",
                  path: `${iPath}.verification.executableByPev`,
                  message:
                    "PEV MCP is strictly read-only; executableByPev cannot be true.",
                });
              }
              if (
                typeof ver.testFile === "string" &&
                ver.testFile.trim().length > 0
              ) {
                try {
                  normalizeAndContainPath(projectRoot, ver.testFile);
                } catch (err) {
                  issues.push({
                    severity: "error",
                    path: `${iPath}.verification.testFile`,
                    message: err instanceof Error ? err.message : String(err),
                  });
                }
              }
              if (
                ver.type === "test_command" &&
                !ver.testId &&
                !ver.testFile
              ) {
                issues.push({
                  severity: "warning",
                  path: `${iPath}.verification`,
                  message:
                    "test_command is reference-only and never executed by PEV; add testId or testFile to correlate ingested test reports.",
                });
              }
            }
          }
        });
      }
    }
  });

  return {
    valid: issues.every((i) => i.severity !== "error"),
    issues,
  };
}

export const DEFAULT_SKILL_DIR = ".agent/skill" as const;
export const DEFAULT_FEATURE_MAP_FILENAME = "feature-map.json" as const;
export const DEFAULT_MAX_SKILLS = 5;
export const HARD_MAX_SKILLS = 10;
export const DEFAULT_MAX_BYTES_PER_SKILL = 16 * 1024; // 16 KiB
export const DEFAULT_MAX_TOTAL_BYTES = 48 * 1024; // 48 KiB

export const TRUTH_HIERARCHY_NOTICE =
  "Repository memory is advisory (trustLevel: repo_advisory). Implementation facts follow live source code, tests, and runtime evidence; normative invariants must NOT be silently weakened to accommodate buggy code.";

export function normalizePosix(inputPath: string): string {
  return inputPath.replaceAll("\\", "/").replace(/^\.\//, "");
}

export interface LoadedFeatureMap {
  config: FeatureMapConfig;
  skillDir: string;
  projectRealpath: string;
  skillDirRealpath: string;
}

interface MapFileIdentity {
  realpath: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface FeatureMapCacheEntry {
  loaded: LoadedFeatureMap;
  requestedSkillDir: string;
  mapIdentity: MapFileIdentity;
  skillDirAbsPath: string;
  skillDirRealpath: string;
  projectRealpath: string;
}

const featureMapCache = new Map<string, FeatureMapCacheEntry>();
const MAX_FEATURE_MAP_CACHE_ENTRIES = 32;

/** Clears validated feature-map cache entries (useful for tests and long-lived dev sessions). */
export function clearValidatedFeatureMapCache(): void {
  featureMapCache.clear();
}

function isRelativeOutside(rel: string): boolean {
  return (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    path.isAbsolute(rel)
  );
}

function nativeRealpathSync(targetPath: string): string {
  return typeof realpathSync.native === "function"
    ? realpathSync.native(targetPath)
    : realpathSync(targetPath);
}

/**
 * Checks an already-resolved realpath against a validated containment root.
 * Callers must pass paths returned by realpath(), never untrusted lexical paths.
 */
export function assertResolvedPathContained(
  containerRealpath: string,
  targetRealpath: string,
  label: string
): void {
  const rel = path.relative(containerRealpath, targetRealpath);
  if (isRelativeOutside(rel)) {
    throw new PathEscapeError(
      `${label} "${targetRealpath}" escapes containment root "${containerRealpath}" via symlink ("${targetRealpath}").`
    );
  }
}

function readMapIdentity(absPath: string): MapFileIdentity {
  const targetRealpath = nativeRealpathSync(absPath);
  const stat = statSync(targetRealpath);
  return {
    realpath: targetRealpath,
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

function sameMapIdentity(a: MapFileIdentity, b: MapFileIdentity): boolean {
  return (
    a.realpath === b.realpath &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

function cloneLoadedFeatureMap(loaded: LoadedFeatureMap): LoadedFeatureMap {
  return { ...loaded, config: structuredClone(loaded.config) };
}

function rememberFeatureMap(cacheKey: string, entry: FeatureMapCacheEntry): void {
  featureMapCache.delete(cacheKey);
  featureMapCache.set(cacheKey, entry);
  while (featureMapCache.size > MAX_FEATURE_MAP_CACHE_ENTRIES) {
    const oldest = featureMapCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    featureMapCache.delete(oldest);
  }
}

/**
 * Loads and validates `<skillDir>/feature-map.json` at most once per stable
 * filesystem identity. Every call re-resolves realpaths and re-stats the map,
 * so changes to file contents, replacement symlinks, and deleted/recreated
 * skill directories invalidate the cache. Cache keys include the active
 * project root, keeping main workspaces and Git worktrees strictly isolated.
 *
 * The returned config is a defensive clone; mutating it cannot poison the cache.
 */
export function loadValidatedFeatureMap(
  projectRoot: string,
  customSkillDir?: string
): LoadedFeatureMap | null {
  const resolvedRoot = path.resolve(projectRoot);
  const requestedSkillDir = normalizePosix(
    customSkillDir ?? DEFAULT_SKILL_DIR
  ).replace(/\/+$/, "");
  const containedSkillDir = normalizeAndContainPath(
    resolvedRoot,
    requestedSkillDir
  );
  const mapRelPath = normalizeAndContainPath(
    resolvedRoot,
    `${containedSkillDir}/${DEFAULT_FEATURE_MAP_FILENAME}`
  );
  const mapAbsPath = path.resolve(resolvedRoot, mapRelPath);
  const cacheKey = `${resolvedRoot}\0${requestedSkillDir}`;
  const cached = featureMapCache.get(cacheKey);

  if (!existsSync(mapAbsPath)) {
    featureMapCache.delete(cacheKey);
    return null;
  }

  let projectRealpath: string;
  let mapIdentity: MapFileIdentity;
  try {
    projectRealpath = nativeRealpathSync(resolvedRoot);
    mapIdentity = readMapIdentity(mapAbsPath);
    assertResolvedPathContained(
      projectRealpath,
      mapIdentity.realpath,
      "feature-map"
    );
  } catch (err) {
    featureMapCache.delete(cacheKey);
    throw err;
  }

  if (
    cached &&
    cached.requestedSkillDir === requestedSkillDir &&
    cached.projectRealpath === projectRealpath &&
    sameMapIdentity(cached.mapIdentity, mapIdentity) &&
    existsSync(cached.skillDirAbsPath)
  ) {
    let currentSkillDirRealpath: string | undefined;
    try {
      currentSkillDirRealpath = nativeRealpathSync(cached.skillDirAbsPath);
    } catch {
      currentSkillDirRealpath = undefined;
    }
    if (currentSkillDirRealpath === cached.skillDirRealpath) {
      return cloneLoadedFeatureMap(cached.loaded);
    }
  }

  featureMapCache.delete(cacheKey);

  const raw = readFileSync(mapIdentity.realpath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new FeatureMapValidationError([
      {
        severity: "error",
        path: "$",
        message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      },
    ]);
  }

  const validation = validateFeatureMapConfig(
    parsed,
    resolvedRoot,
    containedSkillDir
  );
  if (!validation.valid) {
    const pathEscapeIssue = validation.issues.find(
      (issue) =>
        issue.severity === "error" &&
        (issue.message.includes("escapes project root") ||
          issue.message.includes("must be a .md file inside"))
    );
    if (pathEscapeIssue) {
      throw new PathEscapeError(pathEscapeIssue.message);
    }
    throw new FeatureMapValidationError(validation.issues);
  }

  const parsedConfig = parsed as FeatureMapConfig;
  const effectiveSkillDirRaw =
    typeof parsedConfig.skillDir === "string" &&
    parsedConfig.skillDir.trim().length > 0
      ? normalizePosix(parsedConfig.skillDir).replace(/\/+$/, "")
      : containedSkillDir;
  const effectiveSkillDir = normalizeAndContainPath(
    resolvedRoot,
    effectiveSkillDirRaw
  );
  const skillDirAbsPath = path.resolve(resolvedRoot, effectiveSkillDir);
  if (!existsSync(skillDirAbsPath)) {
    return null;
  }

  let skillDirRealpath: string;
  try {
    skillDirRealpath = nativeRealpathSync(skillDirAbsPath);
    assertResolvedPathContained(
      projectRealpath,
      skillDirRealpath,
      "skillDir"
    );
  } catch (err) {
    throw err;
  }

  const loaded: LoadedFeatureMap = {
    config: {
      ...parsedConfig,
      skillDir: effectiveSkillDir,
    },
    skillDir: effectiveSkillDir,
    projectRealpath,
    skillDirRealpath,
  };
  rememberFeatureMap(cacheKey, {
    loaded,
    requestedSkillDir,
    mapIdentity,
    skillDirAbsPath,
    skillDirRealpath,
    projectRealpath,
  });
  return cloneLoadedFeatureMap(loaded);
}

/**
 * Backwards-compatible async loader; validation/caching are shared with
 * `loadValidatedFeatureMap` and no Skill body is read.
 */
export async function loadFeatureMap(
  projectRoot: string,
  customSkillDir?: string
): Promise<LoadedFeatureMap | null> {
  return loadValidatedFeatureMap(projectRoot, customSkillDir);
}

/** Backwards-compatible synchronous alias for the validated cached loader. */
export function loadFeatureMapSync(
  projectRoot: string,
  customSkillDir?: string
): LoadedFeatureMap | null {
  return loadValidatedFeatureMap(projectRoot, customSkillDir);
}
