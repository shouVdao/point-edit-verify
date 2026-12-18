import type { PevLocPayload, SourceAnchor } from "@pev/protocol";

export const PEV_LOC_ATTR = "data-pev-loc";
export const PEV_LOC_PREFIX = "v1:";

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64URL_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
  BASE64URL_LOOKUP[BASE64URL_ALPHABET.charCodeAt(i)] = i;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  let i = 0;

  for (; i + 2 < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1]!;
    const b2 = bytes[i + 2]!;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out +=
      BASE64URL_ALPHABET[(triple >>> 18) & 0x3f]! +
      BASE64URL_ALPHABET[(triple >>> 12) & 0x3f]! +
      BASE64URL_ALPHABET[(triple >>> 6) & 0x3f]! +
      BASE64URL_ALPHABET[triple & 0x3f]!;
  }

  const remaining = bytes.length - i;
  if (remaining === 1) {
    const b0 = bytes[i]!;
    out +=
      BASE64URL_ALPHABET[(b0 >>> 2) & 0x3f]! +
      BASE64URL_ALPHABET[(b0 << 4) & 0x3f]!;
  } else if (remaining === 2) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1]!;
    out +=
      BASE64URL_ALPHABET[(b0 >>> 2) & 0x3f]! +
      BASE64URL_ALPHABET[((b0 << 4) | (b1 >>> 4)) & 0x3f]! +
      BASE64URL_ALPHABET[(b1 << 2) & 0x3f]!;
  }

  return out;
}

function decodeBase64Url(encoded: string): Uint8Array | null {
  const len = encoded.length;
  if (len === 0 || len % 4 === 1) {
    return null;
  }

  const fullGroups = Math.floor(len / 4);
  const rem = len % 4;
  const outLen = fullGroups * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const out = new Uint8Array(outLen);

  let inIdx = 0;
  let outIdx = 0;

  const readSextet = (pos: number): number => {
    const code = encoded.charCodeAt(pos);
    if (code >= 128) {
      return -1;
    }
    return BASE64URL_LOOKUP[code] ?? -1;
  };

  for (let g = 0; g < fullGroups; g += 1) {
    const s0 = readSextet(inIdx++);
    const s1 = readSextet(inIdx++);
    const s2 = readSextet(inIdx++);
    const s3 = readSextet(inIdx++);
    if ((s0 | s1 | s2 | s3) < 0) {
      return null;
    }

    const triple = (s0 << 18) | (s1 << 12) | (s2 << 6) | s3;
    out[outIdx++] = (triple >>> 16) & 0xff;
    out[outIdx++] = (triple >>> 8) & 0xff;
    out[outIdx++] = triple & 0xff;
  }

  if (rem === 2) {
    const s0 = readSextet(inIdx++);
    const s1 = readSextet(inIdx++);
    if ((s0 | s1) < 0 || (s1 & 0x0f) !== 0) {
      return null;
    }
    out[outIdx++] = ((s0 << 2) | (s1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const s0 = readSextet(inIdx++);
    const s1 = readSextet(inIdx++);
    const s2 = readSextet(inIdx++);
    if ((s0 | s1 | s2) < 0 || (s2 & 0x03) !== 0) {
      return null;
    }
    out[outIdx++] = ((s0 << 2) | (s1 >>> 4)) & 0xff;
    out[outIdx++] = (((s1 & 0x0f) << 4) | (s2 >>> 2)) & 0xff;
  }

  return out;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Encodes a PevLocPayload into `v1:<base64url-json>` format for the
 * `data-pev-loc` DOM attribute. Browser-safe and Node-safe.
 */
export function encodePevLoc(payload: PevLocPayload): string {
  const canonical: PevLocPayload = {
    v: 1,
    id: payload.id,
    fw: payload.fw,
    f: payload.f,
    h: payload.h,
    r: [payload.r[0], payload.r[1]],
    fp: payload.fp,
  };
  const bytes = textEncoder.encode(JSON.stringify(canonical));
  return PEV_LOC_PREFIX + encodeBase64Url(bytes);
}

/**
 * Decodes and validates a `data-pev-loc` attribute value.
 * Returns `null` on any malformed prefix, invalid base64url/UTF-8/JSON, or invalid fields.
 */
export function decodePevLoc(attrValue: string): PevLocPayload | null {
  if (typeof attrValue !== "string" || !attrValue.startsWith(PEV_LOC_PREFIX)) {
    return null;
  }

  const encoded = attrValue.slice(PEV_LOC_PREFIX.length);
  const bytes = decodeBase64Url(encoded);
  if (!bytes) {
    return null;
  }

  let jsonText: string;
  try {
    jsonText = textDecoder.decode(bytes);
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) {
    return null;
  }
  if (
    !isNonEmptyString(record.id) ||
    !isNonEmptyString(record.fw) ||
    !isNonEmptyString(record.f) ||
    !isNonEmptyString(record.h) ||
    !isNonEmptyString(record.fp)
  ) {
    return null;
  }

  const range = record.r;
  if (!Array.isArray(range) || range.length !== 2) {
    return null;
  }
  const start: unknown = range[0];
  const end: unknown = range[1];
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start
  ) {
    return null;
  }

  return {
    v: 1,
    id: record.id,
    fw: record.fw,
    f: record.f,
    h: record.h,
    r: [start, end] as const,
    fp: record.fp,
  };
}

/**
 * Converts a decoded `PevLocPayload` from compile-time instrumentation
 * into an `exact_ast` `SourceAnchor`.
 */
export function pevLocToAnchor(payload: PevLocPayload): SourceAnchor {
  return {
    sourceId: payload.id,
    framework: payload.fw,
    file: payload.f,
    fileHash: payload.h,
    range: [payload.r[0], payload.r[1]] as const,
    fingerprint: payload.fp,
    confidence: "exact_ast",
  };
}

/**
 * Converts a `SourceAnchor` into its compact `PevLocPayload` wire form.
 */
export function anchorToPevLoc(anchor: SourceAnchor): PevLocPayload {
  return {
    v: 1,
    id: anchor.sourceId,
    fw: anchor.framework,
    f: anchor.file,
    h: anchor.fileHash,
    r: [anchor.range[0], anchor.range[1]] as const,
    fp: anchor.fingerprint,
  };
}
