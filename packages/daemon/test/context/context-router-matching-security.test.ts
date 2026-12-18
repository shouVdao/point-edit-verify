import {
  mkdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PathEscapeError, StaticImportGraph } from "@pev/core";
import {
  DEFAULT_MAX_BYTES_PER_SKILL,
  DEFAULT_MAX_SKILLS,
  TRUTH_HIERARCHY_NOTICE,
  clearContextRouterCaches,
  resolveFeatureContext,
} from "../../src/index.js";
import {
  createContextRouterTestHarness,
  runGit,
} from "../fixtures/context-router-harness.js";

const { makeTempDir, cleanup } = createContextRouterTestHarness();
afterEach(cleanup);

describe("v0.2 Gate 2 & Gate 3: ContextRouter (.agent/skill), Symlink/Worktree Security & External Verification", () => {
  it("matches by file, ownerChain, route, and 1-hop static import graph, enforcing byte/count quotas and repo_advisory hygiene", async () => {
    const root = await makeTempDir("pev-ctx-quota-");
    await mkdir(path.join(root, ".agent", "skill"), { recursive: true });
    await mkdir(path.join(root, "src", "features", "checkout"), { recursive: true });
    await mkdir(path.join(root, "src", "pages"), { recursive: true });

    const payBtnSrc = 'export const PayButton = () => <button>Pay</button>;\n';
    const checkoutPageSrc =
      'import { PayButton } from "../features/checkout/PayButton";\nexport const Page = () => <PayButton />;\n';

    await writeFile(
      path.join(root, "src", "features", "checkout", "PayButton.tsx"),
      payBtnSrc,
      "utf8"
    );
    await writeFile(
      path.join(root, "src", "pages", "CheckoutPage.tsx"),
      checkoutPageSrc,
      "utf8"
    );

    const bigBody = "# Large Skill\n" + "中文边界测试🚀".repeat(2500);
    await writeFile(
      path.join(root, ".agent", "skill", "checkout-ui.md"),
      bigBody,
      "utf8"
    );
    await writeFile(
      path.join(root, ".agent", "skill", "payment-webhook.md"),
      "# Payment Webhook\nAlways check gateway status before cancel.\n",
      "utf8"
    );
    await writeFile(
      path.join(root, ".agent", "skill", "page-flow.md"),
      "# Checkout Page Flow\nRoute invariant.\n",
      "utf8"
    );
    for (let i = 1; i <= 5; i += 1) {
      await writeFile(
        path.join(root, ".agent", "skill", `extra-${i}.md`),
        `# Extra ${i}\nDetails ${i}\n`,
        "utf8"
      );
    }

    const featureMap = {
      version: 1,
      skillDir: ".agent/skill",
      rules: [
        {
          id: "checkout-ui",
          source: "declared",
          invariantFiles: ["src/features/checkout/PayButton.tsx"],
          components: ["PayButton"],
          invariants: [
            {
              id: "inventory-deduct-once",
              description: "Deduct inventory at most once per order",
              severity: "critical",
              verification: {
                type: "test_command",
                command: "pnpm test -- payment.idempotency",
              },
            },
          ],
          skills: [
            ".agent/skill/checkout-ui.md",
            ".agent/skill/extra-1.md",
            ".agent/skill/extra-2.md",
            ".agent/skill/extra-3.md",
          ],
        },
        {
          id: "refund-route",
          source: "declared",
          routes: ["/checkout"],
          skills: [
            ".agent/skill/payment-webhook.md",
            ".agent/skill/extra-4.md",
            ".agent/skill/extra-5.md",
          ],
        },
        {
          id: "checkout-page-importer",
          source: "declared",
          files: ["src/pages/CheckoutPage.tsx"],
          skills: [".agent/skill/page-flow.md"],
        },
      ],
    };
    await writeFile(
      path.join(root, ".agent", "skill", "feature-map.json"),
      JSON.stringify(featureMap, null, 2),
      "utf8"
    );

    const importGraph = new StaticImportGraph();
    importGraph.updateFile("src/features/checkout/PayButton.tsx", payBtnSrc);
    importGraph.updateFile("src/pages/CheckoutPage.tsx", checkoutPageSrc);

    const result = await resolveFeatureContext({
      projectRoot: root,
      file: "src/features/checkout/PayButton.tsx",
      components: ["PayButton"],
      route: "http://127.0.0.1:5173/checkout/step-2?promo=1",
      importGraph,
      includeContent: true,
      includeImportGraph: true,
    });

    // Prompt-injection hygiene & Two-Layer Truth notice
    expect(result.trustLevel).toBe("repo_advisory");
    expect(result.truthHierarchyNotice).toBe(TRUTH_HIERARCHY_NOTICE);
    expect(result.route).toBe("/checkout/step-2");

    // Hard quota: default maxSkills = 5 (out of 8 matched -> omittedCount = 3)
    expect(result.skills).toHaveLength(DEFAULT_MAX_SKILLS);
    expect(result.omittedCount).toBe(3);

    // Per-skill 16 KiB quota & safe UTF-8 truncation (no replacement character U+FFFD)
    const checkoutUi = result.skills.find(
      (s) => s.path === ".agent/skill/checkout-ui.md"
    )!;
    expect(checkoutUi).toBeDefined();
    expect(checkoutUi.matchedBy).toEqual(["file", "owner_chain"]);
    expect(checkoutUi.title).toBe("Large Skill");
    expect(checkoutUi.truncated).toBe(true);
    expect(Buffer.byteLength(checkoutUi.content ?? "", "utf8")).toBeLessThanOrEqual(
      DEFAULT_MAX_BYTES_PER_SKILL
    );
    expect(checkoutUi.content).not.toContain("\uFFFD");

    // Linked verifiable invariant surfaced
    expect(result.invariants).toHaveLength(1);
    expect(result.invariants[0]?.id).toBe("inventory-deduct-once");

    // Higher maxSkills (10) reveals 1-hop static import graph match tagged source: "static_analysis"
    const expanded = await resolveFeatureContext({
      projectRoot: root,
      file: "src/features/checkout/PayButton.tsx",
      importGraph,
      includeContent: false,
      includeImportGraph: true,
      maxSkills: 10,
    });
    const pageFlow = expanded.skills.find(
      (s) => s.path === ".agent/skill/page-flow.md"
    );
    expect(pageFlow).toBeDefined();
    expect(pageFlow?.matchedBy).toEqual(["import_graph_1hop"]);
    expect(pageFlow?.source).toBe("static_analysis");
    expect(pageFlow?.content).toBeUndefined();
  });

  it("Gate 2 Security Negative: blocks lexical path traversal, out-of-skillDir files, and symlink/junction escape outside projectRoot", async () => {
    const outsideDir = await makeTempDir("pev-outside-secret-");
    await writeFile(
      path.join(outsideDir, "secret.md"),
      "# TOP SECRET\nNEVER EXPOSE THIS\n",
      "utf8"
    );

    const root = await makeTempDir("pev-ctx-sec-");
    await mkdir(path.join(root, ".agent", "skill"), { recursive: true });
    await writeFile(
      path.join(root, "src-secret.ts"),
      "export const API_KEY = 'nope';\n",
      "utf8"
    );

    // 1. Lexical traversal in query `file`
    await expect(
      resolveFeatureContext({
        projectRoot: root,
        file: "../outside/secret.ts",
      })
    ).rejects.toThrow(PathEscapeError);

    // 2. Skill rule pointing outside `.agent/skill/` or non-`.md` file
    await writeFile(
      path.join(root, ".agent", "skill", "feature-map.json"),
      JSON.stringify({
        version: 1,
        skillDir: ".agent/skill",
        rules: [
          {
            id: "escape-rule",
            files: ["src/App.tsx"],
            skills: ["src-secret.ts"],
          },
        ],
      }),
      "utf8"
    );
    await expect(
      resolveFeatureContext({
        projectRoot: root,
        file: "src/App.tsx",
      })
    ).rejects.toThrow(PathEscapeError);

    // 3. Real directory symlink / Windows junction inside `.agent/skill/linked/` pointing outside projectRoot
    const junctionPath = path.join(root, ".agent", "skill", "linked");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(outsideDir, junctionPath, linkType);

    await writeFile(
      path.join(root, ".agent", "skill", "feature-map.json"),
      JSON.stringify({
        version: 1,
        skillDir: ".agent/skill",
        rules: [
          {
            id: "symlink-escape",
            files: ["src/App.tsx"],
            skills: [".agent/skill/linked/secret.md"],
          },
        ],
      }),
      "utf8"
    );
    await expect(
      resolveFeatureContext({
        projectRoot: root,
        file: "src/App.tsx",
      })
    ).rejects.toThrow(PathEscapeError);
  });

  it("Probe 2 Git Worktree: resolves .agent/skill strictly relative to active Git worktree root", async () => {
    clearContextRouterCaches();
    const repoRoot = await makeTempDir("pev-wt-main-");
    const wtRoot = path.join(await makeTempDir("pev-wt-branch-"), "worker-1");

    await mkdir(path.join(repoRoot, ".agent", "skill"), { recursive: true });
    await mkdir(path.join(repoRoot, "src"), { recursive: true });
    await writeFile(
      path.join(repoRoot, "src", "Order.ts"),
      "export const order = 1;\n",
      "utf8"
    );
    await writeFile(
      path.join(repoRoot, ".agent", "skill", "order.md"),
      "# Order Skill\nMAIN_REPO_VERSION\n",
      "utf8"
    );
    await writeFile(
      path.join(repoRoot, ".agent", "skill", "feature-map.json"),
      JSON.stringify({
        version: 1,
        skillDir: ".agent/skill",
        rules: [
          {
            id: "order-core",
            invariantFiles: ["src/Order.ts"],
            skills: [".agent/skill/order.md"],
          },
        ],
      }),
      "utf8"
    );

    runGit(repoRoot, ["init"]);
    runGit(repoRoot, ["config", "user.email", "test@pev.local"]);
    runGit(repoRoot, ["config", "user.name", "PEV Test"]);
    runGit(repoRoot, ["add", "."]);
    runGit(repoRoot, ["commit", "-m", "init"]);
    runGit(repoRoot, ["worktree", "add", "-b", "feat/worktree-skill", wtRoot]);

    try {
      // Modify the Skill ONLY inside the isolated worktree
      await writeFile(
        path.join(wtRoot, ".agent", "skill", "order.md"),
        "# Order Skill\nWORKTREE_ISOLATED_VERSION\n",
        "utf8"
      );

      const mainCtx = await resolveFeatureContext({
        projectRoot: repoRoot,
        file: "src/Order.ts",
      });
      const wtCtx = await resolveFeatureContext({
        projectRoot: wtRoot,
        file: "src/Order.ts",
      });
      const mainCtxAfterWorktreeWarmup = await resolveFeatureContext({
        projectRoot: repoRoot,
        file: "src/Order.ts",
      });

      expect(mainCtx.skills[0]?.content).toContain("MAIN_REPO_VERSION");
      expect(wtCtx.skills[0]?.content).toContain("WORKTREE_ISOLATED_VERSION");
      expect(wtCtx.skills[0]?.fileHash).not.toBe(mainCtx.skills[0]?.fileHash);
      expect(mainCtxAfterWorktreeWarmup.skills[0]?.content).toContain(
        "MAIN_REPO_VERSION"
      );
      expect(mainCtxAfterWorktreeWarmup.skills[0]?.fileHash).toBe(
        mainCtx.skills[0]?.fileHash
      );
    } finally {
      try {
        runGit(repoRoot, ["worktree", "remove", "--force", wtRoot]);
      } catch {
        // Cleanup handled by tempDirs rm
      }
    }
  }, 15_000);
});
