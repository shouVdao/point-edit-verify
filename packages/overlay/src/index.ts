import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BOOT_SCRIPT_FILENAME = "boot.js";

/**
 * Resolves the absolute filesystem path to the self-contained browser bundle
 * `dist/boot.js` relative to this module's `import.meta.url`.
 */
export function getBootScriptPath(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  if (basename(currentDir) === "src") {
    return resolve(currentDir, "..", "dist", BOOT_SCRIPT_FILENAME);
  }
  return resolve(currentDir, BOOT_SCRIPT_FILENAME);
}

/**
 * Reads the compiled self-contained browser boot script (`dist/boot.js`)
 * served by `@pev/daemon` at `/__pev/boot.js`.
 */
export async function readBootScript(): Promise<string> {
  return readFile(getBootScriptPath(), "utf8");
}

export * from "./api-client.js";
export * from "./approx-preview.js";
export * from "./crash-rescue.js";
export * from "./external-session-observer.js";
export * from "./inspector.js";
export * from "./runtime-observer.js";
export * from "./overlay-app.js";
