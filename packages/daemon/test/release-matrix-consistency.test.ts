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

const PUBLISHABLE_PACKAGE_DIRS = [
  "packages/protocol",
  "packages/core",
  "packages/adapters/react",
  "packages/adapters/vue",
  "packages/overlay",
  "packages/vite",
  "packages/daemon",
  "packages/integrations/mcp",
  "packages/integrations/agent-runner",
];

function readRepoText(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function parseMinMajorMinor(range: string): { major: number; minor: number } | null {
  const m = />=\s*(\d+)\.(\d+)/.exec(range);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]) };
}

describe("P1-C unified Node / pnpm support matrix", () => {
  it("aligns root package.json engines.node with pnpm@11.x (>=22.13.0) and all 9 publishable packages", () => {
    const rootPkg = JSON.parse(readRepoText("package.json")) as {
      packageManager?: string;
      engines?: { node?: string; pnpm?: string };
    };

    expect(rootPkg.packageManager).toMatch(/^pnpm@11\./);
    const rootNodeRange = rootPkg.engines?.node ?? "";
    const min = parseMinMajorMinor(rootNodeRange);
    expect(min).not.toBeNull();
    // pnpm 11.x requires Node >= 22.13; root engines.node must not falsely claim Node 20
    expect(min!.major * 100 + min!.minor).toBeGreaterThanOrEqual(2213);

    for (const dir of PUBLISHABLE_PACKAGE_DIRS) {
      const pkg = JSON.parse(readRepoText(`${dir}/package.json`)) as {
        name: string;
        engines?: { node?: string };
      };
      expect(pkg.engines?.node, `${pkg.name} engines.node`).toBe(rootNodeRange);
    }
  });

  it("ensures CI and Release workflows never pair Node 20 with pnpm 11 and run frozen-lockfile on Node 22", () => {
    const ciYml = readRepoText(".github/workflows/ci.yml");
    const releaseYml = readRepoText(".github/workflows/release.yml");

    // Must not combine Node 20 matrix entry with pnpm@11
    expect(ciYml).not.toMatch(/^\s*node:\s*20\b/m);
    expect(ciYml).toMatch(/^\s*node:\s*22\b/m);
    expect(ciYml).toContain("pnpm install --frozen-lockfile");

    expect(releaseYml).toMatch(/node-version:\s*22\b/);
    expect(releaseYml).toContain("pnpm install --frozen-lockfile");
  });

  it("keeps pack-release manifest nodeEngine and user-facing docs aligned on Node >= 22.13.0", () => {
    const packScript = readRepoText("scripts/pack-release.mjs");
    expect(packScript).toContain('nodeEngine: ">=22.13.0"');

    const installDoc = readRepoText("docs/installation-and-release-v0.2.0.md");
    expect(installDoc).toContain("22.13");
    expect(installDoc).not.toMatch(/Node\.js\s*`?>=\s*20\.0\.0/);

    const readme = readRepoText("README.md");
    expect(readme).toContain("22.13");
    expect(readme).not.toMatch(/Node\.js\s*`?>=\s*20\.0\.0/);

    const agentsMd = readRepoText("AGENTS.md");
    expect(agentsMd).toContain("22.13");
    expect(agentsMd).not.toMatch(/Node\.js\s*`?>=\s*20\.0\.0/);

    const changelog = readRepoText("CHANGELOG.md");
    expect(changelog).not.toContain("Ubuntu Node 20/22");
  });
});
