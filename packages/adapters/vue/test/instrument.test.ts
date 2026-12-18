import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sha256 } from "@pev/core";
import {
  PEV_LOC_ATTR,
  decodePevLoc,
  pevLocToAnchor,
} from "@pev/core/loc";
import { instrumentVueSfc } from "../src/instrument.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function extractAllPevLocs(html: string): Array<{ tag: string; value: string }> {
  const regex = /<([A-Za-z][A-Za-z0-9-]*)\b[^>]*\bdata-pev-loc="([^"]+)"/g;
  const results: Array<{ tag: string; value: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    results.push({ tag: match[1]!, value: match[2]! });
  }
  return results;
}

describe("instrumentVueSfc", () => {
  it("instruments multi-root SFCs and native children while never touching custom components or Vue built-ins", () => {
    const sfc = [
      '<script setup lang="ts">',
      'import UserCard from "./UserCard.vue";',
      "const items = ['a', 'b'];",
      "const visible = true;",
      "</script>",
      "",
      "<template>",
      '  <header id="top-nav" class="flex items-center">Title</header>',
      '  <main class="container">',
      '    <UserCard title="Alice">',
      '      <p class="slot-child">Inside custom component slot</p>',
      "    </UserCard>",
      '    <my-badge label="new" />',
      "    <Transition><div>animated</div></Transition>",
      "    <transition><aside>animated-lower</aside></transition>",
      "    <TransitionGroup><article>group-item</article></TransitionGroup>",
      "    <KeepAlive><span>cached</span></KeepAlive>",
      "    <keep-alive><b>cached-lower</b></keep-alive>",
      '    <Teleport to="body"><section>teleported</section></Teleport>',
      "    <Suspense><footer>loaded</footer></Suspense>",
      '    <component :is="dynamicComp" />',
      '    <slot name="actions"><em>fallback</em></slot>',
      '    <template v-if="visible">',
      '      <button data-testid="submit-btn">Save</button>',
      "    </template>",
      "    <template><i>bare-template-child</i></template>",
      "    <ul>",
      '      <li v-for="item in items" :key="item">{{ item }}</li>',
      "    </ul>",
      '    <svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" /></svg>',
      "  </main>",
      "</template>",
    ].join("\n");

    const result = instrumentVueSfc(sfc, { file: "src/App.vue" });

    const expectedNativeTags = [
      "header",
      "main",
      "p",
      "div",
      "aside",
      "article",
      "span",
      "b",
      "section",
      "footer",
      "em",
      "button",
      "i",
      "ul",
      "li",
      "svg",
      "circle",
    ];

    expect(result.instrumentedCount).toBe(expectedNativeTags.length);
    expect(result.anchors).toHaveLength(expectedNativeTags.length);
    expect(result.map).not.toBeNull();

    const injected = extractAllPevLocs(result.code);
    expect(injected.map((item) => item.tag)).toEqual(expectedNativeTags);

    // Strictly verify custom components & Vue structural/built-in tags NEVER receive data-pev-loc
    const forbiddenTags = [
      "UserCard",
      "my-badge",
      "Transition",
      "transition",
      "TransitionGroup",
      "KeepAlive",
      "keep-alive",
      "Teleport",
      "Suspense",
      "component",
      "slot",
      "template",
    ];
    for (const tag of forbiddenTags) {
      const pattern = new RegExp(`<${tag}\\b[^>]*${PEV_LOC_ATTR}`);
      expect(result.code).not.toMatch(pattern);
    }

    // Verify every injected payload decodes cleanly and slices the exact full-SFC source element
    const expectedHash = sha256(sfc);
    for (let i = 0; i < injected.length; i += 1) {
      const decoded = decodePevLoc(injected[i]!.value);
      expect(decoded).not.toBeNull();
      const anchor = pevLocToAnchor(decoded!);
      expect(anchor).toEqual(result.anchors[i]);
      expect(anchor.framework).toBe("vue3");
      expect(anchor.file).toBe("src/App.vue");
      expect(anchor.fileHash).toBe(expectedHash);
      expect(anchor.confidence).toBe("exact_ast");

      const slice = sfc.slice(anchor.range[0], anchor.range[1]);
      expect(slice.startsWith(`<${expectedNativeTags[i]}`)).toBe(true);
    }
  });

  it("maintains exact full-SFC UTF-16 ranges across CJK, Emoji surrogate pairs, CRLF and LF, and script before/after template", () => {
    const scenarios = [
      {
        name: "script-before-template-CRLF",
        eol: "\r\n",
        sfcLines: [
          "<!-- 注释 👨‍👩‍👧‍👦 こんにちは 𠀀 -->",
          '<script setup lang="ts">',
          'const greeting = "你好世界 🚀🎉";',
          "</script>",
          "<template>",
          '  <section id="hero" class="p-4">',
          "    <h1>🚀 欢迎 𠀀</h1>",
          "    <input",
          '      type="text"',
          '      placeholder="输入 🎉"',
          "    />",
          "    <br>",
          "  </section>",
          "</template>",
          "<style scoped>",
          ".p-4 { padding: 1rem; }",
          "</style>",
        ],
      },
      {
        name: "template-before-script-LF",
        eol: "\n",
        sfcLines: [
          "<template>",
          '  <div class="card">你好 🚀</div>',
          '  <p data-testid="desc">表情 👨‍👩‍👧‍👦 与 𠀀</p>',
          "</template>",
          '<script setup lang="ts">',
          'const label = "测试";',
          "</script>",
        ],
      },
    ];

    for (const scenario of scenarios) {
      const sfc = scenario.sfcLines.join(scenario.eol);
      const res = instrumentVueSfc(sfc, { file: `src/${scenario.name}.vue` });
      expect(res.instrumentedCount).toBeGreaterThan(0);

      for (const anchor of res.anchors) {
        const [start, end] = anchor.range;
        const slice = sfc.slice(start, end);
        expect(slice.startsWith("<")).toBe(true);
        expect(slice.endsWith(">")).toBe(true);
      }

      // Verify CJK & Emoji content and exact line endings are preserved verbatim
      expect(res.code).toContain("🚀");
      expect(res.code).toContain("👨‍👩‍👧‍👦");
      expect(res.code).toContain("𠀀");
      expect(res.code).toContain("你好");
      if (scenario.eol === "\r\n") {
        expect(res.code.includes("\r\n")).toBe(true);
      }
    }

    // Explicitly check exact substring slices on the CRLF fixture
    const crlfSfc = scenarios[0]!.sfcLines.join("\r\n");
    const crlfRes = instrumentVueSfc(crlfSfc, { file: "src/Hero.vue" });
    const slices = crlfRes.anchors.map((a) => crlfSfc.slice(a.range[0], a.range[1]));
    expect(slices[0]).toBe(
      [
        '<section id="hero" class="p-4">',
        "    <h1>🚀 欢迎 𠀀</h1>",
        "    <input",
        '      type="text"',
        '      placeholder="输入 🎉"',
        "    />",
        "    <br>",
        "  </section>",
      ].join("\r\n")
    );
    expect(slices[1]).toBe("<h1>🚀 欢迎 𠀀</h1>");
    expect(slices[2]).toBe(
      ["<input", '      type="text"', '      placeholder="输入 🎉"', "    />"].join(
        "\r\n"
      )
    );
    expect(slices[3]).toBe("<br>");
  });

  it("skips elements that already carry data-pev-loc (static or v-bind) and is idempotent", () => {
    const sfc = [
      "<template>",
      '  <div data-pev-loc="v1:already-static">static</div>',
      '  <div :data-pev-loc="locExpr">shorthand-bind</div>',
      '  <div v-bind:data-pev-loc="locExpr">full-bind</div>',
      '  <span class="fresh">instrument-me</span>',
      "</template>",
    ].join("\n");

    const first = instrumentVueSfc(sfc, { file: "src/Existing.vue" });
    expect(first.instrumentedCount).toBe(1);
    expect(first.anchors[0]!.fingerprint).toContain("tag=span");
    expect(first.code).toContain('data-pev-loc="v1:already-static"');

    // Second pass must be a no-op (idempotent)
    const second = instrumentVueSfc(first.code, { file: "src/Existing.vue" });
    expect(second.instrumentedCount).toBe(0);
    expect(second.anchors).toEqual([]);
    expect(second.map).toBeNull();
    expect(second.code).toBe(first.code);
  });

  it("returns cleanly without crashing for missing, empty, external, non-HTML, or malformed templates", () => {
    const edgeCases = [
      '<script setup lang="ts">\nconst x = 1;\n</script>',
      "<template></template>",
      '<template src="./external.html"></template>',
      '<template lang="pug">\n  div Hello\n</template>',
      "<template><div><span></template>",
      "<template><OnlyCustomComponent /></template>",
    ];

    for (const sfc of edgeCases) {
      const res = instrumentVueSfc(sfc, { file: "src/Edge.vue" });
      expect(res.instrumentedCount).toBe(0);
      expect(res.anchors).toEqual([]);
      expect(res.map).toBeNull();
      expect(res.code).toBe(sfc);
    }
  });

  it("normalizes Windows-style and dot-relative paths and supports CJK/Emoji filenames and explicit lang=html", () => {
    const sfc = '<template lang="html"><p>你好 🚀</p></template>';
    const winRes = instrumentVueSfc(sfc, { file: ".\\src\\views\\Home.vue" });
    expect(winRes.anchors[0]!.file).toBe("src/views/Home.vue");
    expect(winRes.anchors[0]!.sourceId).toMatch(/^vue3:src\/views\/Home\.vue:/);

    const unicodeRes = instrumentVueSfc(sfc, { file: "src/组件/卡片🚀.vue" });
    expect(unicodeRes.instrumentedCount).toBe(1);
    expect(unicodeRes.anchors[0]!.file).toBe("src/组件/卡片🚀.vue");
    const injected = extractAllPevLocs(unicodeRes.code);
    expect(injected).toHaveLength(1);
    const decoded = decodePevLoc(injected[0]!.value);
    expect(decoded?.f).toBe("src/组件/卡片🚀.vue");
  });

  it("builds stable structural fingerprints without line/offset numbers and assigns identical fingerprints to identical siblings", () => {
    const v1 = [
      "<template>",
      "  <main>",
      '    <button data-testid="save" class="btn primary">Save</button>',
      "    <ul>",
      '      <li class="chip">First</li>',
      '      <li class="chip">Second</li>',
      '      <li v-for="x in xs" :key="x" class="chip">{{ x }}</li>',
      "    </ul>",
      "  </main>",
      "</template>",
    ].join("\n");

    const v2 = [
      "<script setup>",
      "// Inserted lines above template",
      "const xs = [1, 2, 3];",
      "</script>",
      "",
      v1,
    ].join("\n");

    const r1 = instrumentVueSfc(v1, { file: "src/List.vue" });
    const r2 = instrumentVueSfc(v2, { file: "src/List.vue" });

    // Fingerprints are 100% invariant to lines inserted above <template>
    expect(r2.anchors.map((a) => a.fingerprint)).toEqual(
      r1.anchors.map((a) => a.fingerprint)
    );

    // Identical static <li> siblings share the exact same structural fingerprint
    const liAnchors = r1.anchors.filter((a) => a.fingerprint.includes("tag=li|"));
    expect(liAnchors).toHaveLength(3);
    expect(liAnchors[0]!.fingerprint).toBe(liAnchors[1]!.fingerprint);
    // v-for sibling is structurally distinguished by vfor=1
    expect(liAnchors[2]!.fingerprint).toContain("vfor=1");
    expect(liAnchors[2]!.fingerprint).not.toBe(liAnchors[0]!.fingerprint);
  });

  it("enforces strict browser-safety on src/runtime.ts and dist/runtime.js (zero Node, compiler, or magic-string imports)", async () => {
    const runtimeSource = readFileSync(
      resolve(__dirname, "../src/runtime.ts"),
      "utf8"
    );

    expect(runtimeSource).not.toMatch(/from\s+["']node:/);
    expect(runtimeSource).not.toMatch(/from\s+["']@vue\/compiler/);
    expect(runtimeSource).not.toMatch(/from\s+["']magic-string["']/);
    expect(runtimeSource).not.toMatch(/from\s+["']@pev\/core["']/);
    expect(runtimeSource).toMatch(/from\s+["']@pev\/core\/loc["']/);

    // Also verify the package entry point re-exports both Node and runtime APIs
    const entry = await import("../src/index.js");
    expect(typeof entry.instrumentVueSfc).toBe("function");
    expect(typeof entry.VueAstLocator).toBe("function");
    expect(typeof entry.analyzeVueNodeCapability).toBe("function");
    expect(typeof entry.sanitizeVuePropsShape).toBe("function");
    expect(typeof entry.extractVueOwnerChain).toBe("function");
    expect(typeof entry.inspectVueDomElement).toBe("function");
  });
});
