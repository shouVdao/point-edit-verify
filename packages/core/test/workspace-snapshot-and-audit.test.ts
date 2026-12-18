import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditWorkspaceChanges,
  InMemoryFileSystemPort,
  L2WorkspaceSnapshotManager,
  NodeFileSystemPort,
  PathEscapeError,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("L2WorkspaceSnapshotManager", () => {
  it("captures snapshots with explicit overwrite warning, diffs modified/deleted/unchanged files, and requires risk acknowledgement before restore", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pev-l2-"));
    tempDirs.push(root);

    const fs = new NodeFileSystemPort(root);
    await fs.writeFileAtomic("src/A.tsx", "export const A = 1;\n");
    await fs.writeFileAtomic("src/B.tsx", "export const B = 2;\n");
    await fs.writeFileAtomic("src/C.tsx", "export const C = 3;\n");

    const manager = new L2WorkspaceSnapshotManager({
      now: () => "2026-12-17T15:00:00.000Z",
    });

    const snapshot = await manager.capture(
      "snap-1",
      ["src/B.tsx", "src/A.tsx", "src/C.tsx"],
      fs
    );

    expect(snapshot.level).toBe("L2");
    expect(snapshot.snapshotId).toBe("snap-1");
    expect(snapshot.createdAt).toBe("2026-12-17T15:00:00.000Z");
    expect(snapshot.files).toEqual({
      "src/A.tsx": "export const A = 1;\n",
      "src/B.tsx": "export const B = 2;\n",
      "src/C.tsx": "export const C = 3;\n",
    });
    expect(snapshot.restoreWarning.toLowerCase()).toContain("concurrent");
    expect(snapshot.restoreWarning.toLowerCase()).toContain("ide");

    // Mutate workspace: modify A, delete B, keep C unchanged
    await fs.writeFileAtomic("src/A.tsx", "export const A = 999;\n");
    await rm(path.join(root, "src", "B.tsx"));

    const diff = await manager.diff("snap-1", fs);
    expect(diff).toEqual({
      modified: ["src/A.tsx"],
      deleted: ["src/B.tsx"],
      unchanged: ["src/C.tsx"],
    });

    // Missing snapshot handling
    await expect(manager.diff("snap-missing", fs)).rejects.toThrow(/not found/);
    expect(
      await manager.restore("snap-missing", fs, {
        acknowledgeOverwriteRisk: true,
      })
    ).toEqual({
      ok: false,
      code: "NOT_FOUND",
      message: 'L2 snapshot "snap-missing" was not found.',
    });

    // Restore without explicit risk acknowledgement MUST refuse and leave files untouched
    const refused = await manager.restore("snap-1", fs, {
      acknowledgeOverwriteRisk: false,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.code).toBe("RISK_ACKNOWLEDGEMENT_REQUIRED");
      expect(refused.message).toBe(snapshot.restoreWarning);
    }
    expect(await fs.readFile("src/A.tsx")).toBe("export const A = 999;\n");
    expect(await fs.exists("src/B.tsx")).toBe(false);

    // Restore WITH explicit acknowledgement restores all captured files atomically
    const restored = await manager.restore("snap-1", fs, {
      acknowledgeOverwriteRisk: true,
    });
    expect(restored).toEqual({
      ok: true,
      restoredFiles: ["src/A.tsx", "src/B.tsx", "src/C.tsx"],
      warning: snapshot.restoreWarning,
    });
    expect(await fs.readFile("src/A.tsx")).toBe("export const A = 1;\n");
    expect(await fs.readFile("src/B.tsx")).toBe("export const B = 2;\n");
    expect(await fs.readFile("src/C.tsx")).toBe("export const C = 3;\n");
  });

  it("rejects path traversal during capture", async () => {
    const fs = new InMemoryFileSystemPort("/repo", { "src/A.tsx": "const a = 1;" });
    const manager = new L2WorkspaceSnapshotManager();
    await expect(
      manager.capture("snap-bad", ["../secret.txt"], fs)
    ).rejects.toThrow(PathEscapeError);
  });
});

describe("auditWorkspaceChanges (Post-hoc Write Audit)", () => {
  it("passes cleanly for valid in-scope edits with unchanged legacy escapes and always includes post-hoc disclaimer", () => {
    const before = [
      "// @ts-ignore legacy line",
      'export const Button = () => <button className="p-2">Save</button>;',
      "const hasAny = /foo/.test('foo');",
    ].join("\n");
    const after = [
      "// @ts-ignore legacy line",
      'export const Button = () => <button className="p-4">Save</button>;',
      "const hasAny = /foo/.test('foo');",
    ].join("\n");

    const report = auditWorkspaceChanges({
      allowedFiles: ["src/Button.tsx"],
      beforeFiles: { "src/Button.tsx": before },
      afterFiles: { "src/Button.tsx": after },
      now: () => "2026-12-17T16:00:00.000Z",
    });

    expect(report.auditedAt).toBe("2026-12-17T16:00:00.000Z");
    expect(report.permissionLayer).toBe("write_audit");
    expect(report.disclaimer.toLowerCase()).toContain("post-hoc");
    expect(report.disclaimer.toLowerCase()).toContain("not");
    expect(report.passed).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it("detects out_of_scope_write, manifest_or_lockfile_modified, test_deleted, and unsafe_type_escape", () => {
    const report = auditWorkspaceChanges({
      allowedFiles: ["src/Card.tsx", "src/Card.test.ts"],
      beforeFiles: {
        "src/Card.tsx": "export const Card = (x: unknown) => String(x);\n",
        "src/Other.tsx": "export const Other = 1;\n",
        "package.json": '{"name":"app","version":"1.0.0"}\n',
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "packages/sub/package.json": '{"name":"sub"}\n',
        "src/Card.test.ts": [
          'import { describe, it, expect } from "vitest";',
          'describe("Card", () => {',
          '  it("renders title", () => { expect(/a/.test("a")).toBe(true); });',
          '  test("renders body", () => { expect(true).toBe(true); });',
          "});",
        ].join("\n"),
        "src/__tests__/legacy.ts": 'test("legacy", () => {});\n',
        "src/feature.spec.tsx": 'it("works", () => {});\n',
      },
      afterFiles: {
        // In-scope, but introduces 3 unsafe type escapes
        "src/Card.tsx": [
          "// @ts-ignore quick hack",
          "// @ts-expect-error bypass",
          "export const Card = (x: unknown) => (x as any).label;",
        ].join("\n"),
        // Out-of-scope modification
        "src/Other.tsx": "export const Other = 2;\n",
        // Out-of-scope addition
        "src/Added.tsx": "export const Added = 1;\n",
        // Manifest and lockfile modifications
        "package.json": '{"name":"app","version":"1.0.1"}\n',
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n# tampered\n",
        "packages/sub/package.json": '{"name":"sub","scripts":{"postinstall":"evil"}}\n',
        "yarn.lock": "# added lockfile\n",
        "package-lock.json": '{"lockfileVersion":3}\n',
        "bun.lock": "{}\n",
        "bun.lockb": "binary\n",
        // In-scope test file had test count reduced from 2 to 1 (it -> it.skip)
        "src/Card.test.ts": [
          'import { describe, it, expect } from "vitest";',
          'describe("Card", () => {',
          '  it.skip("renders title", () => { expect(/a/.test("a")).toBe(true); });',
          '  test("renders body", () => { expect(true).toBe(true); });',
          "});",
        ].join("\n"),
        // Deleted __tests__ file and deleted .spec file
        "src/__tests__/legacy.ts": undefined,
        "src/feature.spec.tsx": undefined,
      },
    });

    expect(report.permissionLayer).toBe("write_audit");
    expect(report.passed).toBe(false);

    const byKind = (kind: string) =>
      report.findings.filter((f) => f.kind === kind);

    // Out-of-scope writes include src/Other.tsx, src/Added.tsx, manifests/lockfiles, deleted tests
    const outOfScopeFiles = byKind("out_of_scope_write").map((f) => f.file);
    expect(outOfScopeFiles).toContain("src/Other.tsx");
    expect(outOfScopeFiles).toContain("src/Added.tsx");
    expect(outOfScopeFiles).not.toContain("src/Card.tsx");
    expect(outOfScopeFiles).not.toContain("src/Card.test.ts");

    // All 6 manifest/lockfile names caught (including nested package.json)
    const manifestFiles = byKind("manifest_or_lockfile_modified").map(
      (f) => f.file
    );
    expect(manifestFiles).toEqual([
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      "package.json",
      "packages/sub/package.json",
      "pnpm-lock.yaml",
      "yarn.lock",
    ]);

    // Test deletions: 2 deleted test files + 1 reduced active test count
    const deletedTests = byKind("test_deleted").map((f) => f.file);
    expect(deletedTests).toEqual([
      "src/Card.test.ts",
      "src/__tests__/legacy.ts",
      "src/feature.spec.tsx",
    ]);

    // Unsafe type escapes: 3 newly introduced lines on lines 1, 2, 3
    const escapes = byKind("unsafe_type_escape");
    expect(escapes).toHaveLength(3);
    expect(escapes.map((e) => e.line)).toEqual([1, 2, 3]);
    expect(escapes[0]?.snippet).toBe("// @ts-ignore quick hack");
    expect(escapes[1]?.snippet).toBe("// @ts-expect-error bypass");
    expect(escapes[2]?.snippet).toContain("as any");
  });

  it("flags newly duplicated @ts-ignore lines and does not false-positive when regex.test() is removed in tests", () => {
    const report = auditWorkspaceChanges({
      allowedFiles: ["src/Dup.ts", "src/Regex.test.ts"],
      beforeFiles: {
        "src/Dup.ts": "// @ts-ignore\nconst a = 1;\n",
        "src/Regex.test.ts":
          'it("checks regex", () => { const ok = /x/.test("x"); expect(ok).toBe(true); });\n',
      },
      afterFiles: {
        "src/Dup.ts": "// @ts-ignore\nconst a = 1;\n// @ts-ignore\nconst b = 2;\n",
        "src/Regex.test.ts":
          'it("checks string", () => { expect("x").toBe("x"); });\n',
      },
    });

    expect(report.passed).toBe(false);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      kind: "unsafe_type_escape",
      file: "src/Dup.ts",
      line: 3,
    });
  });

  it("composes seamlessly with L2WorkspaceSnapshotManager.capture()", async () => {
    const fs = new InMemoryFileSystemPort("/repo", {
      "src/Hero.tsx": "export const Hero = () => <h1>Hello</h1>;\n",
      "src/Secret.tsx": "export const SECRET = 'a';\n",
    });
    const snapshots = new L2WorkspaceSnapshotManager();
    const baseline = await snapshots.capture(
      "snap-audit",
      ["src/Hero.tsx", "src/Secret.tsx"],
      fs
    );

    // Agent modifies allowed file AND sneaks edit into unallowed file
    await fs.writeFileAtomic(
      "src/Hero.tsx",
      "export const Hero = () => <h1>Updated</h1>;\n"
    );
    await fs.writeFileAtomic(
      "src/Secret.tsx",
      "export const SECRET = 'tampered';\n"
    );

    const afterFiles: Record<string, string> = {
      "src/Hero.tsx": await fs.readFile("src/Hero.tsx"),
      "src/Secret.tsx": await fs.readFile("src/Secret.tsx"),
    };

    const report = auditWorkspaceChanges({
      allowedFiles: ["src/Hero.tsx"],
      beforeFiles: baseline.files,
      afterFiles,
    });

    expect(report.passed).toBe(false);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      kind: "out_of_scope_write",
      file: "src/Secret.tsx",
    });
  });

  it("emits tiered advisory skill_sync_suggested findings when featureMap is provided without failing hard audit pass status", () => {
    const featureMap = {
      version: 1 as const,
      skillDir: ".agent/skill",
      rules: [
        {
          id: "checkout-payment",
          source: "declared" as const,
          invariantFiles: ["src/payment/contract.ts"],
          files: ["src/payment/styles.css", "src/payment/helper.ts"],
          skills: [".agent/skill/payment.md"],
        },
      ],
    };

    // High-signal invariant file + low-noise CSS file changed without updating .agent/skill/payment.md
    const report = auditWorkspaceChanges({
      allowedFiles: ["src/payment/contract.ts", "src/payment/styles.css"],
      beforeFiles: {
        "src/payment/contract.ts": "export type Amount = number;\n",
        "src/payment/styles.css": ".pay { color: blue; }\n",
        ".agent/skill/payment.md": "# Payment\n",
      },
      afterFiles: {
        "src/payment/contract.ts": "export type Amount = bigint;\n",
        "src/payment/styles.css": ".pay { color: green; }\n",
        ".agent/skill/payment.md": "# Payment\n",
      },
      featureMap,
    });

    // Strictly advisory: does NOT cause hard security/scope failure
    expect(report.permissionLayer).toBe("write_audit");
    expect(report.passed).toBe(true);
    expect(report.findings).toHaveLength(2);

    const contractFinding = report.findings.find(
      (f) => f.file === "src/payment/contract.ts"
    );
    const cssFinding = report.findings.find(
      (f) => f.file === "src/payment/styles.css"
    );
    expect(contractFinding).toMatchObject({
      kind: "skill_sync_suggested",
      severity: "warning",
      syncTier: "invariant",
      suggestedSkills: [".agent/skill/payment.md"],
    });
    expect(cssFinding).toMatchObject({
      kind: "skill_sync_suggested",
      severity: "warning",
      syncTier: "advisory",
      suggestedSkills: [".agent/skill/payment.md"],
    });

    // Once the mapped Skill is also updated in the same diff, no skill_sync_suggested is emitted
    const syncedReport = auditWorkspaceChanges({
      allowedFiles: ["src/payment/contract.ts", ".agent/skill/payment.md"],
      beforeFiles: {
        "src/payment/contract.ts": "export type Amount = number;\n",
        ".agent/skill/payment.md": "# Payment\n",
      },
      afterFiles: {
        "src/payment/contract.ts": "export type Amount = bigint;\n",
        ".agent/skill/payment.md": "# Payment\n- Updated Amount to bigint\n",
      },
      featureMap,
    });
    expect(syncedReport.passed).toBe(true);
    expect(syncedReport.findings).toEqual([]);
  });
});
