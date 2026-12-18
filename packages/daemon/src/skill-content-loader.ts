import type { Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "@pev/core";
import type { MatchedFeatureSkill } from "@pev/protocol";
import {
  DEFAULT_MAX_BYTES_PER_SKILL,
  DEFAULT_MAX_TOTAL_BYTES,
  assertResolvedPathContained,
  loadValidatedFeatureMap,
  type LoadedFeatureMap,
} from "./feature-map-validator.js";
import type { FeatureSkillMetadata } from "./feature-matcher.js";

export interface ResolveFeatureContentInput {
  projectRoot: string;
  skillDir?: string;
  skills: readonly FeatureSkillMetadata[];
  /** When false, validates containment/size but never reads bodies or computes hashes. */
  includeContent?: boolean;
  maxBytesPerSkill?: number;
  maxTotalBytes?: number;
}

interface SkillFileStamp {
  realpath: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface CachedSkillContent {
  stamp: SkillFileStamp;
  buf: Buffer;
  fileHash: string;
  title?: string;
}

const skillContentCache = new Map<string, CachedSkillContent>();
const MAX_SKILL_CONTENT_CACHE_ENTRIES = 256;

/** Clears cached Skill bodies/hashes (cache keys are already project-root isolated). */
export function clearFeatureSkillContentCache(): void {
  skillContentCache.clear();
}

/** Introspection helper used by tests to prove cache-hit paths do not re-read bodies. */
export function getFeatureSkillContentCacheSize(): number {
  return skillContentCache.size;
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function toStamp(targetRealpath: string, fileStat: Stats): SkillFileStamp {
  return {
    realpath: targetRealpath,
    dev: fileStat.dev,
    ino: fileStat.ino,
    size: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    ctimeMs: fileStat.ctimeMs,
  };
}

function sameStamp(a: SkillFileStamp, b: SkillFileStamp): boolean {
  return (
    a.realpath === b.realpath &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

function extractMarkdownTitle(content: string): string | undefined {
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const match = /^\s*#\s+(.+?)\s*$/.exec(line);
    if (match && match[1]) {
      return match[1].trim().slice(0, 120);
    }
  }
  return undefined;
}

/** UTF-8 boundary-safe truncation without ever emitting U+FFFD replacement characters. */
function truncateUtf8Safely(
  buf: Buffer,
  maxBytes: number
): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: "", truncated: buf.byteLength > 0 };
  }
  if (buf.byteLength <= maxBytes) {
    return { text: buf.toString("utf8"), truncated: false };
  }
  let cut = maxBytes;
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) {
    cut -= 1;
  }
  return { text: buf.subarray(0, cut).toString("utf8"), truncated: true };
}

/**
 * Loads content/hashes only for selected Skill candidates. Every call re-resolves
 * the Skill realpath and both containment roots before consulting cached bytes.
 * Replacing a Skill with a symlink to the outside therefore fails closed even if
 * an earlier call cached the legitimate file; mtime/ctime/size/realpath changes
 * produce cache misses and a fresh read. Cache keys include the active project
 * root, so main workspace and linked Git worktrees never share Skill content.
 */
export async function resolveFeatureContent(
  input: ResolveFeatureContentInput
): Promise<MatchedFeatureSkill[]> {
  const loaded = loadValidatedFeatureMap(input.projectRoot, input.skillDir);
  return resolveFeatureContentWithLoadedMap(loaded, input);
}

/**
 * Internal layer used by `resolveFeatureContext` to keep a request on one
 * validated map snapshot (single map load/validation per request).
 */
export async function resolveFeatureContentWithLoadedMap(
  loaded: LoadedFeatureMap | null,
  input: ResolveFeatureContentInput
): Promise<MatchedFeatureSkill[]> {
  if (!loaded) {
    return [];
  }

  const includeContent = input.includeContent ?? true;
  const maxBytesPerSkill = Math.max(
    256,
    Math.min(
      Math.floor(input.maxBytesPerSkill ?? DEFAULT_MAX_BYTES_PER_SKILL),
      DEFAULT_MAX_BYTES_PER_SKILL
    )
  );
  const maxTotalBytes = Math.max(
    256,
    Math.min(
      Math.floor(input.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES),
      DEFAULT_MAX_TOTAL_BYTES
    )
  );
  let remainingTotalBytes = maxTotalBytes;
  const skills: MatchedFeatureSkill[] = [];
  const projectKey = path.resolve(input.projectRoot);

  for (const item of input.skills) {
    const absPath = path.resolve(input.projectRoot, item.path);
    let targetRealpath: string;
    try {
      targetRealpath = await realpath(absPath);
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      throw error;
    }

    // Re-check BOTH containment roots on every call: the map cache being valid
    // must never let a replaced Skill symlink / junction escape the workspace.
    assertResolvedPathContained(loaded.projectRealpath, targetRealpath, "skill");
    assertResolvedPathContained(loaded.skillDirRealpath, targetRealpath, "skill");

    const fileStat = await stat(targetRealpath);
    if (!fileStat.isFile()) {
      continue;
    }
    const stamp = toStamp(targetRealpath, fileStat);
    const base = {
      path: item.path,
      ruleIds: [...item.ruleIds],
      matchedBy: [...item.matchedBy],
      source: item.source,
    } satisfies Pick<
      MatchedFeatureSkill,
      "path" | "ruleIds" | "matchedBy" | "source"
    >;

    // Metadata-only path: perform no body I/O, hashing, or title extraction.
    if (!includeContent) {
      skills.push({ ...base, byteLength: fileStat.size });
      continue;
    }

    const cacheKey = `${projectKey}\0${item.path}`;
    let cached = skillContentCache.get(cacheKey);
    if (!cached || !sameStamp(cached.stamp, stamp)) {
      // Read the real target (not the mutable symlink path), then pin the cache
      // entry to the post-read stat so a concurrently replaced file is not reused.
      const buf = await readFile(targetRealpath);
      const afterStat = await stat(targetRealpath);
      const afterRealpath = afterStat.isFile()
        ? targetRealpath
        : await realpath(absPath);
      const fullText = buf.toString("utf8");
      const entry: CachedSkillContent = {
        stamp: toStamp(afterRealpath, afterStat),
        buf,
        fileHash: sha256(fullText),
      };
      const title = extractMarkdownTitle(fullText);
      if (title) {
        entry.title = title;
      }
      skillContentCache.delete(cacheKey);
      skillContentCache.set(cacheKey, entry);
      while (skillContentCache.size > MAX_SKILL_CONTENT_CACHE_ENTRIES) {
        const oldestKey = skillContentCache.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        skillContentCache.delete(oldestKey);
      }
      cached = entry;
    }

    const budget = Math.min(maxBytesPerSkill, remainingTotalBytes);
    const { text, truncated } = truncateUtf8Safely(cached.buf, budget);
    remainingTotalBytes = Math.max(
      0,
      remainingTotalBytes - Buffer.byteLength(text, "utf8")
    );
    skills.push({
      ...base,
      fileHash: cached.fileHash,
      ...(cached.title ? { title: cached.title } : {}),
      byteLength: cached.buf.byteLength,
      content: text,
      truncated,
    });
  }

  return skills;
}
