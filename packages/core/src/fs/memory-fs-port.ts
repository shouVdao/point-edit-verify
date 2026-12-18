import type { FileSystemPort } from "@pev/protocol";
import { normalizeAndContainPath } from "../utils/path-guard.js";

/**
 * Deterministic in-memory FileSystemPort for unit tests and offline fixture suites.
 */
export class InMemoryFileSystemPort implements FileSystemPort {
  private readonly files = new Map<string, string>();
  private readonly mtimes = new Map<string, number>();
  private readonly nowMs: () => number;
  private failNextWrite = false;

  constructor(
    readonly projectRoot = "/project",
    initialFiles: Record<string, string> = {},
    options: { nowMs?: () => number } = {}
  ) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    const initTime = this.nowMs();
    for (const [filePath, content] of Object.entries(initialFiles)) {
      const normalized = this.normalizeProjectPath(filePath);
      this.files.set(normalized, content);
      this.mtimes.set(normalized, initTime);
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

  async getFileMtimeMs(relativePath: string): Promise<number | null> {
    const normalized = this.normalizeProjectPath(relativePath);
    if (!this.files.has(normalized)) {
      return null;
    }
    return this.mtimes.get(normalized) ?? null;
  }

  async writeFileAtomic(relativePath: string, content: string): Promise<void> {
    const normalized = this.normalizeProjectPath(relativePath);
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error(`Simulated atomic write failure on "${normalized}"`);
    }
    this.files.set(normalized, content);
    this.mtimes.set(normalized, this.nowMs());
  }

  /** Test helper to simulate an external editor writing directly to disk. */
  setFileDirectly(relativePath: string, content: string, mtimeMs?: number): void {
    const normalized = this.normalizeProjectPath(relativePath);
    this.files.set(normalized, content);
    this.mtimes.set(normalized, mtimeMs ?? this.nowMs());
  }

  /** Test helper to deterministically set or tamper a file's mtimeMs in memory. */
  setFileMtimeMs(relativePath: string, mtimeMs: number): void {
    const normalized = this.normalizeProjectPath(relativePath);
    if (!this.files.has(normalized)) {
      throw new Error(`ENOENT: no such file "${normalized}"`);
    }
    this.mtimes.set(normalized, mtimeMs);
  }

  /** Test helper to inject a write failure for crash-recovery testing. */
  injectNextWriteFailure(): void {
    this.failNextWrite = true;
  }
}
