import type { FileSystemPort } from "@pev/protocol";
import { normalizeAndContainPath } from "../utils/path-guard.js";

/**
 * Deterministic in-memory FileSystemPort for unit tests and offline fixture suites.
 */
export class InMemoryFileSystemPort implements FileSystemPort {
  private readonly files = new Map<string, string>();
  private failNextWrite = false;

  constructor(
    readonly projectRoot = "/project",
    initialFiles: Record<string, string> = {}
  ) {
    for (const [filePath, content] of Object.entries(initialFiles)) {
      const normalized = this.normalizeProjectPath(filePath);
      this.files.set(normalized, content);
    }
  }

  normalizeProjectPath(filePath: string): string {
    return normalizeAndContainPath(this.projectRoot, filePath);
  }

  async exists(relativePath: string): Promise<boolean> {
    const normalized = this.normalizeProjectPath(relativePath);
    return this.files.has(normalized);
  }

  async readFile(relativePath: string): Promise<string> {
    const normalized = this.normalizeProjectPath(relativePath);
    const content = this.files.get(normalized);
    if (content === undefined) {
      throw new Error(`ENOENT: no such file "${normalized}"`);
    }
    return content;
  }

  async writeFileAtomic(relativePath: string, content: string): Promise<void> {
    const normalized = this.normalizeProjectPath(relativePath);
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error(`Simulated atomic write failure on "${normalized}"`);
    }
    this.files.set(normalized, content);
  }

  /** Test helper to simulate an external editor writing directly to disk. */
  setFileDirectly(relativePath: string, content: string): void {
    const normalized = this.normalizeProjectPath(relativePath);
    this.files.set(normalized, content);
  }

  /** Test helper to inject a write failure for crash-recovery testing. */
  injectNextWriteFailure(): void {
    this.failNextWrite = true;
  }
}
