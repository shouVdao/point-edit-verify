import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/**
 * Point. Edit. Verify. Daemon ALWAYS binds strictly to IPv4 loopback.
 * Never bind 0.0.0.0 or ::.
 */
export const DAEMON_BIND_HOST = "127.0.0.1" as const;

export const PEV_SESSION_COOKIE_NAME = "pev_session" as const;
export const PEV_SESSION_COOKIE_PATH = "/__pev" as const;
export const PEV_CSRF_HEADER = "x-pev-csrf" as const;
export const PEV_PROXY_SECRET_HEADER = "x-pev-proxy-secret" as const;

const ALLOWED_LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
]);

/**
 * Matches ONLY `localhost`, `127.0.0.1`, or `[::1]` with an optional valid TCP port.
 * Rejects subdomains (`localhost.evil.com`), IP-prefix attacks (`127.0.0.1.evil.com`),
 * credentials (`user@localhost`), whitespace, paths, or malformed ports.
 */
const LOOPBACK_HOST_PATTERN =
  /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i;

const MAX_BROWSER_SESSIONS = 64;

/**
 * Generates a cryptographically strong, URL-safe secret token.
 */
export function generateSecretToken(byteLength = 32): string {
  return randomBytes(byteLength).toString("base64url");
}

/**
 * Constant-time string comparison backed by `crypto.timingSafeEqual`.
 * Rejects empty or non-string values and avoids length-based throws or timing leaks.
 */
export function timingSafeEqualString(
  a: string | undefined,
  b: string | undefined
): boolean {
  if (
    typeof a !== "string" ||
    typeof b !== "string" ||
    a.length === 0 ||
    b.length === 0
  ) {
    return false;
  }

  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  const digestA = createHash("sha256").update(bufA).digest();
  const digestB = createHash("sha256").update(bufB).digest();

  const digestsMatch = timingSafeEqual(digestA, digestB);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return digestsMatch && timingSafeEqual(bufA, bufB);
}

/**
 * Validates that a raw TCP peer address is strictly loopback (`127.0.0.1`, `::1`,
 * or IPv4-mapped `::ffff:127.0.0.1`).
 */
export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (typeof remoteAddress !== "string" || remoteAddress.length === 0) {
    return false;
  }
  return ALLOWED_LOOPBACK_ADDRESSES.has(remoteAddress.trim().toLowerCase());
}

/**
 * Validates that an HTTP request arrived over a real loopback TCP socket.
 * Intentionally ignores ALL `X-Forwarded-*`, `Forwarded`, `X-Real-IP`, and `Host` headers.
 */
export function isLoopbackRequest(
  req: Pick<IncomingMessage, "socket">
): boolean {
  return isLoopbackAddress(req.socket?.remoteAddress);
}

/**
 * Returns `true` if and only if an HTTP `Host` header targets `localhost`,
 * `127.0.0.1`, or `[::1]` with an optional valid TCP port (`1..65535`).
 * Blocks DNS-rebinding attacks (`Host: evil.com`) across all daemon routes.
 */
export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (typeof hostHeader !== "string" || hostHeader.length === 0) {
    return false;
  }

  const match = LOOPBACK_HOST_PATTERN.exec(hostHeader);
  if (!match) {
    return false;
  }

  const portText = match[1];
  if (portText !== undefined) {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return false;
    }
  }

  return true;
}

/**
 * Extracts a single string header value. Rejects duplicate multi-value headers
 * for security-sensitive fields by returning `undefined`.
 */
export function getSingleHeader(
  value: string | string[] | undefined
): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.length === 1) {
    return value[0];
  }
  return undefined;
}

/**
 * Parses an HTTP `Cookie` header into a plain key-value record.
 */
export function parseCookies(
  cookieHeader: string | string[] | undefined
): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) {
    return cookies;
  }

  const headerText = Array.isArray(cookieHeader)
    ? cookieHeader.join("; ")
    : cookieHeader;

  for (const part of headerText.split(";")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    const val = trimmed.slice(eqIndex + 1).trim();
    if (key.length > 0 && !(key in cookies)) {
      cookies[key] = val;
    }
  }

  return cookies;
}

/**
 * Returns true if the request carries any `Authorization: Bearer ...` header.
 * Used to enforce strict channel isolation on browser `/api/*` routes.
 */
export function hasBearerAuthorization(
  authHeader: string | string[] | undefined
): boolean {
  if (!authHeader) {
    return false;
  }
  const values = Array.isArray(authHeader) ? authHeader : [authHeader];
  return values.some((value) => /^\s*bearer(?:\s+|$)/i.test(value));
}

/**
 * Extracts the bearer token from `Authorization: Bearer <token>`.
 * Returns `null` if missing, malformed, or containing whitespace/control characters.
 */
export function extractBearerToken(
  authHeader: string | string[] | undefined
): string | null {
  const raw = getSingleHeader(authHeader);
  if (!raw) {
    return null;
  }
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(raw);
  if (!match || !match[1]) {
    return null;
  }
  const token = match[1];
  if (/[\r\n\0]/.test(token)) {
    return null;
  }
  return token;
}

/**
 * Normalizes an HTTP(S) `Origin` header value. Rejects `"null"`, paths, query strings,
 * userinfo, or non-HTTP(S) schemes.
 */
export function normalizeOrigin(rawOrigin: string): string | null {
  const trimmed = rawOrigin.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "null") {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  // Ensure the raw header contains strictly scheme + host + optional port (no path/query/hash/userinfo).
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    return null;
  }

  const normalized = parsed.origin.toLowerCase();
  if (trimmed.toLowerCase() !== normalized) {
    return null;
  }

  return normalized;
}

export interface AllowedOriginsInput {
  vitePort?: number;
  daemonPort?: number;
  allowedOrigins?: readonly string[];
}

/**
 * Builds the strict allowlist of permitted loopback browser origins.
 */
export function buildAllowedOrigins(input: AllowedOriginsInput): Set<string> {
  const allowed = new Set<string>();

  const addLoopbackOriginsForPort = (port: number | undefined): void => {
    if (
      port !== undefined &&
      Number.isInteger(port) &&
      port >= 1 &&
      port <= 65_535
    ) {
      allowed.add(`http://127.0.0.1:${port}`);
      allowed.add(`http://localhost:${port}`);
      allowed.add(`http://[::1]:${port}`);
    }
  };

  addLoopbackOriginsForPort(input.vitePort);
  addLoopbackOriginsForPort(input.daemonPort);

  if (input.allowedOrigins) {
    for (const candidate of input.allowedOrigins) {
      const normalized = normalizeOrigin(candidate);
      if (normalized) {
        allowed.add(normalized);
      }
    }
  }

  return allowed;
}

/**
 * Checks whether a single `Origin` header value matches the strict origin allowlist.
 */
export function validateOriginHeader(
  originHeader: string | string[] | undefined,
  allowedOrigins: ReadonlySet<string>
): { ok: true; origin: string } | { ok: false; reason: string } {
  const raw = getSingleHeader(originHeader);
  if (!raw) {
    return { ok: false, reason: "Missing or duplicate Origin header." };
  }

  const normalized = normalizeOrigin(raw);
  if (!normalized) {
    return { ok: false, reason: `Malformed Origin header "${raw}".` };
  }

  if (!allowedOrigins.has(normalized)) {
    return {
      ok: false,
      reason: `Origin "${normalized}" is not in the allowed loopback origins list.`,
    };
  }

  return { ok: true, origin: normalized };
}

/**
 * Formats the protected `HttpOnly; SameSite=Strict` session cookie header scoped
 * to `/__pev`.
 */
export function formatSessionCookieHeader(sessionId: string): string {
  return `${PEV_SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=${PEV_SESSION_COOKIE_PATH}`;
}

export interface BrowserSession {
  readonly sessionId: string;
  readonly csrfToken: string;
  readonly origin: string;
  readonly createdAt: string;
  lastSeenAt: number;
}

/**
 * In-memory browser session store pairing HttpOnly session cookies with per-session
 * CSRF tokens. Verified exclusively with timing-safe comparisons.
 */
export class BrowserSessionStore {
  private readonly sessions: BrowserSession[] = [];

  createSession(origin: string, now: () => string = () => new Date().toISOString()): BrowserSession {
    const session: BrowserSession = {
      sessionId: generateSecretToken(32),
      csrfToken: generateSecretToken(32),
      origin,
      createdAt: now(),
      lastSeenAt: Date.now(),
    };

    this.sessions.push(session);
    while (this.sessions.length > MAX_BROWSER_SESSIONS) {
      this.sessions.shift();
    }

    return session;
  }

  validate(
    sessionId: string | undefined,
    csrfToken: string | undefined
  ): BrowserSession | null {
    if (!sessionId || !csrfToken) {
      return null;
    }

    let matched: BrowserSession | null = null;
    for (const session of this.sessions) {
      const idMatches = timingSafeEqualString(session.sessionId, sessionId);
      const csrfMatches = timingSafeEqualString(session.csrfToken, csrfToken);
      if (idMatches && csrfMatches) {
        matched = session;
      }
    }

    if (matched) {
      matched.lastSeenAt = Date.now();
    }

    return matched;
  }

  clear(): void {
    this.sessions.length = 0;
  }

  size(): number {
    return this.sessions.length;
  }
}
