import {
  mkdir,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PathEscapeError } from "@pev/core";
import {
  getFeatureSkillContentCacheSize,
  loadValidatedFeatureMap,
  resolveFeatureContext,
  resolveFeatureInvariants,
  resolveFeatureMetadata,
} from "../../src/index.js";
import {
  createContextRouterTestHarness,
} from "../fixtures/context-router-harness.js";

const { makeTempDir, cleanup } = createContextRouterTestHarness();
afterEach(cleanup);

describe("v0.3 M1.2-2 ContextRouter layered interface & secure cache invalidation", () => {
  it("serves metadata/invariants with zero Skill body I/O, then invalidates content and map caches on disk changes", async () => {
    const root = await makeTempDir("pev-ctx-layered-");
    await mkdir(path.join(root, ".agent", "skill"), { recursive: true });
    await mkdir(path.join(root, "src"), { recursive: true });

    const mainSkillPath = path.join(root, ".agent", "skill", "main.md");
    const otherSkillPath = path.join(root, ".agent", "skill", "other.md");
    const mapPath = path.join(root, ".agent", "skill", "feature-map.json");
    await writeFile(mainSkillPath, "# Main Skill\nCACHE_V1\n", "utf8");
    await writeFile(otherSkillPath, "# Other Skill\nOTHER_BODY\n", "utf8");

    const mapV1 = {
      version: 1,
      skillDir: ".agent/skill",
      rules: [
        {
          id: "main-rule",
          files: ["src/main.ts"],
          invariants: [
            {
              id: "inv-main",
              description: "Main invariant",
              severity: "critical",
            },
          ],
          skills: [".agent/skill/main.md"],
        },
        {
          id: "other-rule",
          files: ["src/other.ts"],
          invariants: [
            {
              id: "inv-other",
              description: "Other invariant",
              severity: "warning",
            },
          ],
          skills: [".agent/skill/other.md"],
        },
      ],
    };
    await writeFile(mapPath, JSON.stringify(mapV1, null, 2), "utf8");

    // 1. Metadata and invariants are pure matching layers: zero Skill body reads,
    //    no cached content entries, and no body-derived fields.
    const metadata = resolveFeatureMetadata({
      projectRoot: root,
      file: "src/main.ts",
    });
    expect(metadata.skillDir).toBe(".agent/skill");
    expect(metadata.skills[0]).toMatchObject({
      path: ".agent/skill/main.md",
      ruleIds: ["main-rule"],
      matchedBy: ["file"],
      source: "declared",
    });
    expect(metadata.skills[0]).not.toHaveProperty("content");
    expect(metadata.skills[0]).not.toHaveProperty("fileHash");
    expect(metadata.skills[0]).not.toHaveProperty("title");
    expect(metadata.invariants.map((inv) => inv.id)).toEqual(["inv-main"]);
    expect(getFeatureSkillContentCacheSize()).toBe(0);

    const batchedMetadata = resolveFeatureMetadata({
      projectRoot: root,
      files: ["src/main.ts", "src/other.ts"],
    });
    expect(batchedMetadata.skills.map((skill) => skill.path)).toEqual([
      ".agent/skill/main.md",
      ".agent/skill/other.md",
    ]);

    const batchedInvariants = resolveFeatureInvariants({
      projectRoot: root,
      files: ["src/main.ts", "src/other.ts"],
    });
    expect(batchedInvariants.map((inv) => inv.id)).toEqual([
      "inv-main",
      "inv-other",
    ]);
    expect(getFeatureSkillContentCacheSize()).toBe(0);

    // 2. includeContent:false still revalidates containment but performs no body
    //    reads and no hash/title derivation (cache remains empty).
    const metadataOnly = await resolveFeatureContext({
      projectRoot: root,
      file: "src/main.ts",
      includeContent: false,
    });
    expect(metadataOnly.skills[0]?.content).toBeUndefined();
    expect(metadataOnly.skills[0]?.title).toBeUndefined();
    expect(metadataOnly.skills[0]?.fileHash).toBeUndefined();
    expect(metadataOnly.skills[0]?.byteLength).toBe(
      Buffer.byteLength("# Main Skill\nCACHE_V1\n")
    );
    expect(getFeatureSkillContentCacheSize()).toBe(0);

    // 3. Content path reads/hashes once, then omits them again on metadata-only queries.
    const warmed = await resolveFeatureContext({
      projectRoot: root,
      file: "src/main.ts",
    });
    expect(warmed.skills[0]?.content).toContain("CACHE_V1");
    expect(warmed.skills[0]?.title).toBe("Main Skill");
    expect(warmed.skills[0]?.fileHash).toMatch(/^[a-f0-9]{64}$/);
    expect(getFeatureSkillContentCacheSize()).toBe(1);
    const warmHash = warmed.skills[0]?.fileHash;

    const metadataAfterWarm = await resolveFeatureContext({
      projectRoot: root,
      file: "src/main.ts",
      includeContent: false,
    });
    expect(metadataAfterWarm.skills[0]).not.toHaveProperty("fileHash");
    expect(metadataAfterWarm.skills[0]).not.toHaveProperty("content");
    expect(getFeatureSkillContentCacheSize()).toBe(1);

    // 4. Same-size Skill rewrite with a changed mtime must invalidate the content cache.
    await writeFile(mainSkillPath, "# Main Skill\nCACHE_V2\n", "utf8");
    const touched = new Date(Date.now() + 2_000);
    await utimes(mainSkillPath, touched, touched);
    const afterContentEdit = await resolveFeatureContext({
      projectRoot: root,
      file: "src/main.ts",
    });
    expect(afterContentEdit.skills[0]?.content).toContain("CACHE_V2");
    expect(afterContentEdit.skills[0]?.fileHash).not.toBe(warmHash);
    expect(getFeatureSkillContentCacheSize()).toBe(1);

    // 5. Feature-map mtime/size change must invalidate the validated-map cache too.
    const mapV2 = {
      ...mapV1,
      rules: mapV1.rules.map((rule) =>
        rule.id === "main-rule" ? { ...rule, id: "main-rule-v2" } : rule
      ),
    };
    await writeFile(mapPath, JSON.stringify(mapV2, null, 2), "utf8");
    const touchedMap = new Date(Date.now() + 4_000);
    await utimes(mapPath, touchedMap, touchedMap);
    const metadataAfterMapEdit = resolveFeatureMetadata({
      projectRoot: root,
      file: "src/main.ts",
    });
    expect(metadataAfterMapEdit.skills[0]?.ruleIds).toEqual(["main-rule-v2"]);

    // 6. Defensive cloning: caller mutation cannot poison the cached validated map.
    const loaded = loadValidatedFeatureMap(root)!;
    loaded.config.rules.splice(0, loaded.config.rules.length);
    const freshMetadata = resolveFeatureMetadata({
      projectRoot: root,
      file: "src/main.ts",
    });
    expect(freshMetadata.skills[0]?.ruleIds).toEqual(["main-rule-v2"]);
  });

  it("rechecks realpath after a cached Skill directory is replaced by a junction to outside the worktree", async () => {
    const outsideDir = await makeTempDir("pev-ctx-layered-outside-");
    await writeFile(
      path.join(outsideDir, "guide.md"),
      "# Outside Secret\nTOP_SECRET_AFTER_REPLACEMENT\n",
      "utf8"
    );

    const root = await makeTempDir("pev-ctx-layered-symlink-");
    const linkedDir = path.join(root, ".agent", "skill", "linked");
    await mkdir(linkedDir, { recursive: true });
    await writeFile(
      path.join(linkedDir, "guide.md"),
      "# Guide\nINITIAL_TRUSTED_BODY\n",
      "utf8"
    );
    await writeFile(
      path.join(root, ".agent", "skill", "feature-map.json"),
      JSON.stringify({
        version: 1,
        skillDir: ".agent/skill",
        rules: [
          {
            id: "guide-rule",
            files: ["src/guide.ts"],
            skills: [".agent/skill/linked/guide.md"],
          },
        ],
      }),
      "utf8"
    );

    const before = await resolveFeatureContext({
      projectRoot: root,
      file: "src/guide.ts",
    });
    expect(before.skills[0]?.content).toContain("INITIAL_TRUSTED_BODY");
    expect(getFeatureSkillContentCacheSize()).toBe(1);

    // Replace the previously cached directory with a junction/symlink pointing outside.
    await rm(linkedDir, { recursive: true, force: true });
    await symlink(
      outsideDir,
      linkedDir,
      process.platform === "win32" ? "junction" : "dir"
    );

    await expect(
      resolveFeatureContext({
        projectRoot: root,
        file: "src/guide.ts",
        includeContent: true,
      })
    ).rejects.toThrow(PathEscapeError);
    // The metadata-only fast path performs realpath containment too, never serving stale cache.
    await expect(
      resolveFeatureContext({
        projectRoot: root,
        file: "src/guide.ts",
        includeContent: false,
      })
    ).rejects.toThrow(PathEscapeError);
  });

  it("rejects a cached feature-map directory swapped to a junction pointing outside the worktree", async () => {
    const outsideDir = await makeTempDir("pev-ctx-layer-map-outside-");
    const root = await makeTempDir("pev-ctx-layer-map-symlink-");
    const skillDir = path.join(root, ".agent", "skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      path.join(skillDir, "main.md"),
      "# Trusted Map\nTRUSTED_MAP_BODY\n",
      "utf8"
    );
    const mapJson = JSON.stringify({
      version: 1,
      skillDir: ".agent/skill",
      rules: [
        {
          id: "trusted-rule",
          files: ["src/a.ts"],
          skills: [".agent/skill/main.md"],
        },
      ],
    });
    await writeFile(path.join(skillDir, "feature-map.json"), mapJson, "utf8");

    const before = resolveFeatureMetadata({
      projectRoot: root,
      file: "src/a.ts",
    });
    expect(before.skills[0]?.ruleIds).toEqual(["trusted-rule"]);

    // Swap the entire cached skill directory with a junction to an outside directory.
    await writeFile(path.join(outsideDir, "feature-map.json"), mapJson, "utf8");
    await writeFile(
      path.join(outsideDir, "main.md"),
      "# Outside Map\nOUTSIDE_BODY\n",
      "utf8"
    );
    const backupDir = path.join(root, ".agent", "skill-original");
    await rename(skillDir, backupDir);
    await symlink(
      outsideDir,
      skillDir,
      process.platform === "win32" ? "junction" : "dir"
    );

    expect(() =>
      resolveFeatureMetadata({
        projectRoot: root,
        file: "src/a.ts",
      })
    ).toThrow(PathEscapeError);
    await expect(
      resolveFeatureContext({
        projectRoot: root,
        file: "src/a.ts",
      })
    ).rejects.toThrow(PathEscapeError);
  });

  it("canonicalizes projectRealpath identically to fs.promises.realpath (Windows 8.3 short paths & aliased roots)", async () => {
    const container = await makeTempDir("pev-ctx-native-real-");
    const realRoot = path.join(container, "long-workspace-root-name");
    const aliasRoot = path.join(container, "alias-root");
    await mkdir(path.join(realRoot, ".agent", "skill"), { recursive: true });
    await mkdir(path.join(realRoot, "src"), { recursive: true });
    await writeFile(
      path.join(realRoot, ".agent", "skill", "guide.md"),
      "# Native Realpath Skill\nNATIVE_REALPATH_OK\n",
      "utf8"
    );
    await writeFile(
      path.join(realRoot, ".agent", "skill", "feature-map.json"),
      JSON.stringify({
        version: 1,
        skillDir: ".agent/skill",
        rules: [
          {
            id: "native-real-rule",
            files: ["src/a.ts"],
            skills: [".agent/skill/guide.md"],
          },
        ],
      }),
      "utf8"
    );
    await symlink(
      realRoot,
      aliasRoot,
      process.platform === "win32" ? "junction" : "dir"
    );

    const loaded = loadValidatedFeatureMap(aliasRoot);
    expect(loaded).not.toBeNull();
    expect(loaded!.projectRealpath).toBe(await realpath(aliasRoot));

    const ctx = await resolveFeatureContext({
      projectRoot: aliasRoot,
      file: "src/a.ts",
      includeContent: true,
    });
    expect(ctx.skills).toHaveLength(1);
    expect(ctx.skills[0]?.content).toContain("NATIVE_REALPATH_OK");
  });
});
