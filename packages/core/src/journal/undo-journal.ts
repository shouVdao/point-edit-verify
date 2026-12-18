import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TransactionJournalEntry } from "@pev/protocol";

export interface JournalStore {
  save(entry: TransactionJournalEntry): Promise<void>;
  get(changeId: string): Promise<TransactionJournalEntry | undefined>;
  list(): Promise<TransactionJournalEntry[]>;
}

export class InMemoryJournalStore implements JournalStore {
  private readonly entries = new Map<string, TransactionJournalEntry>();

  async save(entry: TransactionJournalEntry): Promise<void> {
    this.entries.set(entry.changeId, structuredClone(entry));
  }

  async get(changeId: string): Promise<TransactionJournalEntry | undefined> {
    const found = this.entries.get(changeId);
    return found ? structuredClone(found) : undefined;
  }

  async list(): Promise<TransactionJournalEntry[]> {
    return Array.from(this.entries.values(), (entry) => structuredClone(entry));
  }
}

const SAFE_CHANGE_ID = /^[A-Za-z0-9._-]+$/;

/**
 * Local file-backed L1 undo journal stored under <journalDir>/<changeId>.json.
 * Uses temp file (0600) + rename so individual journal records are never partially written.
 */
export class FileJournalStore implements JournalStore {
  constructor(private readonly journalDir: string) {}

  private entryPath(changeId: string): string {
    if (
      !SAFE_CHANGE_ID.test(changeId) ||
      changeId === "." ||
      changeId === ".."
    ) {
      throw new Error(`Invalid changeId for journal storage: "${changeId}"`);
    }
    return path.join(this.journalDir, `${changeId}.json`);
  }

  async save(entry: TransactionJournalEntry): Promise<void> {
    const target = this.entryPath(entry.changeId);
    await mkdir(this.journalDir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(entry, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async get(changeId: string): Promise<TransactionJournalEntry | undefined> {
    try {
      const raw = await readFile(this.entryPath(changeId), "utf8");
      return JSON.parse(raw) as TransactionJournalEntry;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw err;
    }
  }

  async list(): Promise<TransactionJournalEntry[]> {
    try {
      const files = await readdir(this.journalDir);
      const entries: TransactionJournalEntry[] = [];
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        const raw = await readFile(path.join(this.journalDir, file), "utf8");
        entries.push(JSON.parse(raw) as TransactionJournalEntry);
      }
      return entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }
  }
}
