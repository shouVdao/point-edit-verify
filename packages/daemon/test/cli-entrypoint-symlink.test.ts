import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { isDirectCliInvocation } from "../src/cli.js";

const DAEMON_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(DAEMON_ROOT, "dist");
const DIST_CLI_PATH = path.join(DIST_DIR, "cli.js");

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function tryCreateFileSymlink(targetPath: string, linkPath: string): boolean {
  try {
    symlinkSync(targetPath, linkPath, "file");
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      return false;
    }
    throw error;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("isDirectCliInvocation (symlink-safe CLI entrypoint detection)", () => {
  it("matches direct absolute paths and relative paths", () => {
    const tmp = createTempDir("pev-cli-direct-");
    const targetFile = path.join(tmp, "cli.js");
    writeFileSync(targetFile, "// stub\n", "utf8");
    const moduleUrl = pathToFileURL(targetFile).href;

    expect(isDirectCliInvocation(targetFile, moduleUrl)).toBe(true);
    expect(
      isDirectCliInvocation("./cli.js", moduleUrl, { cwd: tmp })
    ).toBe(true);

    const relativeFromProcessCwd = path.relative(process.cwd(), targetFile);
    expect(isDirectCliInvocation(relativeFromProcessCwd, moduleUrl)).toBe(true);
  });

  it("matches when argv1 resolves through a directory junction/symlink or file symlink", () => {
    const tmp = createTempDir("pev-cli-link-");
    const realDir = path.join(tmp, "real-dist");
    mkdirSync(realDir, { recursive: true });
    const targetFile = path.join(realDir, "cli.js");
    writeFileSync(targetFile, "// stub\n", "utf8");
    const moduleUrl = pathToFileURL(targetFile).href;

    const dirLink = path.join(tmp, "dist-link");
    symlinkSync(realDir, dirLink, process.platform === "win32" ? "junction" : "dir");
    const linkedCliViaDir = path.join(dirLink, "cli.js");

    expect(isDirectCliInvocation(linkedCliViaDir, moduleUrl)).toBe(true);
    expect(
      isDirectCliInvocation("./dist-link/cli.js", moduleUrl, { cwd: tmp })
    ).toBe(true);
    // Also handles --preserve-symlinks-main where moduleUrl points through the link
    expect(
      isDirectCliInvocation(targetFile, pathToFileURL(linkedCliViaDir).href)
    ).toBe(true);

    const fileLink = path.join(tmp, "pev");
    if (tryCreateFileSymlink(targetFile, fileLink)) {
      expect(isDirectCliInvocation(fileLink, moduleUrl)).toBe(true);
    } else {
      // Windows without Developer Mode/admin cannot create file symlinks:
      // verify direct extensionless file-symlink resolution via realpath injection.
      const fakeSymlinkPath = path.join(tmp, "node_modules", ".bin", "pev");
      const mockRealpath = (p: string): string => {
        if (path.resolve(p) === path.resolve(fakeSymlinkPath)) {
          return targetFile;
        }
        return path.resolve(p);
      };
      expect(
        isDirectCliInvocation(fakeSymlinkPath, moduleUrl, {
          realpath: mockRealpath,
        })
      ).toBe(true);
    }
  });

  it("handles Windows case-insensitive paths (including drive-letter casing) while keeping POSIX case-sensitive", () => {
    const tmp = createTempDir("pev-cli-case-");
    const missingRealLike = path.join(tmp, "nonexistent", "cli.js");
    const missingUpperName = path.join(tmp, "nonexistent", "Cli.js");
    const moduleUrl = pathToFileURL(missingRealLike).href;

    // realpathSync falls back to path.resolve for non-existent paths:
    expect(
      isDirectCliInvocation(missingUpperName, moduleUrl, { platform: "win32" })
    ).toBe(true);
    expect(
      isDirectCliInvocation(missingUpperName, moduleUrl, { platform: "linux" })
    ).toBe(false);

    if (process.platform === "win32") {
      const targetFile = path.join(tmp, "cli.js");
      writeFileSync(targetFile, "// stub\n", "utf8");
      const realModuleUrl = pathToFileURL(targetFile).href;
      const swappedDrive = targetFile.replace(/^([A-Za-z]):/, (_, drive: string) =>
        `${drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()}:`
      );
      expect(swappedDrive).not.toBe(targetFile);
      expect(isDirectCliInvocation(swappedDrive, realModuleUrl)).toBe(true);
      // Even if realpath fails and falls back to path.resolve, drive casing matches on win32
      expect(
        isDirectCliInvocation(swappedDrive, realModuleUrl, {
          realpath: () => {
            throw new Error("ENOENT");
          },
        })
      ).toBe(true);
    }
  });

  it("returns false for undefined/empty argv1, invalid moduleUrl, unrelated files, and broken symlinks", () => {
    const tmp = createTempDir("pev-cli-neg-");
    const targetFile = path.join(tmp, "cli.js");
    const otherFile = path.join(tmp, "other.js");
    writeFileSync(targetFile, "// cli\n", "utf8");
    writeFileSync(otherFile, "// other\n", "utf8");
    const moduleUrl = pathToFileURL(targetFile).href;

    expect(isDirectCliInvocation(undefined, moduleUrl)).toBe(false);
    expect(isDirectCliInvocation("", moduleUrl)).toBe(false);
    expect(isDirectCliInvocation(targetFile, "not-a-file-url")).toBe(false);
    expect(isDirectCliInvocation(otherFile, moduleUrl)).toBe(false);
    expect(
      isDirectCliInvocation(path.join(tmp, "does-not-exist.js"), moduleUrl)
    ).toBe(false);

    // Symlink pointing to an unrelated file must still return false
    const otherDir = path.join(tmp, "other-dir");
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(path.join(otherDir, "cli.js"), "// different cli\n", "utf8");
    const otherLink = path.join(tmp, "other-link");
    symlinkSync(
      otherDir,
      otherLink,
      process.platform === "win32" ? "junction" : "dir"
    );
    expect(isDirectCliInvocation(path.join(otherLink, "cli.js"), moduleUrl)).toBe(
      false
    );
  });
});

describe("pev CLI subprocess entrypoint via symlink/junction", () => {
  it("executes CLI and prints usage when invoked through a directory junction/symlink", () => {
    expect(
      existsSync(DIST_CLI_PATH),
      `Expected built CLI at ${DIST_CLI_PATH}; run @pev/daemon build first.`
    ).toBe(true);

    const tmp = createTempDir("pev-cli-subproc-");
    const linkDir = path.join(tmp, "dist-link");
    symlinkSync(
      DIST_DIR,
      linkDir,
      process.platform === "win32" ? "junction" : "dir"
    );

    const linkedCliPath = path.join(linkDir, "cli.js");
    const result = spawnSync(process.execPath, [linkedCliPath, "--help"], {
      encoding: "utf8",
      shell: false,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("pev dev");
    expect(result.stdout).toContain("Usage:");

    // Also verify relative invocation through the junction/symlink
    const relativeResult = spawnSync(
      process.execPath,
      [path.join(".", "dist-link", "cli.js"), "--help"],
      {
        cwd: tmp,
        encoding: "utf8",
        shell: false,
      }
    );
    expect(relativeResult.error).toBeUndefined();
    expect(relativeResult.status).toBe(0);
    expect(relativeResult.stderr).toBe("");
    expect(relativeResult.stdout).toContain("pev dev");

    // When file symlinks are permitted (POSIX, or Windows with Developer Mode),
    // also verify direct extensionless bin symlink (like node_modules/.bin/pev).
    const directBinLink = path.join(tmp, "pev");
    if (tryCreateFileSymlink(DIST_CLI_PATH, directBinLink)) {
      const binResult = spawnSync(process.execPath, [directBinLink, "--help"], {
        encoding: "utf8",
        shell: false,
      });
      expect(binResult.error).toBeUndefined();
      expect(binResult.status).toBe(0);
      expect(binResult.stderr).toBe("");
      expect(binResult.stdout).toContain("pev dev");
    }
  });

  it("does not auto-execute CLI when dist/cli.js is imported as a library module", () => {
    expect(existsSync(DIST_CLI_PATH)).toBe(true);

    const cliModuleUrl = pathToFileURL(DIST_CLI_PATH).href;
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { parseCliArgs } from ${JSON.stringify(cliModuleUrl)}; if (typeof parseCliArgs !== "function") process.exit(2);`,
      ],
      {
        encoding: "utf8",
        shell: false,
      }
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });
});
