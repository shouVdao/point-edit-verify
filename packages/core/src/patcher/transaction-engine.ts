import MagicString from "magic-string";
import type {
  ApplyPlanResult,
  EditPlan,
  FileSystemPort,
  SyntaxValidatorPort,
  TransactionJournalEntry,
  UndoResult,
} from "@pev/protocol";
import type { JournalStore } from "../journal/undo-journal.js";
import { sha256 } from "../utils/hash.js";
import { PathEscapeError } from "../utils/path-guard.js";

export interface TransactionEngineDeps {
  fs: FileSystemPort;
  journal: JournalStore;
  syntaxValidator: SyntaxValidatorPort;
  now?: () => string;
}

/**
 * Executes deterministic, verifiable L1 edit transactions with before-image journaling
 * and optimistic post-image conflict detection on undo.
 */
export class EditTransactionEngine {
  private readonly now: () => string;

  constructor(private readonly deps: TransactionEngineDeps) {
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async apply(plan: EditPlan): Promise<ApplyPlanResult> {
    const { fs, journal, syntaxValidator } = this.deps;

    let normalizedFile: string;
    try {
      normalizedFile = fs.normalizeProjectPath(plan.file);
    } catch (err) {
      return {
        ok: false,
        code: "PATH_OUT_OF_ROOT",
        message:
          err instanceof PathEscapeError
            ? err.message
            : `Path "${plan.file}" escapes project root.`,
      };
    }

    let beforeContent: string;
    try {
      beforeContent = await fs.readFile(normalizedFile);
    } catch (err) {
      return {
        ok: false,
        code: "IO_ERROR",
        message: `Failed to read "${normalizedFile}": ${(err as Error).message}`,
      };
    }

    const beforeHash = sha256(beforeContent);
    if (beforeHash !== plan.baseFileHash) {
      return {
        ok: false,
        code: "FILE_HASH_MISMATCH",
        message: `File "${normalizedFile}" changed on disk before apply (expected ${plan.baseFileHash.slice(0, 12)}, got ${beforeHash.slice(0, 12)}). Re-plan required.`,
      };
    }

    const [start, end] = plan.targetRange;
    const actualSlice = beforeContent.slice(start, end);
    if (actualSlice !== plan.expectedText) {
      return {
        ok: false,
        code: "EXPECTED_TEXT_MISMATCH",
        message: `Expected text at [${start}, ${end}) in "${normalizedFile}" did not match disk content.`,
      };
    }

    const ms = new MagicString(beforeContent);
    if (start === end) {
      ms.appendLeft(start, plan.replacement);
    } else {
      ms.overwrite(start, end, plan.replacement);
    }
    const nextContent = ms.toString();

    const syntaxResult = await syntaxValidator.validate(
      normalizedFile,
      nextContent
    );
    if (!syntaxResult.valid) {
      return {
        ok: false,
        code: "INVALID_SYNTAX_AFTER_EDIT",
        message: `Patched output failed syntax validation for "${normalizedFile}": ${syntaxResult.error ?? "unknown syntax error"}`,
      };
    }

    const createdAt = this.now();
    const pendingEntry: TransactionJournalEntry = {
      changeId: plan.changeId,
      file: normalizedFile,
      plan: { ...plan, file: normalizedFile },
      beforeContent,
      beforeHash,
      status: "pending",
      createdAt,
      updatedAt: createdAt,
    };

    try {
      await journal.save(pendingEntry);
    } catch (err) {
      return {
        ok: false,
        code: "JOURNAL_WRITE_FAILED",
        message: `Refusing to modify "${normalizedFile}" because pre-image journal write failed: ${(err as Error).message}`,
      };
    }

    try {
      await fs.writeFileAtomic(normalizedFile, nextContent);
    } catch (err) {
      const uncertainEntry: TransactionJournalEntry = {
        ...pendingEntry,
        status: "unknown",
        updatedAt: this.now(),
        error: (err as Error).message,
      };
      try {
        await journal.save(uncertainEntry);
      } catch {
        // Keep original pending entry if second journal write also fails.
      }
      return {
        ok: false,
        code: "DISK_WRITE_UNCERTAIN",
        message: `Atomic write for "${normalizedFile}" threw an error; transaction marked "unknown" and will not auto-replay or auto-undo: ${(err as Error).message}`,
        entry: uncertainEntry,
      };
    }

    const afterHash = sha256(nextContent);
    const committedEntry: TransactionJournalEntry = {
      ...pendingEntry,
      afterHash,
      status: "committed",
      updatedAt: this.now(),
    };
    try {
      await journal.save(committedEntry);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const uncertainEntry: TransactionJournalEntry = {
        ...pendingEntry,
        afterHash,
        status: "unknown",
        updatedAt: this.now(),
        error: errorMessage,
      };
      try {
        await journal.save(uncertainEntry);
      } catch {
        // Swallow secondary journal error so callers still receive structured DISK_WRITE_UNCERTAIN.
      }
      return {
        ok: false,
        code: "DISK_WRITE_UNCERTAIN",
        message: `File "${normalizedFile}" was written to disk, but persisting the "committed" journal entry failed; transaction marked "unknown" and will not auto-replay or auto-undo: ${errorMessage}`,
        entry: uncertainEntry,
      };
    }

    return {
      ok: true,
      changeId: plan.changeId,
      file: normalizedFile,
      beforeHash,
      afterHash,
      entry: committedEntry,
    };
  }

  /**
   * L1 Undo: restores beforeContent ONLY when the transaction is "committed"
   * and current disk content still matches the recorded afterHash.
   * Note: hash equality proves current bytes equal the post-image, NOT absence of
   * intermediate multi-author edits; callers must never overstate this guarantee.
   */
  async undo(changeId: string): Promise<UndoResult> {
    const { fs, journal } = this.deps;

    const entry = await journal.get(changeId);
    if (!entry) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: `No journal entry found for changeId "${changeId}".`,
      };
    }

    if (entry.status !== "committed" || !entry.afterHash) {
      return {
        ok: false,
        code: "INVALID_STATE",
        message: `Cannot undo changeId "${changeId}" because its journal status is "${entry.status}" (expected "committed").`,
      };
    }

    let normalizedFile: string;
    try {
      normalizedFile = fs.normalizeProjectPath(entry.file);
    } catch (err) {
      return {
        ok: false,
        code: "PATH_OUT_OF_ROOT",
        message:
          err instanceof PathEscapeError
            ? err.message
            : `Journal path "${entry.file}" escapes project root.`,
      };
    }

    let currentContent: string;
    try {
      currentContent = await fs.readFile(normalizedFile);
    } catch (err) {
      return {
        ok: false,
        code: "IO_ERROR",
        message: `Failed to read "${normalizedFile}" during undo: ${(err as Error).message}`,
      };
    }

    const currentHash = sha256(currentContent);
    if (currentHash !== entry.afterHash) {
      return {
        ok: false,
        code: "CONCURRENT_MODIFICATION_CONFLICT",
        message: `File "${normalizedFile}" no longer matches post-edit hash for "${changeId}". Preserving current disk content to avoid overwriting concurrent edits.`,
        currentHash,
        expectedAfterHash: entry.afterHash,
      };
    }

    try {
      await fs.writeFileAtomic(normalizedFile, entry.beforeContent);
    } catch (err) {
      return {
        ok: false,
        code: "IO_ERROR",
        message: `Failed to write restored pre-image for "${normalizedFile}": ${(err as Error).message}`,
      };
    }

    const revertedEntry: TransactionJournalEntry = {
      ...entry,
      status: "reverted",
      updatedAt: this.now(),
    };
    try {
      await journal.save(revertedEntry);
    } catch (err) {
      return {
        ok: false,
        code: "IO_ERROR",
        message: `Restored "${normalizedFile}" on disk, but failed to persist "reverted" journal status: ${(err as Error).message}`,
      };
    }

    return {
      ok: true,
      changeId,
      file: normalizedFile,
      restoredHash: entry.beforeHash,
    };
  }
}
