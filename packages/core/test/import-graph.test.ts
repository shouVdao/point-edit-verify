import { describe, expect, it } from "vitest";
import { InMemoryFileSystemPort, StaticImportGraph } from "../src/index.js";

describe("StaticImportGraph (oxc-parser JS/TS/JSX/TSX + Vue SFC)", () => {
  it("resolves static imports, re-exports, extensionless paths, /index.* barrels, and NodeNext .js -> .ts/.tsx", () => {
    const graph = new StaticImportGraph();

    graph.indexFiles({
      "src/App.tsx": [
        'import React from "react";',
        'import { Button } from "./components";',
        'import { formatPrice } from "./utils/money.js";',
        'import "./styles.css";',
        "export const App = () => <Button>{formatPrice(10)}</Button>;",
      ].join("\n"),
      "src/components/index.ts": [
        'export { Button } from "./Button";',
        'export * from "./Badge.js";',
        'export type { CardProps } from "./Card.js";',
      ].join("\n"),
      "src/components/Button.tsx": 'export const Button = () => <button />;',
      "src/components/Badge.tsx": 'export const Badge = () => <span />;',
      "src/components/Card.tsx": [
        'import { Button } from "./Button";',
        "export interface CardProps { title: string }",
        "export const Card = () => <Button />;",
      ].join("\n"),
      "src/utils/money.ts": "export const formatPrice = (n: number) => `$${n}`;",
      "src/styles.css": ".btn { padding: 4px; }",
      "src/pages/Home.tsx": [
        'import { Button } from "../components/Button.js";',
        'import rawCss from "../styles.css?raw";',
        'import { escapeOutside } from "../../../outside";',
        "export const Home = () => <Button data-css={rawCss} />;",
      ].join("\n"),
    });

    // Button.tsx is referenced by barrel index.ts, Card.tsx, and Home.tsx
    const buttonImpact = graph.getReferrers("src/components/Button.tsx");
    expect(buttonImpact).toEqual({
      file: "src/components/Button.tsx",
      referrers: [
        "src/components/Card.tsx",
        "src/components/index.ts",
        "src/pages/Home.tsx",
      ],
      count: 3,
      scannedFiles: 8,
    });

    // NodeNext .js -> .ts and .tsx remapping
    expect(graph.getReferrers("src/utils/money.ts")).toEqual({
      file: "src/utils/money.ts",
      referrers: ["src/App.tsx"],
      count: 1,
      scannedFiles: 8,
    });
    expect(graph.getReferrers("src/components/Badge.tsx").referrers).toEqual([
      "src/components/index.ts",
    ]);
    expect(graph.getReferrers("src/components/Card.tsx").referrers).toEqual([
      "src/components/index.ts",
    ]);

    // Non-JS asset + query-suffix resolution
    expect(graph.getReferrers("src/styles.css").referrers).toEqual([
      "src/App.tsx",
      "src/pages/Home.tsx",
    ]);

    // Directory barrel resolution from App.tsx
    expect(graph.getDependencies("src/App.tsx")).toEqual([
      "src/components/index.ts",
      "src/styles.css",
      "src/utils/money.ts",
    ]);

    // Bare package specifiers and escaping paths do not pollute dependencies
    expect(graph.getDependencies("src/pages/Home.tsx")).toEqual([
      "src/components/Button.tsx",
      "src/styles.css",
    ]);

    // Windows-style and ./ path lookups normalize transparently
    expect(graph.getReferrers(".\\src\\components\\Button.tsx").count).toBe(3);
  });

  it("extracts static imports and re-exports from Vue SFC <script> and <script setup> blocks while ignoring comments and nested templates", () => {
    const graph = new StaticImportGraph();

    const appVue = [
      '<!-- <script>import Ghost from "./Ghost.vue";</script> -->',
      "<template>",
      "  <div>",
      '    <template v-if="ready">',
      '      <p>&lt;script&gt;import Fake from "./Ghost.vue";&lt;/script&gt;</p>',
      "    </template>",
      "  </div>",
      "</template>",
      "",
      '<script lang="ts">',
      'import { theme } from "./theme";',
      'export { formatDate } from "./date.js";',
      "</script>",
      "",
      '<script setup lang="ts">',
      'import Card from "./Card.vue";',
      'import type { Theme } from "./theme";',
      "const current: Theme = theme;",
      "</script>",
      "",
      "<style scoped>",
      ".root { display: block; }",
      "</style>",
    ].join("\n");

    const externalSrcVue = [
      "<template><div /></template>",
      '<script src="./external-logic.ts" lang="ts"></script>',
    ].join("\n");

    graph.indexFiles({
      "src/App.vue": appVue,
      "src/Card.vue": '<template><div /></template><script setup>import "./theme";</script>',
      "src/External.vue": externalSrcVue,
      "src/Ghost.vue": "<template><div /></template>",
      "src/theme.ts": "export type Theme = string; export const theme = 'dark';",
      "src/date.ts": "export const formatDate = () => '2026-12-17';",
      "src/external-logic.ts": "export default {};",
    });

    expect(graph.getDependencies("src/App.vue")).toEqual([
      "src/Card.vue",
      "src/date.ts",
      "src/theme.ts",
    ]);
    expect(graph.getReferrers("src/Ghost.vue").referrers).toEqual([]);
    expect(graph.getReferrers("src/Card.vue").referrers).toEqual(["src/App.vue"]);
    expect(graph.getReferrers("src/theme.ts").referrers).toEqual([
      "src/App.vue",
      "src/Card.vue",
    ]);
    expect(graph.getReferrers("src/date.ts").referrers).toEqual(["src/App.vue"]);
    expect(graph.getReferrers("src/external-logic.ts").referrers).toEqual([
      "src/External.vue",
    ]);
  });

  it("supports indexDirectory, incremental updateFile (including late target creation), and removeFile", async () => {
    const fs = new InMemoryFileSystemPort("/repo", {
      "src/A.ts": 'import { b } from "./B"; export const a = b;',
      "src/B.ts": "export const b = 1;",
    });

    const graph = new StaticImportGraph();
    await graph.indexDirectory(fs, ["src/A.ts", "src/B.ts"]);

    expect(graph.getReferrers("src/B.ts")).toEqual({
      file: "src/B.ts",
      referrers: ["src/A.ts"],
      count: 1,
      scannedFiles: 2,
    });

    // A starts importing C before C exists in the graph
    graph.updateFile("src/A.ts", 'import { c } from "./C"; export const a = c;');
    expect(graph.getReferrers("src/B.ts").referrers).toEqual([]);
    expect(graph.getDependencies("src/A.ts")).toEqual([]);

    // Adding C later resolves A -> C automatically!
    graph.updateFile("src/C.ts", "export const c = 2;");
    expect(graph.getDependencies("src/A.ts")).toEqual(["src/C.ts"]);
    expect(graph.getReferrers("src/C.ts")).toEqual({
      file: "src/C.ts",
      referrers: ["src/A.ts"],
      count: 1,
      scannedFiles: 3,
    });

    // Removing C drops A's dependency on C and decreases scannedFiles
    graph.removeFile("src/C.ts");
    expect(graph.getDependencies("src/A.ts")).toEqual([]);
    expect(graph.getReferrers("src/C.ts")).toEqual({
      file: "src/C.ts",
      referrers: [],
      count: 0,
      scannedFiles: 2,
    });

    // Removing A cleans up everything cleanly
    graph.removeFile("src/A.ts");
    expect(graph.getReferrers("src/B.ts").scannedFiles).toBe(1);
  });
});
