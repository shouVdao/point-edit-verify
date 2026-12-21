import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  ".."
);

describe("P1-D release verification script coverage", () => {
  it("verifies React, Vue 3, and pure-backend headless standalone paths without packageExtensions", () => {
    const verifyScript = readFileSync(
      path.join(REPO_ROOT, "scripts/verify-release-install.mjs"),
      "utf8"
    );
    const packScript = readFileSync(
      path.join(REPO_ROOT, "scripts/pack-release.mjs"),
      "utf8"
    );

    // 9 publishable packages & tarball hygiene rules
    expect(packScript).toContain("@pev/protocol");
    expect(packScript).toContain("@pev/agent-runner");
    expect(packScript).toContain("workspace:");
    expect(packScript).toContain("\\.tsbuildinfo$");

    // Must not use packageExtensions hack in external install verification
    expect(verifyScript).not.toMatch(/packageExtensions\s*:/);

    // Must cover all 3 standalone paths: React, Vue 3, and pure-backend headless (without Vite)
    expect(verifyScript).toContain("@vitejs/plugin-react");
    expect(verifyScript).toContain("@vitejs/plugin-vue");
    expect(verifyScript).toContain("src/App.vue");
    expect(verifyScript).toContain("verifyPureBackendHeadlessProject");
  });
});
