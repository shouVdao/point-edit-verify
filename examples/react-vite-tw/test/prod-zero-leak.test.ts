import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterEach, describe, expect, it } from "vitest";

const FORBIDDEN_PROD_PATTERNS: readonly string[] = [
  "data-pev-loc",
  "data-pev-",
  "/__pev",
  "hmr-bridge",
  "pev-overlay-root",
  "pev-crash-rescue",
];

async function walkFilesRecursive(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFilesRecursive(absPath)));
    } else if (entry.isFile()) {
      files.push(absPath);
    }
  }
  return files.sort();
}

describe("Production build zero-leak scan (real vite.build with pevVitePlugin)", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      }
    }
  });

  it("emits non-empty HTML, JS, and Tailwind CSS bundles with ZERO Point. Edit. Verify. development traces", async () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const exampleRoot = path.resolve(testDir, "..");
    const tempOutDir = await mkdtemp(
      path.join(os.tmpdir(), "pev-prod-zero-leak-")
    );
    tempDirs.push(tempOutDir);

    await build({
      root: exampleRoot,
      configFile: path.join(exampleRoot, "vite.config.ts"),
      logLevel: "silent",
      build: {
        outDir: tempOutDir,
        emptyOutDir: true,
      },
    });

    const emittedFiles = await walkFilesRecursive(tempOutDir);
    expect(emittedFiles.length).toBeGreaterThanOrEqual(3);

    const htmlFiles = emittedFiles.filter((file) => file.endsWith(".html"));
    const jsFiles = emittedFiles.filter((file) => file.endsWith(".js"));
    const cssFiles = emittedFiles.filter((file) => file.endsWith(".css"));

    expect(htmlFiles.length).toBeGreaterThanOrEqual(1);
    expect(jsFiles.length).toBeGreaterThanOrEqual(1);
    expect(cssFiles.length).toBeGreaterThanOrEqual(1);

    const indexHtmlPath = path.join(tempOutDir, "index.html");
    const indexHtml = await readFile(indexHtmlPath, "utf8");
    expect(indexHtml.length).toBeGreaterThan(0);
    expect(indexHtml).toContain(
      "Point. Edit. Verify. v0.1 Probe App — React + Vite + Tailwind"
    );

    for (const filePath of emittedFiles) {
      const content = await readFile(filePath, "utf8");
      expect(content.length).toBeGreaterThan(0);

      for (const forbidden of FORBIDDEN_PROD_PATTERNS) {
        expect(
          content,
          `Production artifact "${path.relative(tempOutDir, filePath)}" leaked forbidden pattern "${forbidden}"`
        ).not.toContain(forbidden);
      }
    }
  });
});
