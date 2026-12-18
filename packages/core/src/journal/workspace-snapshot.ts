import type { FileSystemPort, L2SnapshotWarning } from "@pev/protocol";

export interface L2SnapshotDiff {
  modified: string[];
  deleted: string[];
  unchanged: string[];
}

export type L2RestoreResult =
  | {
      ok: true;
      restoredFiles: string[];
      warning: string;
    }
  | {
      ok: false;
      code: "NOT_FOUND" | "RISK_ACKNOWLEDGEMENT_REQUIRED";
      message: string;
    };

const DEFAULT_RESTORE_WARNING =
  "L2 workspace snapshot warning: Restoring this snapshot overwrites captured files with their pre-snapshot contents and may revert concurrent edits made outside Point. Edit. Verify. (for example in your IDE). L2 snapshots cannot isolate or attribute multi-author edits.";

interface StoredSnapshot {
  snapshotId: string;
  createdAt: string;
  files: Map<string, string>;
  restoreWarning: string;
}

/**
 * L2 workspace snapshot manager for non-isolated external agent runs.
 * Explicitly warns and requires acknowledgement before restoring because L2
 * snapshots in a shared directory may revert concurrent external IDE edits.
 */
export class L2WorkspaceSnapshotManager {
  private readonly snapshots = new Map<string, StoredSnapshot>();
  private readonly now: () => string;

  constructor(options?: { now?: () => string }) {
    this.now = options?.now ?? (() => new Date().toISOString());
  }

  async capture(
    snapshotId: string,
    files: string[],
    fs: FileSystemPort
  ): Promise<L2SnapshotWarning> {
    const captured = new Map<string, string>();
    const normalizedUnique = Array.from(
      new Set(files.map((file) => fs.normalizeProjectPath(file)))
    ).sort();

    for (const normalized of normalizedUnique) {
      const content = await fs.readFile(normalized);
      captured.set(normalized, content);
    }

    const stored: StoredSnapshot = {
      snapshotId,
      createdAt: this.now(),
      files: captured,
      restoreWarning: DEFAULT_RESTORE_WARNING,
    };
    this.snapshots.set(snapshotId, stored);

    return this.toWarning(stored);
  }

  get(snapshotId: string): L2SnapshotWarning | undefined {
    const stored = this.snapshots.get(snapshotId);
    return stored ? this.toWarning(stored) : undefined;
  }

  async diff(
    snapshotId: string,
    fs: FileSystemPort
  ): Promise<L2SnapshotDiff> {
    const stored = this.snapshots.get(snapshotId);
    if (!stored) {
      throw new Error(`L2 snapshot "${snapshotId}" not found.`);
    }

    const modified: string[] = [];
    const deleted: string[] = [];
    const unchanged: string[] = [];

    const sortedFiles = Array.from(stored.files.keys()).sort();
    for (const file of sortedFiles) {
      const capturedContent = stored.files.get(file)!;
      if (!(await fs.exists(file))) {
        deleted.push(file);
        continue;
      }
      const currentContent = await fs.readFile(file);
      if (currentContent === capturedContent) {
        unchanged.push(file);
      } else {
        modified.push(file);
      }
    }

    return { modified, deleted, unchanged };
  }

  async restore(
    snapshotId: string,
    fs: FileSystemPort,
    options: { acknowledgeOverwriteRisk: boolean }
  ): Promise<L2RestoreResult> {
    const stored = this.snapshots.get(snapshotId);
    if (!stored) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `L2 snapshot "${snapshotId}" was not found.`,
      };
    }

    if (!options.acknowledgeOverwriteRisk) {
      return {
        ok: false,
        code: "RISK_ACKNOWLEDGEMENT_REQUIRED",
        message: stored.restoreWarning,
      };
    }

    const restoredFiles = Array.from(stored.files.keys()).sort();
    for (const file of restoredFiles) {
      await fs.writeFileAtomic(file, stored.files.get(file)!);
    }

    return {
      ok: true,
      restoredFiles,
      warning: stored.restoreWarning,
    };
  }

  private toWarning(stored: StoredSnapshot): L2SnapshotWarning {
    const filesObj: Record<string, string> = {};
    for (const [file, content] of stored.files.entries()) {
      filesObj[file] = content;
    }
    return {
      level: "L2",
      snapshotId: stored.snapshotId,
      createdAt: stored.createdAt,
      files: filesObj,
      restoreWarning: stored.restoreWarning,
    };
  }
}
