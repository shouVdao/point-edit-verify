import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Default runtime boot script loader that resolves `@pev/overlay`'s built
 * `dist/boot.js` dynamically without compile-time TypeScript symbol coupling.
 */
export async function loadDefaultOverlayBootScript(): Promise<string> {
  let resolvedUrl: string;
  try {
    resolvedUrl = import.meta.resolve("@pev/overlay");
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Unable to resolve "@pev/overlay" for /boot.js: ${reason}. Build @pev/overlay before requesting /boot.js.`
    );
  }

  const entryPath = fileURLToPath(resolvedUrl);
  const bootScriptPath = path.resolve(path.dirname(entryPath), "boot.js");

  try {
    return await readFile(bootScriptPath, "utf8");
  } catch (error: unknown) {
    const errCode = (error as NodeJS.ErrnoException | null)?.code;
    if (errCode === "ENOENT") {
      throw new Error(
        `Overlay boot script was not found at "${bootScriptPath}". Run "pnpm --filter @pev/overlay build" first.`
      );
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to read overlay boot script at "${bootScriptPath}": ${reason}`
    );
  }
}
