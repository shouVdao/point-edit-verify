#!/usr/bin/env node
/**
 * Deterministic Feature Skill validator, resolver, and tiered advisory Memory-Sync gate.
 *
 * Modes:
 *   node scripts/check-memory-sync.mjs --validate
 *   node scripts/check-memory-sync.mjs --resolve <path1> [path2 ...]
 *   node scripts/check-memory-sync.mjs --check [--base <gitRef>] [--strict] [--strict-all]
 *
 * Design invariants:
 * - Resolves everything strictly relative to the active repo / git worktree root.
 * - Enforces lexical containment AND realpath containment (blocks symlink escape).
 * - Uses execFileSync("git", ..., { shell: false }) with zero shell interpolation.
 * - Tiered de-noising: separates high-signal `invariantFiles` (contracts, security,
 *   state machines, package boundaries) from low-noise `files` (UI/local helpers/tests)
 *   so style tweaks or test-only additions do not trigger noisy formalism.
 * - Surfaces linked verifiable `invariants` and test commands alongside matched Skills.
 * - Advisory by default (exit 0 unless --strict hits unsynced invariant tier, or
 *   --strict-all hits any unsynced tier); structural/security validation errors always exit 1.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

const DEFAULT_SKILL_DIR = ".agent/skill";
const DEFAULT_MAP_FILE = `${DEFAULT_SKILL_DIR}/feature-map.json`;
const ALLOWED_SOURCES = new Set([
  "declared",
  "static_analysis",
  "runtime_observed",
  "heuristic",
]);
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
const ALLOWED_VERIFICATION_TYPES = new Set([
  "test_id",
  "test_command",
  "manual",
]);
const ALLOWED_SEVERITIES = new Set(["warning", "critical"]);
const LOW_NOISE_FILE_PATTERN =
  /(?:\.(?:css|scss|less|svg|png|jpg|jpeg|webp|md)$|\.(?:test|spec)\.[^/]+$)/i;

function normalizePosix(inputPath) {
  return inputPath.replaceAll("\\", "/").replace(/^\.\//, "");
}

function assertContainedPath(rootDir, targetPath, label) {
  if (
    typeof targetPath !== "string" ||
    targetPath.trim().length === 0 ||
    targetPath.includes("\0")
  ) {
    throw new Error(
      `Invalid ${label}: path must be a non-empty string without null bytes.`
    );
  }
  const normalizedInput = normalizePosix(targetPath.trim());
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, normalizedInput);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  const posixRel = rel.split(path.sep).join("/");

  if (
    rel === "" ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    posixRel === ".." ||
    posixRel.startsWith("../") ||
    posixRel.startsWith("/") ||
    path.isAbsolute(rel)
  ) {
    throw new Error(
      `Security violation: ${label} "${targetPath}" escapes root "${resolvedRoot}".`
    );
  }

  return {
    posixRel,
    resolvedTarget,
  };
}

function nativeRealpathSync(targetPath) {
  return typeof realpathSync.native === "function"
    ? realpathSync.native(targetPath)
    : realpathSync(targetPath);
}

function assertRealpathContained(rootRealpath, targetPath, label) {
  const targetRealpath = nativeRealpathSync(targetPath);
  const rel = path.relative(rootRealpath, targetRealpath);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `Security violation: ${label} "${targetPath}" resolves outside "${rootRealpath}" via symlink ("${targetRealpath}").`
    );
  }
  return targetRealpath;
}

function loadFeatureMap(repoRoot) {
  const mapLocation = assertContainedPath(repoRoot, DEFAULT_MAP_FILE, "feature-map");
  if (!existsSync(mapLocation.resolvedTarget)) {
    throw new Error(`Missing feature map at "${DEFAULT_MAP_FILE}".`);
  }
  const repoRealpath = nativeRealpathSync(repoRoot);
  assertRealpathContained(repoRealpath, mapLocation.resolvedTarget, "feature-map");

  const raw = readFileSync(mapLocation.resolvedTarget, "utf8");
  const parsed = JSON.parse(raw);

  if (parsed?.version !== 1 || !Array.isArray(parsed?.rules)) {
    throw new Error(
      `Invalid "${DEFAULT_MAP_FILE}": expected { version: 1, rules: [...] }.`
    );
  }

  const skillDir =
    typeof parsed.skillDir === "string"
      ? normalizePosix(parsed.skillDir).replace(/\/+$/, "")
      : DEFAULT_SKILL_DIR;
  const skillDirLoc = assertContainedPath(repoRoot, skillDir, "skillDir");
  if (!existsSync(skillDirLoc.resolvedTarget)) {
    throw new Error(`Configured skillDir "${skillDir}" does not exist.`);
  }
  const skillDirRealpath = assertRealpathContained(
    repoRealpath,
    skillDirLoc.resolvedTarget,
    "skillDir"
  );

  return {
    repoRealpath,
    skillDir: skillDirLoc.posixRel,
    skillDirRealpath,
    rawConfig: parsed,
    rules: parsed.rules,
  };
}

function validateFeatureMap(repoRoot) {
  const { skillDir, skillDirRealpath, rawConfig, rules } = loadFeatureMap(repoRoot);
  const errors = [];
  const referencedSkills = new Set();
  const seenRuleIds = new Set();
  const seenInvariantIds = new Set();
  let invariantCount = 0;

  for (const key of Object.keys(rawConfig)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      errors.push(`Unknown top-level field "${key}" in "${DEFAULT_MAP_FILE}".`);
    }
  }

  for (const rule of rules) {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
      errors.push("Rule entry must be a JSON object.");
      continue;
    }
    for (const key of Object.keys(rule)) {
      if (!ALLOWED_RULE_KEYS.has(key)) {
        errors.push(`Rule "${String(rule.id ?? "?")}" contains unknown field "${key}".`);
      }
    }
    if (typeof rule.id !== "string" || rule.id.trim().length === 0) {
      errors.push("Rule is missing a non-empty string 'id'.");
      continue;
    }
    if (seenRuleIds.has(rule.id)) {
      errors.push(`Duplicate rule id: "${rule.id}".`);
    }
    seenRuleIds.add(rule.id);

    if (rule.source !== undefined && !ALLOWED_SOURCES.has(rule.source)) {
      errors.push(
        `Rule "${rule.id}" has invalid source "${String(rule.source)}"; expected one of ${Array.from(ALLOWED_SOURCES).join(", ")}.`
      );
    }

    const invariantFiles = Array.isArray(rule.invariantFiles)
      ? rule.invariantFiles
      : [];
    const advisoryFiles = Array.isArray(rule.files) ? rule.files : [];

    if (invariantFiles.length === 0 && advisoryFiles.length === 0) {
      errors.push(
        `Rule "${rule.id}" must declare at least one entry in 'invariantFiles' or 'files'.`
      );
    }

    for (const [label, list] of [
      ["invariantFiles", invariantFiles],
      ["files", advisoryFiles],
    ]) {
      for (const pattern of list) {
        try {
          const clean = normalizePosix(String(pattern)).replace(/\/+$/, "");
          assertContainedPath(repoRoot, clean, `rule "${rule.id}" ${label}`);
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
    }

    if (rule.invariants !== undefined) {
      if (!Array.isArray(rule.invariants)) {
        errors.push(`Rule "${rule.id}" 'invariants' must be an array.`);
      } else {
        for (const inv of rule.invariants) {
          if (!inv || typeof inv !== "object" || Array.isArray(inv)) {
            errors.push(`Rule "${rule.id}" contains a non-object invariant entry.`);
            continue;
          }
          for (const key of Object.keys(inv)) {
            if (!ALLOWED_INVARIANT_KEYS.has(key)) {
              errors.push(
                `Invariant "${String(inv.id ?? "?")}" in rule "${rule.id}" contains unknown field "${key}".`
              );
            }
          }
          if (typeof inv.id !== "string" || inv.id.trim().length === 0) {
            errors.push(`Rule "${rule.id}" contains an invariant missing 'id'.`);
            continue;
          }
          if (seenInvariantIds.has(inv.id)) {
            errors.push(`Duplicate invariant id: "${inv.id}".`);
          }
          seenInvariantIds.add(inv.id);
          if (
            typeof inv.description !== "string" ||
            inv.description.trim().length === 0
          ) {
            errors.push(
              `Invariant "${inv.id}" in rule "${rule.id}" is missing 'description'.`
            );
          }
          if (inv.severity !== undefined && !ALLOWED_SEVERITIES.has(inv.severity)) {
            errors.push(
              `Invariant "${inv.id}" in rule "${rule.id}" has invalid severity "${String(inv.severity)}".`
            );
          }
          if (inv.verification !== undefined) {
            const ver = inv.verification;
            if (!ver || typeof ver !== "object" || Array.isArray(ver)) {
              errors.push(
                `Invariant "${inv.id}" in rule "${rule.id}" has non-object 'verification'.`
              );
            } else {
              for (const vKey of Object.keys(ver)) {
                if (!ALLOWED_VERIFICATION_KEYS.has(vKey)) {
                  errors.push(
                    `Invariant "${inv.id}" verification contains unknown field "${vKey}".`
                  );
                }
              }
              if (!ALLOWED_VERIFICATION_TYPES.has(ver.type)) {
                errors.push(
                  `Invariant "${inv.id}" verification has invalid type "${String(ver.type)}".`
                );
              }
              if (ver.executableByPev === true) {
                errors.push(
                  `Invariant "${inv.id}" verification.executableByPev cannot be true; PEV MCP is strictly read-only and never executes commands.`
                );
              }
            }
          }
          invariantCount += 1;
        }
      }
    }

    if (!Array.isArray(rule.skills) || rule.skills.length === 0) {
      errors.push(`Rule "${rule.id}" must declare at least one entry in 'skills'.`);
      continue;
    }

    for (const skillPath of rule.skills) {
      try {
        const loc = assertContainedPath(
          repoRoot,
          skillPath,
          `rule "${rule.id}" skill`
        );
        if (
          !loc.posixRel.startsWith(`${skillDir}/`) ||
          !loc.posixRel.endsWith(".md")
        ) {
          errors.push(
            `Skill "${skillPath}" in rule "${rule.id}" must be a .md file inside "${skillDir}/".`
          );
          continue;
        }
        if (!existsSync(loc.resolvedTarget)) {
          errors.push(
            `Skill file "${loc.posixRel}" referenced by rule "${rule.id}" does not exist.`
          );
          continue;
        }
        assertRealpathContained(
          skillDirRealpath,
          loc.resolvedTarget,
          `rule "${rule.id}" skill`
        );
        referencedSkills.add(loc.posixRel);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }

  const diskMarkdownSkills = readdirSync(skillDirRealpath, {
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => `${skillDir}/${entry.name}`)
    .sort();

  const orphanSkills = diskMarkdownSkills.filter(
    (skill) => !referencedSkills.has(skill)
  );

  return {
    ok: errors.length === 0 && orphanSkills.length === 0,
    skillDir,
    ruleCount: rules.length,
    invariantCount,
    referencedSkills: Array.from(referencedSkills).sort(),
    orphanSkills,
    errors,
  };
}

function matchesPattern(filePath, rawPattern) {
  const normalizedFile = normalizePosix(filePath);
  const normalizedPattern = normalizePosix(rawPattern);
  if (normalizedPattern.endsWith("/")) {
    return normalizedFile.startsWith(normalizedPattern);
  }
  return (
    normalizedFile === normalizedPattern ||
    normalizedFile.startsWith(`${normalizedPattern}/`)
  );
}

function resolveSkillsForFiles(repoRoot, inputFiles) {
  const { rules } = loadFeatureMap(repoRoot);
  const skillMatches = new Map();

  for (const rawFile of inputFiles) {
    const cleanFile = normalizePosix(rawFile).trim();
    if (!cleanFile) {
      continue;
    }
    const isLowNoiseFile = LOW_NOISE_FILE_PATTERN.test(cleanFile);

    for (const rule of rules) {
      const invariantFiles = Array.isArray(rule.invariantFiles)
        ? rule.invariantFiles
        : [];
      const advisoryFiles = Array.isArray(rule.files) ? rule.files : [];
      if (!Array.isArray(rule.skills)) {
        continue;
      }

      const hitInvariant =
        !isLowNoiseFile &&
        invariantFiles.some((pattern) => matchesPattern(cleanFile, pattern));
      const hitAdvisory =
        advisoryFiles.some((pattern) => matchesPattern(cleanFile, pattern)) ||
        (isLowNoiseFile &&
          invariantFiles.some((pattern) => matchesPattern(cleanFile, pattern)));

      if (!hitInvariant && !hitAdvisory) {
        continue;
      }

      const tier = hitInvariant ? "invariant" : "advisory";
      const ruleInvariants = Array.isArray(rule.invariants)
        ? rule.invariants
        : [];

      for (const skill of rule.skills) {
        const normalizedSkill = normalizePosix(skill);
        if (!skillMatches.has(normalizedSkill)) {
          skillMatches.set(normalizedSkill, {
            skill: normalizedSkill,
            tier: "advisory",
            rules: new Set(),
            invariantFiles: new Set(),
            advisoryFiles: new Set(),
            invariants: new Map(),
          });
        }
        const entry = skillMatches.get(normalizedSkill);
        entry.rules.add(rule.id);
        if (tier === "invariant") {
          entry.tier = "invariant";
          entry.invariantFiles.add(cleanFile);
        } else {
          entry.advisoryFiles.add(cleanFile);
        }
        for (const inv of ruleInvariants) {
          if (inv && typeof inv.id === "string") {
            entry.invariants.set(inv.id, inv);
          }
        }
      }
    }
  }

  return Array.from(skillMatches.values())
    .map((entry) => ({
      skill: entry.skill,
      tier: entry.tier,
      rules: Array.from(entry.rules).sort(),
      invariantFiles: Array.from(entry.invariantFiles).sort(),
      advisoryFiles: Array.from(entry.advisoryFiles).sort(),
      files: Array.from(
        new Set([...entry.invariantFiles, ...entry.advisoryFiles])
      ).sort(),
      invariants: Array.from(entry.invariants.values()),
    }))
    .sort((a, b) => a.skill.localeCompare(b.skill));
}

function collectGitChangedFiles(repoRoot, baseRef) {
  const changed = new Set();
  const runGit = (args) => {
    const output = execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const line of output.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        changed.add(normalizePosix(trimmed));
      }
    }
  };

  if (baseRef) {
    runGit(["diff", "--name-only", `${baseRef}...HEAD`]);
  }
  runGit(["diff", "--name-only"]);
  runGit(["diff", "--cached", "--name-only"]);
  runGit(["ls-files", "--others", "--exclude-standard"]);

  return Array.from(changed).sort();
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let mode = "check";
  let strict = false;
  let strictAll = false;
  let baseRef;
  let rootDir;
  const files = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--validate") {
      mode = "validate";
    } else if (arg === "--check") {
      mode = "check";
    } else if (arg === "--resolve") {
      mode = "resolve";
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--strict-all") {
      strict = true;
      strictAll = true;
    } else if (arg === "--base") {
      baseRef = args[i + 1];
      i += 1;
    } else if (arg === "--root") {
      rootDir = args[i + 1];
      i += 1;
    } else if (arg === "--") {
      continue;
    } else {
      files.push(arg);
    }
  }

  return { mode, strict, strictAll, baseRef, rootDir, files };
}

function main() {
  const { mode, strict, strictAll, baseRef, rootDir, files } = parseArgs(process.argv);
  const repoRoot = rootDir ? path.resolve(process.cwd(), rootDir) : process.cwd();

  const validation = validateFeatureMap(repoRoot);
  if (!validation.ok) {
    console.error("[memory-sync] Feature map validation failed:");
    for (const err of validation.errors) {
      console.error(`  - ERROR: ${err}`);
    }
    for (const orphan of validation.orphanSkills) {
      console.error(
        `  - ORPHAN SKILL (not mapped in ${DEFAULT_MAP_FILE}): ${orphan}`
      );
    }
    process.exit(1);
  }

  if (mode === "validate") {
    console.log(
      `[memory-sync] OK: validated ${validation.ruleCount} rules, ${validation.invariantCount} verifiable invariants, and ${validation.referencedSkills.length} skills in "${validation.skillDir}/".`
    );
    return;
  }

  if (mode === "resolve") {
    if (files.length === 0) {
      console.error(
        "Usage: node scripts/check-memory-sync.mjs --resolve <file1> [file2 ...]"
      );
      process.exit(1);
    }
    const matched = resolveSkillsForFiles(repoRoot, files);
    if (matched.length === 0) {
      console.log(
        "[memory-sync] No specific Feature Skill matched; start with AGENTS.md (L1 index)."
      );
      return;
    }
    console.log("[memory-sync] Matched Feature Skills:");
    for (const item of matched) {
      console.log(
        `  - [${item.tier.toUpperCase()}] ${item.skill} (rules: ${item.rules.join(", ")}; files: ${item.files.join(", ")})`
      );
      for (const inv of item.invariants) {
        const cmd = inv.verification?.command
          ? ` -> verify: ${inv.verification.command}`
          : "";
        console.log(`      invariant[${inv.id}]: ${inv.description}${cmd}`);
      }
    }
    return;
  }

  // mode === "check"
  const changedFiles =
    files.length > 0
      ? files.map(normalizePosix)
      : collectGitChangedFiles(repoRoot, baseRef);
  const changedSet = new Set(changedFiles);
  const codeFiles = changedFiles.filter(
    (file) => !file.startsWith(`${validation.skillDir}/`)
  );
  const matched = resolveSkillsForFiles(repoRoot, codeFiles);

  if (matched.length === 0) {
    console.log("[memory-sync] No mapped Feature Skill affected by current diff.");
    return;
  }

  const pendingInvariantSync = [];
  const pendingAdvisorySync = [];

  console.log(`[memory-sync] Affected Feature Skills (${matched.length}):`);
  for (const item of matched) {
    const synced = changedSet.has(item.skill);
    if (synced) {
      console.log(
        `  - [UPDATED] ${item.skill} (tier=${item.tier}) <- ${item.files.join(", ")}`
      );
    } else if (item.tier === "invariant") {
      pendingInvariantSync.push(item);
      console.log(
        `  - [INVARIANT_SYNC_CHECK] ${item.skill} <- ${item.invariantFiles.join(", ")}`
      );
      for (const inv of item.invariants) {
        if (inv.verification?.command) {
          console.log(
            `      verify invariant[${inv.id}]: ${inv.verification.command}`
          );
        }
      }
    } else {
      pendingAdvisorySync.push(item);
      console.log(
        `  - [LOW_NOISE_HINT] ${item.skill} <- ${item.advisoryFiles.join(", ")}`
      );
    }
  }

  if (pendingInvariantSync.length > 0) {
    console.log(
      "\n[memory-sync] Advisory (write_audit): High-signal invariant/contract files changed. Verify the linked invariants above and check whether their Feature Skill needs updating. Remember: never weaken normative invariants to accommodate buggy code."
    );
    if (strict) {
      process.exit(1);
    }
  } else if (pendingAdvisorySync.length > 0) {
    console.log(
      "\n[memory-sync] Low-noise hint: Only test/UI/helper files changed under mapped rules; Skill sync is optional unless behavior or gotchas changed."
    );
    if (strictAll) {
      process.exit(1);
    }
  } else {
    console.log("\n[memory-sync] All affected Feature Skills were updated in this diff.");
  }
}

try {
  main();
} catch (error) {
  console.error(
    `[memory-sync] Fatal error: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exit(1);
}
