import { describe, expect, it } from "vitest";
import {
  InMemoryFileSystemPort,
  createEditPlan,
  sha256,
  verifyOrRelocateAnchor,
} from "@pev/core";
import type { SourceAnchor } from "@pev/protocol";
import { instrumentVueSfc } from "../src/instrument.js";
import {
  VUE_FAST_PATH_UNSUPPORTED_MESSAGE,
  VUE_V01_LOCATOR_ONLY_REASON,
  VueAstLocator,
  analyzeVueNodeCapability,
} from "../src/locator.js";

describe("VueAstLocator & analyzeVueNodeCapability", () => {
  const locator = new VueAstLocator();

  it("verifies unchanged anchors directly and uniquely relocates anchors when lines are inserted above <template>", async () => {
    const originalSfc = [
      "<template>",
      '  <header id="page-header" class="banner">Welcome 🚀</header>',
      "  <main>",
      '    <button data-testid="cta" class="btn">Continue</button>',
      "  </main>",
      "</template>",
    ].join("\r\n");

    const instrumented = instrumentVueSfc(originalSfc, {
      file: "src/Welcome.vue",
    });
    const ctaAnchor = instrumented.anchors.find((a) =>
      a.fingerprint.includes("testid=cta")
    )!;
    expect(ctaAnchor).toBeDefined();

    // Unchanged content -> verified without relocation
    const unchanged = await verifyOrRelocateAnchor(
      ctaAnchor,
      originalSfc,
      locator
    );
    expect(unchanged.ok).toBe(true);
    if (unchanged.ok) {
      expect(unchanged.relocated).toBe(false);
      expect(unchanged.anchor.range).toEqual(ctaAnchor.range);
    }

    // Insert script block with CJK + Emoji + CRLF lines above <template>
    const editedSfc = [
      '<script setup lang="ts">',
      '// 新增脚本头部 🎉',
      'const subtitle = "你好世界";',
      "</script>",
      "",
      originalSfc,
    ].join("\r\n");

    const relocated = await verifyOrRelocateAnchor(ctaAnchor, editedSfc, locator);
    expect(relocated.ok).toBe(true);
    if (relocated.ok) {
      expect(relocated.relocated).toBe(true);
      expect(relocated.anchor.fileHash).toBe(sha256(editedSfc));
      expect(relocated.anchor.range[0]).toBeGreaterThan(ctaAnchor.range[0]);
      expect(
        editedSfc.slice(relocated.anchor.range[0], relocated.anchor.range[1])
      ).toBe('<button data-testid="cta" class="btn">Continue</button>');
    }
  });

  it("triggers AMBIGUOUS_RELOCATION when identical sibling elements match the same fingerprint after a file edit", async () => {
    const originalSfc = [
      "<template>",
      "  <section>",
      '    <button class="chip">Option A</button>',
      '    <button class="chip">Option B</button>',
      "  </section>",
      "</template>",
    ].join("\n");

    const instrumented = instrumentVueSfc(originalSfc, {
      file: "src/Choices.vue",
    });
    const firstChipAnchor = instrumented.anchors.find((a) =>
      a.fingerprint.includes("tag=button")
    )!;

    const editedSfc = `<!-- added header comment -->\n${originalSfc}`;
    const result = await verifyOrRelocateAnchor(
      firstChipAnchor,
      editedSfc,
      locator
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("AMBIGUOUS_RELOCATION");
    }
  });

  it("triggers STALE_ANCHOR when the target element is deleted or the SFC becomes unparseable", async () => {
    const originalSfc =
      '<template><div><span data-testid="badge">v1</span></div></template>';
    const instrumented = instrumentVueSfc(originalSfc, {
      file: "src/Badge.vue",
    });
    const badgeAnchor = instrumented.anchors.find((a) =>
      a.fingerprint.includes("testid=badge")
    )!;

    const deletedSfc = "<template><div><p>Replaced</p></div></template>";
    const deletedResult = await verifyOrRelocateAnchor(
      badgeAnchor,
      deletedSfc,
      locator
    );
    expect(deletedResult.ok).toBe(false);
    if (!deletedResult.ok) {
      expect(deletedResult.code).toBe("STALE_ANCHOR");
    }

    const brokenSfc = "<template><div><span></template>";
    const brokenResult = await verifyOrRelocateAnchor(
      badgeAnchor,
      brokenSfc,
      locator
    );
    expect(brokenResult.ok).toBe(false);
    if (!brokenResult.ok) {
      expect(brokenResult.code).toBe("STALE_ANCHOR");
    }
  });

  it("reports accurate EditCapability with separate observedInstances and staticReferrers and canPlan: false", () => {
    const sfc = "<template><button>Click</button></template>";
    const anchor = instrumentVueSfc(sfc, { file: "src/Btn.vue" }).anchors[0]!;

    const singleCap = analyzeVueNodeCapability(anchor, {
      observedInstances: 1,
      staticReferrers: 4,
    });
    expect(singleCap).toEqual({
      canPlan: false,
      operations: [],
      scope: "instance",
      observedInstances: 1,
      staticReferrers: 4,
      reason: VUE_V01_LOCATOR_ONLY_REASON,
    });

    const sharedCap = analyzeVueNodeCapability(anchor, {
      observedInstances: 3,
      staticReferrers: null,
    });
    expect(sharedCap).toEqual({
      canPlan: false,
      operations: [],
      scope: "shared_source",
      observedInstances: 3,
      staticReferrers: null,
      reason: VUE_V01_LOCATOR_ONLY_REASON,
    });

    const unknownCap = analyzeVueNodeCapability(anchor, {
      observedInstances: 0,
      staticReferrers: 0,
    });
    expect(unknownCap.scope).toBe("unknown");
    expect(unknownCap.canPlan).toBe(false);

    const lowConfidenceAnchor: SourceAnchor = {
      ...anchor,
      confidence: "owner_stack",
    };
    const lowCap = analyzeVueNodeCapability(lowConfidenceAnchor, {
      observedInstances: 1,
      staticReferrers: null,
    });
    expect(lowCap.canPlan).toBe(false);
    expect(lowCap.operations).toEqual([]);
    expect(lowCap.reason).toContain("owner_stack");
    expect(lowCap.reason).toContain(VUE_V01_LOCATOR_ONLY_REASON);
  });

  it("integrates with @pev/core createEditPlan and cleanly returns UNSUPPORTED_OPERATION with handoffToAgentRecommended: true", async () => {
    const originalSfc = [
      "<template>",
      '  <div id="hero" class="p-4">Hello Vue</div>',
      "</template>",
    ].join("\n");

    const instrumented = instrumentVueSfc(originalSfc, {
      file: "src/Hero.vue",
    });
    const heroAnchor = instrumented.anchors[0]!;

    const fs = new InMemoryFileSystemPort("/workspace/vue-app", {
      "src/Hero.vue": originalSfc,
    });

    const planResult = await createEditPlan(
      {
        changeId: "chg-vue-1",
        anchor: heroAnchor,
        observedInstances: 1,
        staticReferrers: 2,
        payload: {
          operation: "replace_text",
          nextText: "Updated Vue",
        },
      },
      { fs, locator }
    );

    expect(planResult).toEqual({
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: VUE_FAST_PATH_UNSUPPORTED_MESSAGE,
      handoffToAgentRecommended: true,
    });

    // Even after a non-conflicting edit above <template>, relocation succeeds first
    // and createEditPlan still cleanly returns UNSUPPORTED_OPERATION with agent handoff.
    await fs.writeFileAtomic(
      "src/Hero.vue",
      `<script setup>\nconst n = 1;\n</script>\n${originalSfc}`
    );

    const relocatedPlanResult = await createEditPlan(
      {
        changeId: "chg-vue-2",
        anchor: heroAnchor,
        observedInstances: 1,
        staticReferrers: null,
        payload: {
          operation: "replace_class_token",
          previousToken: "p-4",
          nextToken: "p-8",
        },
      },
      { fs, locator }
    );

    expect(relocatedPlanResult).toEqual({
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: VUE_FAST_PATH_UNSUPPORTED_MESSAGE,
      handoffToAgentRecommended: true,
    });

    // Shared source without confirmation is caught by core guard before locator sub-target
    const unconfirmedShared = await createEditPlan(
      {
        changeId: "chg-vue-3",
        anchor: heroAnchor,
        observedInstances: 3,
        staticReferrers: null,
        payload: { operation: "replace_text", nextText: "X" },
      },
      { fs, locator }
    );
    expect(unconfirmedShared.ok).toBe(false);
    if (!unconfirmedShared.ok) {
      expect(unconfirmedShared.code).toBe("SHARED_SOURCE_CONFIRMATION_REQUIRED");
      expect(unconfirmedShared.handoffToAgentRecommended).toBe(false);
    }

    // Low-confidence owner_stack anchor fails with LOW_CONFIDENCE_ANCHOR and recommends handoff
    const lowConfResult = await createEditPlan(
      {
        changeId: "chg-vue-4",
        anchor: { ...heroAnchor, confidence: "owner_stack" },
        observedInstances: 1,
        staticReferrers: null,
        payload: { operation: "replace_text", nextText: "X" },
      },
      { fs, locator }
    );
    expect(lowConfResult.ok).toBe(false);
    if (!lowConfResult.ok) {
      expect(lowConfResult.code).toBe("LOW_CONFIDENCE_ANCHOR");
      expect(lowConfResult.handoffToAgentRecommended).toBe(true);
    }
  });
});
