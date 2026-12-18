import { randomBytes } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { FileSystemPort } from "@pev/protocol";
import { normalizeAndContainPath, PathEscapeError } from "../utils/path-guard.js";

function isContainedRealPath(
  realRoot: string,
  realCandidate: string,
  allowEqual: boolean
): boolean {
  const rel = path.relative(realRoot, realCandidate);
  if (rel === "" || rel === ".") {
    return allowEqual;
  }
  const posixRel = rel.split(path.sep).join("/");
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    posixRel === ".." ||
    posixRel.startsWith("../") ||
    posixRel.startsWith("/") ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

/**
 * Local disk FileSystemPort with strict projectRoot path containment
 * (both lexical and realpath/symlink enforcement) and sibling temp-file +
 * rename atomic writes.
 */
export class NodeFileSystemPort implements FileSystemPort {
  readonly projectRoot: string;

  constructor(projectRoot: string) {
    this.projectRoot = path.resolve(projectRoot);
  }

  normalizeProjectPath(filePath: string): string {
    return normalizeAndContainPath(this.projectRoot, filePath);
  }

  private toAbsolute(relativePath: string): string {
    const normalized = this.normalizeProjectPath(relativePath);
    return path.resolve(this.projectRoot, normalized);
  }

  private async resolveRealRoot(): Promise<string> {
    try {
      return await realpath(this.projectRoot);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        let current = this.projectRoot;
        const tail: string[] = [];
        while (true) {
          const parent = path.dirname(current);
          if (parent === current) {
            return this.projectRoot;
          }
          tail.unshift(path.basename(current));
          current = parent;
          try {
            const ancestorReal = await realpath(current);
            return path.join(ancestorReal, ...tail);
          } catch (ancestorErr) {
            const ancestorCode = (ancestorErr as NodeJS.ErrnoException).code;
            if (ancestorCode !== "ENOENT") {
              throw ancestorErr;
            }
          }
        }
      }
      throw err;
    }
  }

  private async assertRealPathContained(
    absTarget: string,
    originalPath: string
  ): Promise<void> {
    const realRoot = await this.resolveRealRoot();

    // 1. Check the target path itself when it exists (including dangling symlinks via lstat).
    try {
      const targetStat = await lstat(absTarget);
      if (targetStat.isSymbolicLink()) {
        throw new PathEscapeError(
          `Path "${originalPath}" is a symbolic link and cannot be accessed.`
        );
      }
      const realTarget = await realpath(absTarget);
      if (!isContainedRealPath(realRoot, realTarget, false)) {
        throw new PathEscapeError(
          `Resolved path for "${originalPath}" escapes project root "${realRoot}".`
        );
      }
    } catch (err) {
      if (err instanceof PathEscapeError) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new PathEscapeError(
          `Path "${originalPath}" contains a symbolic link loop.`
        );
      }
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw err;
      }
    }

    // 2. Walk up ancestor directories to projectRoot and verify every existing
    //    ancestor resolves inside realRoot (allowing equal to realRoot for root-level files).
    let current = path.dirname(absTarget);
    while (true) {
      const isProjectRoot = current === this.projectRoot;
      try {
        await lstat(current);
        let ancestorReal: string;
        try {
          ancestorReal = await realpath(current);
        } catch (realErr) {
          const realCode = (realErr as NodeJS.ErrnoException).code;
          if (
            realCode === "ENOENT" ||
            realCode === "ENOTDIR" ||
            realCode === "ELOOP"
          ) {
            throw new PathEscapeError(
              `Ancestor of "${originalPath}" contains a dangling or circular symbolic link.`
            );
          }
          throw realErr;
        }

        if (!isContainedRealPath(realRoot, ancestorReal, true)) {
          throw new PathEscapeError(
            `Ancestor of "${originalPath}" resolves outside project root "${realRoot}".`
          );
        }
      } catch (err) {
        if (err instanceof PathEscapeError) {
          throw err;
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ELOOP") {
          throw new PathEscapeError(
            `Ancestor of "${originalPath}" contains a symbolic link loop.`
          );
        }
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw err;
        }
      }

      if (isProjectRoot) {
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }

  async exists(relativePath: string): Promise<boolean> {
    const absPath = this.toAbsolute(relativePath);
    await this.assertRealPathContained(absPath, relativePath);
    try {
      await access(absPath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return false;
      }
      throw err;
    }
  }

  async readFile(relativePath: string): Promise<string> {
    const absPath = this.toAbsolute(relativePath);
    await this.assertRealPathContained(absPath, relativePath);
    return readFile(absPath, "utf8");
  }

  async getFileMtimeMs(relativePath: string): Promise<number | null> {
    const absPath = this.toAbsolute(relativePath);
    await this.assertRealPathContained(absPath, relativePath);
    try {
      const info = await stat(absPath);
      return info.isFile() ? info.mtimeMs : null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return null;
      }
      throw err;
    }
  }

  async writeFileAtomic(relativePath: string, content: string): Promise<void> {
    const absPath = this.toAbsolute(relativePath);
    await this.assertRealPathContained(absPath, relativePath);
    const dir = path.dirname(absPath);
    await mkdir(dir, { recursive: true });
    await this.assertRealPathContained(absPath, relativePath);

    const tmpPath = path.join(
      dir,
      `.${path.basename(absPath)}.pev-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`
    );

    try {
      await writeFile(tmpPath, content, "utf8");
      await rename(tmpPath, absPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }
}
