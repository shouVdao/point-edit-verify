import type { AstNodeLocatorPort, SourceAnchor } from "@pev/protocol";
import { sha256 } from "../utils/hash.js";

export type AnchorVerificationResult =
  | {
      ok: true;
      anchor: SourceAnchor;
      relocated: boolean;
    }
  | {
      ok: false;
      code: "STALE_ANCHOR" | "AMBIGUOUS_RELOCATION" | "INVALID_RANGE";
      message: string;
    };

function isValidUtf16Range(
  content: string,
  range: readonly [number, number]
): boolean {
  const [start, end] = range;
  return (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    start <= end &&
    end <= content.length
  );
}

/**
 * Enforces the Stale-Anchor Guard before any planning or disk write:
 * 1) If fileHash matches current disk content and range is valid, returns directly.
 * 2) If fileHash changed, re-parses disk content via locatorPort and succeeds ONLY
 *    when there is a single unique fingerprint match.
 */
export async function verifyOrRelocateAnchor(
  anchor: SourceAnchor,
  currentContent: string,
  locatorPort: AstNodeLocatorPort
): Promise<AnchorVerificationResult> {
  const currentHash = sha256(currentContent);

  if (currentHash === anchor.fileHash) {
    if (!isValidUtf16Range(currentContent, anchor.range)) {
      return {
        ok: false,
        code: "INVALID_RANGE",
        message: `Anchor range [${anchor.range[0]}, ${anchor.range[1]}) is out of bounds for file "${anchor.file}" (length ${currentContent.length}).`,
      };
    }
    return { ok: true, anchor, relocated: false };
  }

  const candidates = await locatorPort.findCandidatesByFingerprint(
    anchor.file,
    currentContent,
    anchor
  );

  if (candidates.length === 0) {
    return {
      ok: false,
      code: "STALE_ANCHOR",
      message: `File "${anchor.file}" changed since anchor creation and no matching node was found for fingerprint "${anchor.fingerprint}".`,
    };
  }

  if (candidates.length > 1) {
    return {
      ok: false,
      code: "AMBIGUOUS_RELOCATION",
      message: `File "${anchor.file}" changed and ${candidates.length} ambiguous candidates matched fingerprint "${anchor.fingerprint}". Refusing to guess.`,
    };
  }

  const uniqueMatch = candidates[0]!;
  if (!isValidUtf16Range(currentContent, uniqueMatch.range)) {
    return {
      ok: false,
      code: "INVALID_RANGE",
      message: `Relocated range [${uniqueMatch.range[0]}, ${uniqueMatch.range[1]}) is out of bounds for "${anchor.file}".`,
    };
  }

  return {
    ok: true,
    relocated: true,
    anchor: {
      ...anchor,
      fileHash: currentHash,
      range: uniqueMatch.range,
      fingerprint: uniqueMatch.fingerprint,
    },
  };
}
