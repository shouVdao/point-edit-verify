import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TransactionJournalEntry } from "@pev/protocol";
import {
  FileJournalStore,
  NodeFileSystemPort,
  PathEscapeError,
  sha256,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeJournalEntry(
  changeId: string,
  createdAt = "2026-12-17T12:00:00.000Z"
): TransactionJournalEntry {
  const before = '<button className="p-2">OK</button>\n';
  const after = '<button className="p-4">OK</button>\n';
  return {
    changeId,
    file: "src/Btn.tsx",
    plan: {
      changeId,
      anchorId: "src/Btn.tsx#1",
      file: "src/Btn.tsx",
      baseFileHash: sha256(before),
      targetRange: [19, 22],
      expectedText: "p-2",
      replacement: "p-4",
      operation: "replace_class_token",
      scope: "instance",
      observedInstances: 1,
      description: "Replace p-2 with p-4",
      createdAt,
    },
    beforeContent: before,
    beforeHash: sha256(before),
    afterHash: sha256(after),
    status: "committed",
    createdAt,
    updatedAt: createdAt,
  };
}

describe("NodeFileSystemPort and FileJournalStore (real disk)", () => {
  it("performs atomic read/write within project root and propagates PathEscapeError from exists()", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pev-fs-"));
    tempDirs.push(root);

    const fsPort = new NodeFileSystemPort(root);
    expect(await fsPort.exists("src/App.tsx")).toBe(false);

    const content = "export const App = () => <div>你好 🚀</div>;\r\n";
    await fsPort.writeFileAtomic("src/App.tsx", content);

    expect(await fsPort.exists("src/App.tsx")).toBe(true);
    expect(await fsPort.readFile("src/App.tsx")).toBe(content);
    // Child path under a regular file (ENOTDIR/ENOENT) cleanly returns false
    expect(await fsPort.exists("src/App.tsx/child.ts")).toBe(false);
    // Root-level filename starting with ".." is allowed
    await fsPort.writeFileAtomic("..local-config.json", '{"ok":true}');
    expect(await fsPort.exists("..local-config.json")).toBe(true);

    expect(() => fsPort.normalizeProjectPath("../escape.txt")).toThrow(
      PathEscapeError
    );
    await expect(fsPort.exists("../escape.txt")).rejects.toThrow(
      PathEscapeError
    );
    await expect(fsPort.exists("/etc/passwd")).rejects.toThrow(PathEscapeError);
    await expect(fsPort.exists("src/a\0.tsx")).rejects.toThrow(PathEscapeError);
  });

  it("cleans up temp files if NodeFileSystemPort.writeFileAtomic fails on rename", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pev-fs-fail-"));
    tempDirs.push(root);

    const fsPort = new NodeFileSystemPort(root);
    // Create a directory at the target path so rename(file, dir) fails
    await mkdir(path.join(root, "src", "collision"), { recursive: true });
    await expect(
      fsPort.writeFileAtomic("src/collision", "data")
    ).rejects.toThrow();

    const remaining = await readdir(path.join(root, "src"));
    expect(remaining.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("blocks symlink and directory-junction escapes in exists, readFile, and writeFileAtomic", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pev-fs-sym-root-"));
    const outsideDir = await mkdtemp(
      path.join(os.tmpdir(), "pev-fs-sym-outside-")
    );
    // Push outsideDir first so root (containing the junction) is removed first in afterEach
    tempDirs.push(outsideDir, root);

    const outsideSecret = path.join(outsideDir, "secret.txt");
    await writeFile(outsideSecret, "TOP_SECRET_OUTSIDE", "utf8");

    await mkdir(path.join(root, "src"), { recursive: true });
    const escapeLink = path.join(root, "src", "escape-dir");
    // "junction" works without administrator privileges on Windows; "dir" on POSIX
    await symlink(
      outsideDir,
      escapeLink,
      process.platform === "win32" ? "junction" : "dir"
    );

    const fsPort = new NodeFileSystemPort(root);

    // Direct access to the symlink/junction itself
    await expect(fsPort.exists("src/escape-dir")).rejects.toThrow(
      PathEscapeError
    );

    // Existing file through escaping directory symlink/junction
    await expect(fsPort.exists("src/escape-dir/secret.txt")).rejects.toThrow(
      PathEscapeError
    );
    await expect(fsPort.readFile("src/escape-dir/secret.txt")).rejects.toThrow(
      PathEscapeError
    );
    await expect(
      fsPort.writeFileAtomic("src/escape-dir/secret.txt", "OVERWRITTEN")
    ).rejects.toThrow(PathEscapeError);

    // Non-existent file and nested non-existent directory through escaping link
    await expect(fsPort.exists("src/escape-dir/missing.txt")).rejects.toThrow(
      PathEscapeError
    );
    await expect(
      fsPort.exists("src/escape-dir/nested/deep/missing.txt")
    ).rejects.toThrow(PathEscapeError);
    await expect(
      fsPort.writeFileAtomic("src/escape-dir/pwned.txt", "CREATED_OUTSIDE")
    ).rejects.toThrow(PathEscapeError);
    await expect(
      fsPort.writeFileAtomic(
        "src/escape-dir/new-subdir/pwned.txt",
        "CREATED_NESTED"
      )
    ).rejects.toThrow(PathEscapeError);

    // Verify outside directory and secret file remain completely untouched
    expect(await readFile(outsideSecret, "utf8")).toBe("TOP_SECRET_OUTSIDE");
    expect(await readdir(outsideDir)).toEqual(["secret.txt"]);

    // Also test direct file symlinks (including dangling) when permitted by OS privileges
    const directFileLink = path.join(root, "src", "file-escape.txt");
    const danglingFileLink = path.join(root, "src", "dangling-escape.txt");
    let fileSymlinkSupported = true;
    try {
      await symlink(outsideSecret, directFileLink, "file");
      await symlink(
        path.join(outsideDir, "does-not-exist.txt"),
        danglingFileLink,
        "file"
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        fileSymlinkSupported = false;
      } else {
        throw err;
      }
    }

    if (fileSymlinkSupported) {
      await expect(fsPort.exists("src/file-escape.txt")).rejects.toThrow(
        PathEscapeError
      );
      await expect(fsPort.readFile("src/file-escape.txt")).rejects.toThrow(
        PathEscapeError
      );
      await expect(
        fsPort.writeFileAtomic("src/file-escape.txt", "OVERWRITTEN")
      ).rejects.toThrow(PathEscapeError);

      await expect(fsPort.exists("src/dangling-escape.txt")).rejects.toThrow(
        PathEscapeError
      );
      await expect(
        fsPort.writeFileAtomic("src/dangling-escape.txt", "CREATED")
      ).rejects.toThrow(PathEscapeError);
    }
  });

  it("handles a symlinked/junctioned projectRoot gracefully for normal operations", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "pev-fs-alias-"));
    tempDirs.push(base);

    const realProjectDir = path.join(base, "real-project");
    const aliasProjectDir = path.join(base, "alias-project");
    await mkdir(realProjectDir, { recursive: true });
    await symlink(
      realProjectDir,
      aliasProjectDir,
      process.platform === "win32" ? "junction" : "dir"
    );

    const fsPort = new NodeFileSystemPort(aliasProjectDir);
    expect(await fsPort.exists("src/Hello.tsx")).toBe(false);
    await fsPort.writeFileAtomic("src/Hello.tsx", "export const Hello = 1;\n");
    expect(await fsPort.exists("src/Hello.tsx")).toBe(true);
    expect(await fsPort.readFile("src/Hello.tsx")).toBe(
      "export const Hello = 1;\n"
    );
    await fsPort.writeFileAtomic("root-file.txt", "direct child");
    expect(await fsPort.readFile("root-file.txt")).toBe("direct child");
  });

  it("persists and reloads L1 journal entries safely, enforces 0600 mode on POSIX, and cleans up .tmp on error", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pev-journal-"));
    tempDirs.push(root);

    const journalDir = path.join(root, ".pev", "journal");
    const store = new FileJournalStore(journalDir);

    expect(await store.list()).toEqual([]);
    expect(await store.get("chg_missing")).toBeUndefined();

    const entry2 = makeJournalEntry("chg_disk_02", "2026-12-17T12:00:05.000Z");
    const entry1 = makeJournalEntry("chg_disk_01", "2026-12-17T12:00:00.000Z");
    await store.save(entry2);
    await store.save(entry1);

    // Non-JSON files in journalDir should be ignored by list()
    await writeFile(path.join(journalDir, "stray.txt"), "ignore", "utf8");

    const loaded = await store.get("chg_disk_01");
    expect(loaded?.status).toBe("committed");
    expect(loaded?.beforeContent).toBe(entry1.beforeContent);
    expect(loaded?.afterHash).toBe(entry1.afterHash);
    expect((await store.list()).map((e) => e.changeId)).toEqual([
      "chg_disk_01",
      "chg_disk_02",
    ]);

    if (process.platform !== "win32") {
      const info = await stat(path.join(journalDir, "chg_disk_01.json"));
      expect(info.mode & 0o777).toBe(0o600);
    }

    // Reject unsafe changeIds
    await expect(store.save(makeJournalEntry("../escape"))).rejects.toThrow(
      /Invalid changeId/
    );
    await expect(store.save(makeJournalEntry(".."))).rejects.toThrow(
      /Invalid changeId/
    );
    await expect(store.get("a/b")).rejects.toThrow(/Invalid changeId/);

    // Simulate rename failure by creating a directory at target path -> .tmp MUST be cleaned up
    await mkdir(path.join(journalDir, "chg_fail_dir.json"), {
      recursive: true,
    });
    await expect(
      store.save(makeJournalEntry("chg_fail_dir"))
    ).rejects.toThrow();

    const filesAfterFailure = await readdir(journalDir);
    expect(filesAfterFailure.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
