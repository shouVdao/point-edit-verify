import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(scriptDir, "..");
const entryPoint = resolve(pkgRoot, "src", "boot-entry.ts");
const outFile = resolve(pkgRoot, "dist", "boot.js");

await esbuild.build({
  entryPoints: [entryPoint],
  outfile: outFile,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  sourcemap: false,
  logLevel: "info",
  define: {
    "process.env.NODE_ENV": '"development"',
  },
});

// Sanity guard: ensure browser bundle contains zero Node built-in imports
const bundled = await readFile(outFile, "utf8");
if (/\bnode:[a-z0-9_/-]+/i.test(bundled)) {
  throw new Error(
    `Browser bundle ${outFile} unexpectedly contains a node: built-in reference.`
  );
}
