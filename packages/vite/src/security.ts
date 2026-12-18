/**
 * Defense-in-depth loopback security helpers for the Point. Edit. Verify. Vite middleware.
 *
 * Security invariants (Architecture v0.1 §3.2):
 * 1. Validate the real TCP socket peer address (`req.socket.remoteAddress`) strictly
 *    against loopback IP literals (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`).
 * 2. Completely ignore spoofable forwarding headers (`X-Forwarded-For`, `X-Forwarded-Host`,
 *    `X-Real-IP`, `Forwarded`, `X-Forwarded-Proto`) so LAN/proxy exposure (`vite --host`)
 *    can never bypass loopback containment.
 * 3. Strictly validate `Host` (and `Origin` when present) against loopback hosts to block
 *    DNS rebinding and cross-origin browser attacks.
 */

const LOOPBACK_ADDRESSES = new Set<string>([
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

export interface LoopbackRequestLike {
  readonly socket?: {
    readonly remoteAddress?: string | undefined;
    readonly encrypted?: boolean | undefined;
  } | null;
  readonly headers?: Readonly<
    Record<string, string | string[] | undefined>
  >;
}

export type LoopbackCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 403; readonly reason: string };

/**
 * Returns `true` if and only if `remoteAddress` is one of the exact loopback
 * socket peer addresses: `"127.0.0.1"`, `"::1"`, or `"::ffff:127.0.0.1"`.
 */
export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (typeof remoteAddress !== "string" || remoteAddress.length === 0) {
    return false;
  }
  return LOOPBACK_ADDRESSES.has(remoteAddress.toLowerCase());
}

/**
 * Returns `true` if and only if an HTTP `Host` header targets `localhost`,
 * `127.0.0.1`, or `[::1]` with an optional valid TCP port (`1..65535`).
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
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }
  }

  return true;
}

function isLoopbackOriginHeader(originHeader: string): boolean {
  if (originHeader.length === 0) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return false;
  }

  // Disallow trailing slashes or extra path separators (e.g. "http://localhost:5173/").
  if (originHeader.indexOf("/", parsed.protocol.length + 2) !== -1) {
    return false;
  }

  return isLoopbackHostHeader(parsed.host);
}

/**
 * Asserts that an incoming HTTP request originated from a genuine local loopback
 * TCP peer targeting a loopback `Host` (and loopback `Origin`, when present).
 *
 * Intentionally ignores `X-Forwarded-For`, `X-Forwarded-Host`, `X-Real-IP`,
 * `Forwarded`, and `X-Forwarded-Proto`.
 */
export function assertLoopbackRequest(
  req: LoopbackRequestLike
): LoopbackCheckResult {
  const remoteAddress = req.socket?.remoteAddress;
  if (!isLoopbackAddress(remoteAddress)) {
    return {
      ok: false,
      status: 403,
      reason: "Forbidden: non-loopback client address.",
    };
  }

  const rawHost = req.headers?.host;
  if (Array.isArray(rawHost)) {
    return {
      ok: false,
      status: 403,
      reason: "Forbidden: multiple Host headers are not permitted.",
    };
  }

  if (!isLoopbackHostHeader(rawHost)) {
    return {
      ok: false,
      status: 403,
      reason: "Forbidden: non-loopback Host header.",
    };
  }

  const rawOrigin = req.headers?.origin;
  if (rawOrigin !== undefined) {
    if (Array.isArray(rawOrigin) || !isLoopbackOriginHeader(rawOrigin)) {
      return {
        ok: false,
        status: 403,
        reason: "Forbidden: non-loopback Origin header.",
      };
    }
  }

  return { ok: true };
}
