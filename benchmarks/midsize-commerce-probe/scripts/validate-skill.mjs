#!/usr/bin/env node
/**
 * Dependency-free structural validator for `.agent/skill`.
 * Mirrors the rules of the PEV feature-map Schema v1 validator (allowed keys,
 * unique ids, contained paths, read-only verification) and cross-checks that
 * every rule maps to real files, real public tests and the public business
 * rules document. Exits non-zero on any violation.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillDir = ".agent/skill";
const mapPath = path.join(root, skillDir, "feature-map.json");
const errors = [];
const fail = (message) => errors.push(message);

const TOP_KEYS = new Set(["$schema", "version", "skillDir", "rules"]);
const RULE_KEYS = new Set([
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
const INVARIANT_KEYS = new Set(["id", "description", "severity", "verification"]);
const VERIFICATION_KEYS = new Set(["type", "testId", "testFile", "command", "executableByPev"]);
const SOURCES = new Set(["declared", "static_analysis", "runtime_observed", "heuristic"]);
const FORBIDDEN_SKILL_PATTERNS = [
  { pattern: /\bT[1-6]\b/, label: "task identifier (T1-T6)" },
  { pattern: /hidden/i, label: "hidden-test reference" },
  { pattern: /m2-harness/i, label: "harness path" },
  { pattern: /\boracle\b/i, label: "oracle reference" },
  { pattern: /reference[- ]patch/i, label: "reference patch reference" },
];

function isContained(relativePath) {
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
    return false;
  }
  if (path.isAbsolute(relativePath) || relativePath.includes("..") || relativePath.includes("\\")) {
    return false;
  }
  return path.resolve(root, relativePath).startsWith(root + path.sep) || relativePath === ".";
}

function checkExistingFile(relativePath, where) {
  if (!isContained(relativePath)) {
    fail(`${where}: "${relativePath}" must be a project-relative POSIX path inside the project`);
    return false;
  }
  if (!existsSync(path.join(root, relativePath))) {
    fail(`${where}: referenced file "${relativePath}" does not exist`);
    return false;
  }
  return true;
}

let map;
try {
  map = JSON.parse(readFileSync(mapPath, "utf8"));
} catch (error) {
  console.error(`[validate-skill] FAILED: cannot read ${skillDir}/feature-map.json`);
  console.error(`  - ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

for (const key of Object.keys(map)) {
  if (!TOP_KEYS.has(key)) {
    fail(`$.${key}: unknown top-level field`);
  }
}
if (map.version !== 1) {
  fail(`$.version: expected 1, got ${JSON.stringify(map.version)}`);
}
if (map.skillDir !== skillDir) {
  fail(`$.skillDir: expected "${skillDir}", got ${JSON.stringify(map.skillDir)}`);
}
if (!Array.isArray(map.rules) || map.rules.length === 0) {
  fail("$.rules: must be a non-empty array");
}

const ruleIds = new Set();
const invariantIds = new Set();
const referencedSkills = new Set();
const referencedTests = new Set();
let invariantCount = 0;

for (const [index, rule] of (map.rules ?? []).entries()) {
  const where = `$.rules[${index}]`;
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
    fail(`${where}: rule must be an object`);
    continue;
  }
  for (const key of Object.keys(rule)) {
    if (!RULE_KEYS.has(key)) {
      fail(`${where}.${key}: unknown rule field`);
    }
  }
  if (typeof rule.id !== "string" || rule.id.trim().length === 0) {
    fail(`${where}.id: must be a non-empty string`);
  } else if (ruleIds.has(rule.id)) {
    fail(`${where}.id: duplicate rule id "${rule.id}"`);
  } else {
    ruleIds.add(rule.id);
  }
  if (rule.source !== undefined && !SOURCES.has(rule.source)) {
    fail(`${where}.source: invalid relation source "${rule.source}"`);
  }
  if (typeof rule.description !== "string" || rule.description.trim().length === 0) {
    fail(`${where}.description: must be a non-empty string`);
  }
  for (const field of ["invariantFiles", "files"]) {
    const list = rule[field];
    if (list === undefined) {
      continue;
    }
    if (!Array.isArray(list)) {
      fail(`${where}.${field}: must be an array`);
      continue;
    }
    list.forEach((entry, entryIndex) => {
      checkExistingFile(entry, `${where}.${field}[${entryIndex}]`);
    });
  }
  if (rule.components !== undefined && !Array.isArray(rule.components)) {
    fail(`${where}.components: must be an array when present`);
  }
  if (rule.routes !== undefined && !Array.isArray(rule.routes)) {
    fail(`${where}.routes: must be an array when present`);
  }
  if (!Array.isArray(rule.skills) || rule.skills.length === 0) {
    fail(`${where}.skills: must be a non-empty array`);
  } else {
    for (const [skillIndex, skillPath] of rule.skills.entries()) {
      const skillWhere = `${where}.skills[${skillIndex}]`;
      if (
        typeof skillPath !== "string" ||
        !skillPath.startsWith(`${skillDir}/`) ||
        !skillPath.endsWith(".md")
      ) {
        fail(`${skillWhere}: skill "${skillPath}" must be a .md file inside "${skillDir}/"`);
        continue;
      }
      if (checkExistingFile(skillPath, skillWhere)) {
        referencedSkills.add(skillPath);
        if (statSync(path.join(root, skillPath)).size > 16 * 1024) {
          fail(`${skillWhere}: skill file exceeds 16 KiB`);
        }
      }
    }
  }
  if (!Array.isArray(rule.invariants)) {
    fail(`${where}.invariants: must be an array (use [] when a rule has none)`);
    continue;
  }
  for (const [invariantIndex, invariant] of rule.invariants.entries()) {
    const invWhere = `${where}.invariants[${invariantIndex}]`;
    if (!invariant || typeof invariant !== "object" || Array.isArray(invariant)) {
      fail(`${invWhere}: invariant must be an object`);
      continue;
    }
    invariantCount += 1;
    for (const key of Object.keys(invariant)) {
      if (!INVARIANT_KEYS.has(key)) {
        fail(`${invWhere}.${key}: unknown invariant field`);
      }
    }
    if (typeof invariant.id !== "string" || invariant.id.trim().length === 0) {
      fail(`${invWhere}.id: must be a non-empty string`);
    } else if (invariantIds.has(invariant.id)) {
      fail(`${invWhere}.id: duplicate invariant id "${invariant.id}"`);
    } else {
      invariantIds.add(invariant.id);
    }
    if (typeof invariant.description !== "string" || invariant.description.trim().length === 0) {
      fail(`${invWhere}.description: must be a non-empty string`);
    }
    if (invariant.severity !== "warning" && invariant.severity !== "critical") {
      fail(`${invWhere}.severity: must be "warning" or "critical"`);
    }
    const verification = invariant.verification;
    if (!verification || typeof verification !== "object" || Array.isArray(verification)) {
      fail(`${invWhere}.verification: must be an object`);
      continue;
    }
    for (const key of Object.keys(verification)) {
      if (!VERIFICATION_KEYS.has(key)) {
        fail(`${invWhere}.verification.${key}: unknown verification field`);
      }
    }
    if (!["test_id", "test_command", "manual"].includes(verification.type)) {
      fail(`${invWhere}.verification.type: invalid type "${verification.type}"`);
    }
    if (verification.executableByPev !== undefined && verification.executableByPev !== false) {
      fail(`${invWhere}.verification.executableByPev: PEV MCP is read-only; must be false when present`);
    }
    if (typeof verification.testId !== "string" || verification.testId.trim().length === 0) {
      fail(`${invWhere}.verification.testId: must be a non-empty string`);
    }
    if (typeof verification.testFile !== "string" || verification.testFile.trim().length === 0) {
      fail(`${invWhere}.verification.testFile: must be a non-empty string`);
    } else if (checkExistingFile(verification.testFile, `${invWhere}.verification.testFile`)) {
      referencedTests.add(verification.testFile);
      const testSource = readFileSync(path.join(root, verification.testFile), "utf8");
      if (
        typeof verification.testId === "string" &&
        !testSource.includes(verification.testId)
      ) {
        fail(
          `${invWhere}.verification: testFile "${verification.testFile}" does not mention testId "${verification.testId}"`
        );
      }
    }
    if (typeof verification.command !== "string" || verification.command.trim().length === 0) {
      fail(`${invWhere}.verification.command: must be a non-empty string`);
    }
  }
}

if (ruleIds.size !== 5) {
  fail(`$.rules: expected 5 domain rules, found ${ruleIds.size}`);
}

// Every skill markdown file must be referenced by a rule, be non-empty and must
// not carry task-specific answers or hidden-test references.
const actualSkillFiles = readdirSync(path.join(root, skillDir))
  .filter((name) => name.endsWith(".md"))
  .map((name) => `${skillDir}/${name}`)
  .sort();
if (actualSkillFiles.length !== 5) {
  fail(`${skillDir}: expected exactly 5 skill markdown files, found ${actualSkillFiles.length}`);
}
let totalSkillBytes = 0;
for (const skillPath of actualSkillFiles) {
  if (!referencedSkills.has(skillPath)) {
    fail(`${skillPath}: exists but is not referenced by any rule`);
  }
  const text = readFileSync(path.join(root, skillPath), "utf8");
  totalSkillBytes += Buffer.byteLength(text, "utf8");
  if (text.trim().length < 80) {
    fail(`${skillPath}: skill body is too short to be useful`);
  }
  for (const { pattern, label } of FORBIDDEN_SKILL_PATTERNS) {
    if (pattern.test(text)) {
      fail(`${skillPath}: contains forbidden ${label}`);
    }
  }
}
if (totalSkillBytes > 48 * 1024) {
  fail(`${skillDir}: total skill bytes ${totalSkillBytes} exceed 48 KiB`);
}

// The business rules document is the public source of truth backing the skills.
const rulesDocPath = "docs/business-rules.md";
if (!existsSync(path.join(root, rulesDocPath))) {
  fail(`${rulesDocPath}: missing public business rules document`);
} else {
  const doc = readFileSync(path.join(root, rulesDocPath), "utf8");
  const sections = doc.split(/^## BR-(\d+)/m);
  const seen = new Set();
  const docTestPaths = new Set();
  for (let index = 1; index < sections.length; index += 2) {
    const number = sections[index];
    const body = sections[index + 1] ?? "";
    seen.add(Number(number));
    const paths = [...body.matchAll(/`(test\/[A-Za-z0-9_./-]+\.test\.tsx?)`/g)].map((match) => match[1]);
    if (paths.length === 0) {
      fail(`${rulesDocPath}: BR-${number} must reference at least one public test file in backticks`);
    }
    for (const testPath of paths) {
      docTestPaths.add(testPath);
      checkExistingFile(testPath, `${rulesDocPath} BR-${number}`);
    }
  }
  for (let number = 1; number <= 8; number += 1) {
    if (!seen.has(number)) {
      fail(`${rulesDocPath}: missing rule section "## BR-${number}"`);
    }
  }
  if (docTestPaths.size < 12) {
    fail(`${rulesDocPath}: expected public rules to reference at least 12 distinct test files, found ${docTestPaths.size}`);
  }
}

if (errors.length > 0) {
  console.error(`[validate-skill] FAILED (${errors.length} issue(s))`);
  for (const message of errors) {
    console.error(`  - ${message}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `[validate-skill] OK: ${ruleIds.size} rules, ${invariantCount} invariants, ${actualSkillFiles.length} skills, 8 business rules`
  );
}
