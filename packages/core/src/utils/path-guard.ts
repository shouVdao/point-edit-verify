import path from "node:path";

export class PathEscapeError extends Error {
  readonly code = "PATH_OUT_OF_ROOT" as const;

  constructor(message: string) {
    super(message);
    this.name = "PathEscapeError";
  }
}

/**
 * Resolves a project-relative or absolute path and enforces strict containment
 * inside projectRoot. Returns a normalized POSIX project-relative path.
 */
export function normalizeAndContainPath(
  projectRoot: string,
  targetPath: string
): string {
  if (!targetPath || targetPath.includes("\0")) {
    throw new PathEscapeError("Path is empty or contains null bytes.");
  }

  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  const posixRelative = relative.split(path.sep).join("/");

  if (
    relative === "" ||
    relative === "." ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    posixRelative === ".." ||
    posixRelative.startsWith("../") ||
    posixRelative.startsWith("/") ||
    path.isAbsolute(relative)
  ) {
    throw new PathEscapeError(
      `Path "${targetPath}" escapes project root "${resolvedRoot}".`
    );
  }

  return posixRelative;
}
