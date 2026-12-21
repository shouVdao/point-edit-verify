import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  stat,
  symlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

export const EXAMPLE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);

async function linkExampleNodeModules(
  sourceDir: string,
  destDir: string
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    if (entry.name === ".bin" || entry.name.startsWith(".vite")) continue;
    const sourcePath = path.join(sourceDir, entry.name);
    if (entry.name.startsWith("@")) {
      const destScope = path.join(destDir, entry.name);
      await mkdir(destScope, { recursive: true });
      for (const scoped of await readdir(sourcePath, { withFileTypes: true })) {
        const scopedPath = path.join(sourcePath, scoped.name);
        if (!(await stat(scopedPath)).isDirectory()) continue;
        await symlink(
          await realpath(scopedPath),
          path.join(destScope, scoped.name),
          process.platform === "win32" ? "junction" : "dir"
        );
      }
      continue;
    }
    if (!(await stat(sourcePath)).isDirectory()) continue;
    await symlink(
      await realpath(sourcePath),
      path.join(destDir, entry.name),
      process.platform === "win32" ? "junction" : "dir"
    );
  }
}

/**
 * Clones the checkout probe into an isolated temp project and links the
 * example's installed dependencies so Vite + React can run from that folder.
 */
export async function cloneFullstackWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pev-real-browser-"));
  for (const sub of [".agent", "contracts", "server", "src", "test"]) {
    await cp(path.join(EXAMPLE_ROOT, sub), path.join(dir, sub), {
      recursive: true,
    });
  }
  for (const file of ["index.html", "package.json", "tsconfig.json"]) {
    await cp(path.join(EXAMPLE_ROOT, file), path.join(dir, file));
  }
  await linkExampleNodeModules(
    path.join(EXAMPLE_ROOT, "node_modules"),
    path.join(dir, "node_modules")
  );
  return dir;
}

/**
 * Resolves a locally installed Chromium-compatible browser. The E2E uses the
 * system/branded browser through `playwright-core` (no bundled download needed).
 */
export function resolveBrowserExecutable(): string {
  const configured = process.env.PEV_BROWSER_EXECUTABLE;
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    configured,
    localAppData
      ? path.join(localAppData, "Google/Chrome/Application/chrome.exe")
      : undefined,
    localAppData
      ? path.join(localAppData, "Microsoft/Edge/Application/msedge.exe")
      : undefined,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  try {
    const playwrightBundled = chromium.executablePath();
    if (playwrightBundled && existsSync(playwrightBundled)) {
      return playwrightBundled;
    }
  } catch {
    // Fall through to actionable error below.
  }

  throw new Error(
    "M1.2-6 real-browser E2E requires Chrome, Chromium, or Edge. " +
      "Install one or set PEV_BROWSER_EXECUTABLE to its executable path."
  );
}
