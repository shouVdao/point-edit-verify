import { describe, expect, it } from "vitest";
import {
  EditTransactionEngine,
  InMemoryFileSystemPort,
  InMemoryJournalStore,
  createEditPlan,
  sha256,
  verifyOrRelocateAnchor,
} from "@pev/core";
import type { SourceAnchor } from "@pev/protocol";
import { instrumentVueSfc } from "../src/instrument.js";
import {
  VUE_V01_LOCATOR_ONLY_REASON,
  VueAstLocator,
  analyzeVueNodeCapability,
  createVueSyntaxValidator,
  escapeVueTemplateText,
} from "../src/locator.js";

describe("VueAstLocator, v0.2 Static Fast-Path & Gate 1 SFC Fidelity Probe", () => {
  const locator = new VueAstLocator();
  const syntaxValidator = createVueSyntaxValidator();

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

    const editedSfc = [
      '<script setup lang="ts">',
      "// 新增脚本头部 🎉",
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

  it("Probe 1 / Gate 1: executes Point -> Plan -> Apply -> Verify Syntax -> L1 Undo on Vue SFC with CRLF, CJK, Emoji, <script setup lang='ts'>, <style scoped>, multi-root, and v-for with zero non-target byte drift", async () => {
    const scriptBlock = [
      '<script setup lang="ts">',
      '// 顶部注释 🚀 测试 CRLF 与 UTF-16 代理对',
      'const items: string[] = ["苹果🍎", "香蕉🍌"];',
      'const isActive = true;',
      "</script>",
    ].join("\r\n");

    const styleBlock = [
      "<style scoped>",
      ".scoped-badge { border: 1px solid #ccc; }",
      "</style>",
    ].join("\r\n");

    const originalSfc = [
      scriptBlock,
      "",
      "<template>",
      '  <header id="hero-title" class="px-4 py-2 md:px-6" style="color: red; opacity: 0.9;">你好 Vue 🚀</header>',
      "  <ul>",
      '    <li v-for="item in items" :key="item" class="py-1">{{ item }}</li>',
      "  </ul>",
      '  <button data-testid="hybrid" class="px-3 font-medium" :class="{ active: isActive }">Hybrid</button>',
      "</template>",
      "",
      styleBlock,
      "",
    ].join("\r\n");

    const instrumented = instrumentVueSfc(originalSfc, {
      file: "src/ComplexCard.vue",
    });
    const heroAnchor = instrumented.anchors.find((a) =>
      a.fingerprint.includes("id=hero-title")
    )!;
    const liAnchor = instrumented.anchors.find((a) =>
      a.fingerprint.includes("vfor=1")
    )!;
    const hybridAnchor = instrumented.anchors.find((a) =>
      a.fingerprint.includes("testid=hybrid")
    )!;
    expect(heroAnchor).toBeDefined();
    expect(liAnchor).toBeDefined();
    expect(hybridAnchor).toBeDefined();

    const fs = new InMemoryFileSystemPort("/workspace/vue-app", {
      "src/ComplexCard.vue": originalSfc,
    });
    const journal = new InMemoryJournalStore();
    const engine = new EditTransactionEngine({
      fs,
      journal,
      syntaxValidator,
    });

    // 1. Responsive class token requires explicit responsiveIntent
    const missingIntent = await createEditPlan(
      {
        changeId: "vue-no-intent",
        anchor: heroAnchor,
        observedInstances: 1,
        staticReferrers: 2,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-8",
        },
      },
      { fs, locator }
    );
    expect(missingIntent.ok).toBe(false);
    if (!missingIntent.ok) {
      expect(missingIntent.code).toBe("RESPONSIVE_INTENT_REQUIRED");
    }

    // 2. Replace base class token with explicit responsiveIntent: "base"
    const classPlan = await createEditPlan(
      {
        changeId: "vue-class-1",
        anchor: heroAnchor,
        observedInstances: 1,
        staticReferrers: 2,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-4",
          nextToken: "px-8",
          responsiveIntent: "base",
        },
      },
      { fs, locator }
    );
    expect(classPlan.ok).toBe(true);
    if (!classPlan.ok) return;

    const classApply = await engine.apply(classPlan.plan);
    expect(classApply.ok).toBe(true);
    const afterClass = await fs.readFile("src/ComplexCard.vue");
    expect(afterClass).toContain('class="px-8 py-2 md:px-6"');
    // Script and <style scoped> blocks untouched byte-for-byte (preserving CRLF)
    expect(afterClass.startsWith(`${scriptBlock}\r\n\r\n<template>`)).toBe(true);
    expect(afterClass.endsWith(`${styleBlock}\r\n`)).toBe(true);

    // 3. L1 Undo restores exact original SHA-256 byte-for-byte
    const undoRes = await engine.undo("vue-class-1");
    expect(undoRes.ok).toBe(true);
    expect(await fs.readFile("src/ComplexCard.vue")).toBe(originalSfc);

    // 4. Replace inline style property (camelCase -> kebab-case) and add new property
    const stylePlan = await createEditPlan(
      {
        changeId: "vue-style-1",
        anchor: heroAnchor,
        observedInstances: 1,
        staticReferrers: 2,
        payload: {
          operation: "replace_style_property",
          property: "backgroundColor",
          nextValue: "#0f172a",
        },
      },
      { fs, locator }
    );
    expect(stylePlan.ok).toBe(true);
    if (!stylePlan.ok) return;
    const styleApply = await engine.apply(stylePlan.plan);
    expect(styleApply.ok).toBe(true);
    expect(await fs.readFile("src/ComplexCard.vue")).toContain(
      'style="color: red; opacity: 0.9; background-color: #0f172a;"'
    );
    await engine.undo("vue-style-1");

    // 5. Replace static text with HTML + Mustache escaping (prevents accidental {{ injection!)
    const textPlan = await createEditPlan(
      {
        changeId: "vue-text-1",
        anchor: heroAnchor,
        observedInstances: 1,
        staticReferrers: 2,
        payload: {
          operation: "replace_text",
          nextText: "价格 < 100 & {{safe}} 🎉",
        },
      },
      { fs, locator }
    );
    expect(textPlan.ok).toBe(true);
    if (!textPlan.ok) return;
    expect(textPlan.plan.replacement).toBe(
      escapeVueTemplateText("价格 < 100 & {{safe}} 🎉")
    );
    const textApply = await engine.apply(textPlan.plan);
    expect(textApply.ok).toBe(true);
    expect(await fs.readFile("src/ComplexCard.vue")).toContain(
      ">价格 &lt; 100 &amp; &#123;&#123;safe&#125;&#125; 🎉</header>"
    );
    await engine.undo("vue-text-1");

    // 6. Coexisting static `class` + dynamic `:class`: explicit replacement of unique static token succeeds,
    //    while blind insertion without matching existing static token degrades honestly!
    const hybridOk = await createEditPlan(
      {
        changeId: "vue-hybrid-ok",
        anchor: hybridAnchor,
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_class_token",
          previousToken: "px-3",
          nextToken: "px-5",
        },
      },
      { fs, locator }
    );
    expect(hybridOk.ok).toBe(true);
    if (hybridOk.ok) {
      const hybridApply = await engine.apply(hybridOk.plan);
      expect(hybridApply.ok).toBe(true);
      expect(await fs.readFile("src/ComplexCard.vue")).toContain(
        'class="px-5 font-medium" :class="{ active: isActive }"'
      );
      await engine.undo("vue-hybrid-ok");
    }

    const hybridInsertDenied = await createEditPlan(
      {
        changeId: "vue-hybrid-deny",
        anchor: hybridAnchor,
        observedInstances: 1,
        staticReferrers: 0,
        payload: {
          operation: "replace_class_token",
          nextToken: "bg-blue-500",
        },
      },
      { fs, locator }
    );
    expect(hybridInsertDenied.ok).toBe(false);
    if (!hybridInsertDenied.ok) {
      expect(hybridInsertDenied.code).toBe("DYNAMIC_EXPRESSION");
      expect(hybridInsertDenied.handoffToAgentRecommended).toBe(true);
    }

    // 7. v-for shared source requires confirmSharedSource AND Mustache {{ item }} text edit degrades honestly
    const unconfirmedVFor = await createEditPlan(
      {
        changeId: "vue-vfor-block",
        anchor: liAnchor,
        observedInstances: 2,
        staticReferrers: null,
        payload: {
          operation: "replace_class_token",
          previousToken: "py-1",
          nextToken: "py-2",
        },
      },
      { fs, locator }
    );
    expect(unconfirmedVFor.ok).toBe(false);
    if (!unconfirmedVFor.ok) {
      expect(unconfirmedVFor.code).toBe("SHARED_SOURCE_CONFIRMATION_REQUIRED");
    }

    const mustacheTextDenied = await createEditPlan(
      {
        changeId: "vue-mustache-deny",
        anchor: liAnchor,
        observedInstances: 2,
        confirmSharedSource: true,
        staticReferrers: null,
        payload: {
          operation: "replace_text",
          nextText: "Hardcoded",
        },
      },
      { fs, locator }
    );
    expect(mustacheTextDenied.ok).toBe(false);
    if (!mustacheTextDenied.ok) {
      expect(mustacheTextDenied.code).toBe("DYNAMIC_EXPRESSION");
      expect(mustacheTextDenied.handoffToAgentRecommended).toBe(true);
    }
  });

  it("analyzes Vue 3 capabilities accurately across static, dynamic (:class/:style/v-bind/v-html/{{ }}), missing sourceCode, and low-confidence anchors", async () => {
    const sfc = [
      "<template>",
      '  <button id="static-btn" class="px-4">Click</button>',
      '  <div id="dyn-all" :class="cls" :style="sty">{{ msg }}</div>',
      '  <section id="spread-el" v-bind="extra" class="p-2">Spread</section>',
      '  <p id="vhtml-el" v-html="rawHtml"></p>',
      "</template>",
    ].join("\n");

    const anchors = instrumentVueSfc(sfc, { file: "src/Cases.vue" }).anchors;
    const byId = (id: string) =>
      anchors.find((a) => a.fingerprint.includes(`id=${id}`))!;

    // 1. Static node with sourceCode -> all 3 fast-path operations enabled
    const staticCap = analyzeVueNodeCapability(byId("static-btn"), {
      observedInstances: 1,
      staticReferrers: 4,
      sourceCode: sfc,
    });
    expect(staticCap).toEqual({
      canPlan: true,
      operations: [
        "replace_class_token",
        "replace_style_property",
        "replace_text",
      ],
      scope: "instance",
      observedInstances: 1,
      staticReferrers: 4,
      reason: undefined,
    });

    // 2. Dynamic :class + :style + {{ msg }} -> canPlan: false with dynamic reason
    const dynCap = analyzeVueNodeCapability(byId("dyn-all"), {
      observedInstances: 1,
      staticReferrers: 0,
      sourceCode: sfc,
    });
    expect(dynCap.canPlan).toBe(false);
    expect(dynCap.operations).toEqual([]);
    expect(dynCap.reason).toContain("dynamic");

    // 3. Object v-bind spread -> externalClassNamePassed -> canPlan: false, operations: []
    const spreadCap = analyzeVueNodeCapability(byId("spread-el"), {
      observedInstances: 1,
      staticReferrers: 0,
      sourceCode: sfc,
    });
    expect(spreadCap.canPlan).toBe(false);
    expect(spreadCap.operations).toEqual([]);

    // 4. v-html -> excludes replace_text
    const vhtmlCap = analyzeVueNodeCapability(byId("vhtml-el"), {
      observedInstances: 1,
      staticReferrers: 0,
      sourceCode: sfc,
    });
    expect(vhtmlCap.operations).not.toContain("replace_text");

    // 5. Missing sourceCode safely degrades to canPlan: false
    const missingSrcCap = analyzeVueNodeCapability(byId("static-btn"), {
      observedInstances: 3,
      staticReferrers: null,
    });
    expect(missingSrcCap).toEqual({
      canPlan: false,
      operations: [],
      scope: "shared_source",
      observedInstances: 3,
      staticReferrers: null,
      reason: VUE_V01_LOCATOR_ONLY_REASON,
    });

    // 6. Low-confidence owner_stack anchor -> canPlan: false
    const lowConfAnchor: SourceAnchor = {
      ...byId("static-btn"),
      confidence: "owner_stack",
    };
    const lowCap = analyzeVueNodeCapability(lowConfAnchor, {
      observedInstances: 1,
      staticReferrers: null,
      sourceCode: sfc,
    });
    expect(lowCap.canPlan).toBe(false);
    expect(lowCap.operations).toEqual([]);
    expect(lowCap.reason).toContain("owner_stack");

    // 7. Vue syntax validator catches broken template edits
    const validCheck = await syntaxValidator.validate("src/Cases.vue", sfc);
    expect(validCheck.valid).toBe(true);
    const invalidCheck = await syntaxValidator.validate(
      "src/Cases.vue",
      "<template><div><span></template>"
    );
    expect(invalidCheck.valid).toBe(false);
    expect(invalidCheck.error).toBeDefined();
  });
});
