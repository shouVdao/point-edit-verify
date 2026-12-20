import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { PathEscapeError } from "@pev/core";
import type {
  ApplyPlanResult,
  DaemonHealthResponse,
  EditOperationPayload,
  EditPlan,
  ObservationDeliveryFailure,
  PlanResult,
  RuntimeBaseline,
  RuntimeInstance,
  RuntimeObservation,
  SelectionSnapshot,
  SessionBootstrapResponse,
  SourceAnchor,
  StaticImpactReport,
  TabHeartbeatResponse,
  TransactionJournalEntry,
  UndoResult,
  VerificationEvidence,
} from "@pev/protocol";
import { VerificationSessionConflictError } from "./verification-session-store.js";
import {
  handleMcpJsonRpcPayload,
  type McpDaemonContext,
} from "./mcp-handler.js";
import {
  BrowserSessionStore,
  PEV_CSRF_HEADER,
  PEV_PROXY_SECRET_HEADER,
  PEV_SESSION_COOKIE_NAME,
  extractBearerToken,
  formatSessionCookieHeader,
  getSingleHeader,
  hasBearerAuthorization,
  isLoopbackHostHeader,
  isLoopbackRequest,
  parseCookies,
  timingSafeEqualString,
  validateOriginHeader,
} from "./security.js";

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB
const SAFE_CHANGE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export interface TabHeartbeatInput {
  tabId: string;
  documentId: string;
  pageGeneration: number;
  url: string;
  deliveryFailures?: ObservationDeliveryFailure[];
}

export interface SelectionRequestInput {
  anchor: SourceAnchor;
  instance: RuntimeInstance;
  observedInstances: number;
}

export interface PlanRequestInput {
  changeId?: string;
  anchor: SourceAnchor;
  observedInstances: number;
  confirmSharedSource?: boolean;
  payload: EditOperationPayload;
}

export interface ApplyRequestInput {
  plan: EditPlan;
  baseline?: RuntimeBaseline;
}

export type ApplyEditResult =
  | {
      ok: true;
      apply: ApplyPlanResult;
      verification: VerificationEvidence | null;
    }
  | {
      ok: false;
      code: "FORGED_OR_UNKNOWN_PLAN" | "PATH_OUT_OF_ROOT";
      message: string;
    };

export interface DaemonServerController extends McpDaemonContext {
  readonly projectId: string;
  readonly mcpToken: string;
  readonly proxySecret: string;
  readonly requireProxySecret: boolean;
  readonly sessions: BrowserSessionStore;
  getAllowedOrigins(): Set<string>;
  resolveViteOrigin(requestOrigin: string): string;
  getHealth(): DaemonHealthResponse;
  loadBootScript(): Promise<string>;
  heartbeatTab(input: TabHeartbeatInput): TabHeartbeatResponse;
  removeTab(tabId: string): {
    ok: true;
    removed: boolean;
    connectedTabIds: string[];
  };
  recordSelection(input: SelectionRequestInput): Promise<{
    ok: true;
    selection: SelectionSnapshot;
    impact: StaticImpactReport;
  }>;
  planEdit(input: PlanRequestInput): Promise<PlanResult>;
  applyEdit(input: ApplyRequestInput): Promise<ApplyEditResult>;
  undoEdit(changeId: string): Promise<UndoResult>;
  captureVerificationBaseline(baseline: RuntimeBaseline): VerificationEvidence;
  observeVerification(
    changeId: string,
    observation: RuntimeObservation
  ): VerificationEvidence;
  observeVerificationWithResult?(
    changeId: string,
    observation: RuntimeObservation
  ): {
    accepted: boolean;
    rejectionReason?: string;
    evidence: VerificationEvidence;
  };
}

class RequestBodyError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "RequestBodyError";
    this.statusCode = statusCode;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSafeChangeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    SAFE_CHANGE_ID_PATTERN.test(value)
  );
}

function isValidRange(value: unknown): value is readonly [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number" &&
    Number.isInteger(value[0]) &&
    Number.isInteger(value[1]) &&
    value[0] >= 0 &&
    value[1] >= value[0]
  );
}

function isValidSourceAnchor(value: unknown): value is SourceAnchor {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.sourceId) &&
    isNonEmptyString(value.framework) &&
    isNonEmptyString(value.file) &&
    typeof value.fileHash === "string" &&
    isValidRange(value.range) &&
    typeof value.fingerprint === "string" &&
    (value.confidence === "exact_ast" ||
      value.confidence === "owner_stack" ||
      value.confidence === "sourcemap_line")
  );
}

function isValidRuntimeInstance(value: unknown): value is RuntimeInstance {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.instanceId) &&
    isNonEmptyString(value.sourceId) &&
    isNonEmptyString(value.tabId) &&
    isNonEmptyString(value.documentId) &&
    Array.isArray(value.ownerChain) &&
    isRecord(value.rect)
  );
}

function isValidEditOperationPayload(
  value: unknown
): value is EditOperationPayload {
  if (!isRecord(value) || typeof value.operation !== "string") {
    return false;
  }
  switch (value.operation) {
    case "replace_class_token":
      return typeof value.nextToken === "string";
    case "replace_style_property":
      return (
        isNonEmptyString(value.property) &&
        (typeof value.nextValue === "string" ||
          typeof value.nextValue === "number")
      );
    case "replace_text":
      return typeof value.nextText === "string";
    default:
      return false;
  }
}

function isValidEditPlan(value: unknown): value is EditPlan {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isSafeChangeId(value.changeId) &&
    isNonEmptyString(value.anchorId) &&
    isNonEmptyString(value.file) &&
    typeof value.baseFileHash === "string" &&
    isValidRange(value.targetRange) &&
    typeof value.expectedText === "string" &&
    typeof value.replacement === "string" &&
    (value.operation === "replace_class_token" ||
      value.operation === "replace_style_property" ||
      value.operation === "replace_text") &&
    (value.scope === "instance" ||
      value.scope === "shared_source" ||
      value.scope === "unknown") &&
    typeof value.observedInstances === "number" &&
    Number.isInteger(value.observedInstances) &&
    value.observedInstances >= 0 &&
    typeof value.description === "string" &&
    typeof value.createdAt === "string"
  );
}

function isValidRuntimeBaseline(value: unknown): value is RuntimeBaseline {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isSafeChangeId(value.changeId) &&
    isNonEmptyString(value.tabId) &&
    isNonEmptyString(value.documentId) &&
    typeof value.pageGeneration === "number" &&
    Number.isInteger(value.pageGeneration) &&
    value.pageGeneration >= 0 &&
    isNonEmptyString(value.capturedAt) &&
    Array.isArray(value.expectedFiles) &&
    value.expectedFiles.every((f) => typeof f === "string") &&
    isRecord(value.viewport) &&
    typeof value.viewport.width === "number" &&
    Number.isFinite(value.viewport.width) &&
    value.viewport.width > 0 &&
    typeof value.viewport.height === "number" &&
    Number.isFinite(value.viewport.height) &&
    value.viewport.height > 0 &&
    Array.isArray(value.existingFingerprints) &&
    value.existingFingerprints.length <= 512 &&
    value.existingFingerprints.every((fp) => typeof fp === "string")
  );
}

function isValidObservationSequence(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.documentGeneration === "number" &&
    Number.isInteger(value.documentGeneration) &&
    value.documentGeneration >= 0 &&
    typeof value.updateRound === "number" &&
    Number.isInteger(value.updateRound) &&
    value.updateRound >= 0 &&
    typeof value.eventSeq === "number" &&
    Number.isInteger(value.eventSeq) &&
    value.eventSeq >= 0
  );
}

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const MAX_APPLIED_FILE_HASHES = 256;
const MAX_HEARTBEAT_DELIVERY_FAILURES = 16;
const MAX_DELIVERY_FAILURE_REASON_LENGTH = 500;

function isValidAppliedFileHashes(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_APPLIED_FILE_HASHES) {
    return false;
  }
  for (const [key, hash] of entries) {
    if (
      key.trim().length === 0 ||
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype"
    ) {
      return false;
    }
    if (typeof hash !== "string" || !SHA256_HEX_PATTERN.test(hash)) {
      return false;
    }
  }
  return true;
}

function isValidDeliveryFailure(
  value: unknown
): value is ObservationDeliveryFailure {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isSafeChangeId(value.verificationId) &&
    (value.kind === "retries_exhausted" ||
      value.kind === "ttl_expired" ||
      value.kind === "queue_capacity_evicted") &&
    isValidObservationSequence(value.sequence) &&
    typeof value.attempts === "number" &&
    Number.isInteger(value.attempts) &&
    value.attempts >= 0 &&
    value.attempts <= 1000 &&
    typeof value.reason === "string" &&
    value.reason.trim().length > 0 &&
    value.reason.length <= MAX_DELIVERY_FAILURE_REASON_LENGTH &&
    isNonEmptyString(value.failedAt) &&
    value.failedAt.length <= 64
  );
}

function isValidRuntimeObservation(value: unknown): value is RuntimeObservation {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.tabId) &&
    isNonEmptyString(value.documentId) &&
    typeof value.pageGeneration === "number" &&
    Number.isInteger(value.pageGeneration) &&
    value.pageGeneration >= 0 &&
    isNonEmptyString(value.observedAt) &&
    typeof value.updateApplied === "boolean" &&
    (value.appliedFiles === undefined ||
      (Array.isArray(value.appliedFiles) &&
        value.appliedFiles.every((f) => typeof f === "string"))) &&
    (value.appliedFileHashes === undefined ||
      isValidAppliedFileHashes(value.appliedFileHashes)) &&
    typeof value.crossedFullReload === "boolean" &&
    (value.sequence === undefined ||
      isValidObservationSequence(value.sequence)) &&
    Array.isArray(value.events)
  );
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string | string[]>
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function sendEmpty(
  res: ServerResponse,
  statusCode: number,
  extraHeaders?: Record<string, string>
): void {
  res.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end();
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new RequestBodyError(413, "Request payload exceeds maximum size.");
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(req);
  if (raw.trim().length === 0) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new RequestBodyError(400, "Invalid JSON request body.");
  }
}

function decodePathParam(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded.trim().length === 0 || decoded.includes("/") || decoded.includes("\0")) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

type MatchedRoute =
  | { kind: "health" }
  | { kind: "boot_js" }
  | { kind: "mcp" }
  | { kind: "api_session_bootstrap" }
  | { kind: "api_tabs_heartbeat" }
  | { kind: "api_tabs_delete"; tabId: string }
  | { kind: "api_selection_get" }
  | { kind: "api_selection_post" }
  | { kind: "api_plan" }
  | { kind: "api_apply" }
  | { kind: "api_undo" }
  | { kind: "api_journal" }
  | { kind: "api_verify_baseline" }
  | { kind: "api_verify_observe" }
  | { kind: "api_verify_get"; changeId: string }
  | { kind: "api_impact" }
  | { kind: "method_not_allowed"; allow: string }
  | { kind: "not_found" };

/**
 * Strict route allowlist matcher.
 * Never exposes generic file read/write or command execution endpoints.
 */
function matchRoute(method: string, pathname: string): MatchedRoute {
  if (pathname === "/health") {
    return method === "GET"
      ? { kind: "health" }
      : { kind: "method_not_allowed", allow: "GET" };
  }

  if (pathname === "/boot.js") {
    return method === "GET" || method === "HEAD"
      ? { kind: "boot_js" }
      : { kind: "method_not_allowed", allow: "GET, HEAD" };
  }

  if (pathname === "/mcp") {
    return method === "POST"
      ? { kind: "mcp" }
      : { kind: "method_not_allowed", allow: "POST" };
  }

  if (pathname === "/api/session/bootstrap") {
    return method === "POST"
      ? { kind: "api_session_bootstrap" }
      : { kind: "method_not_allowed", allow: "POST" };
  }

  if (pathname === "/api/tabs/heartbeat") {
    return method === "POST"
      ? { kind: "api_tabs_heartbeat" }
      : { kind: "method_not_allowed", allow: "POST" };
  }

  if (pathname.startsWith("/api/tabs/")) {
    const rest = pathname.slice("/api/tabs/".length);
    if (rest.length > 0 && !rest.includes("/")) {
      return method === "DELETE"
        ? { kind: "api_tabs_delete", tabId: rest }
        : { kind: "method_not_allowed", allow: "DELETE" };
    }
    return { kind: "not_found" };
  }

  if (pathname === "/api/selection") {
    if (method === "GET") {
      return { kind: "api_selection_get" };
    }
    if (method === "POST") {
      return { kind: "api_selection_post" };
    }
    return { kind: "method_not_allowed", allow: "GET, POST" };
  }

  if (pathname === "/api/plan") {
    return method === "POST"
      ? { kind: "api_plan" }
      : { kind: "method_not_allowed", allow: "POST" };
  }

  if (pathname === "/api/apply") {
    return method === "POST"
      ? { kind: "api_apply" }
      : { kind: "method_not_allowed", allow: "POST" };
  }

  if (pathname === "/api/undo") {
    return method === "POST"
      ? { kind: "api_undo" }
      : { kind: "method_not_allowed", allow: "POST" };
  }

  if (pathname === "/api/journal") {
    return method === "GET"
      ? { kind: "api_journal" }
      : { kind: "method_not_allowed", allow: "GET" };
  }

  if (pathname === "/api/verify/baseline") {
    return method === "POST"
      ? { kind: "api_verify_baseline" }
      : { kind: "method_not_allowed", allow: "POST" };
  }

  if (pathname === "/api/verify/observe") {
    return method === "POST"
      ? { kind: "api_verify_observe" }
      : { kind: "method_not_allowed", allow: "POST" };
  }

  if (pathname.startsWith("/api/verify/")) {
    const rest = pathname.slice("/api/verify/".length);
    if (rest.length > 0 && !rest.includes("/")) {
      return method === "GET"
        ? { kind: "api_verify_get", changeId: rest }
        : { kind: "method_not_allowed", allow: "GET" };
    }
    return { kind: "not_found" };
  }

  if (pathname === "/api/impact") {
    return method === "GET"
      ? { kind: "api_impact" }
      : { kind: "method_not_allowed", allow: "GET" };
  }

  return { kind: "not_found" };
}

function checkBrowserChannelSecurity(
  req: IncomingMessage,
  controller: DaemonServerController,
  options: { requireOrigin: boolean; requireSession: boolean }
):
  | { ok: true; origin?: string }
  | { ok: false; statusCode: number; error: string } {
  // Strict channel isolation: MCP Bearer tokens MUST NEVER be accepted on /api/* routes.
  if (hasBearerAuthorization(req.headers.authorization)) {
    return {
      ok: false,
      statusCode: 403,
      error: "Forbidden: Bearer token authentication is not permitted on browser /api/* routes.",
    };
  }

  // Defense in depth against cross-site browser requests.
  const secFetchSite = getSingleHeader(req.headers["sec-fetch-site"]);
  if (secFetchSite && secFetchSite.toLowerCase() === "cross-site") {
    return {
      ok: false,
      statusCode: 403,
      error: "Forbidden: cross-site requests are blocked.",
    };
  }

  // Proxy secret verification when enabled.
  if (controller.requireProxySecret) {
    const providedProxySecret = getSingleHeader(
      req.headers[PEV_PROXY_SECRET_HEADER]
    );
    if (!timingSafeEqualString(providedProxySecret, controller.proxySecret)) {
      return {
        ok: false,
        statusCode: 403,
        error: "Forbidden: invalid or missing X-PEV-Proxy-Secret.",
      };
    }
  }

  const allowedOrigins = controller.getAllowedOrigins();
  const hasOriginHeader = req.headers.origin !== undefined;
  let validatedOrigin: string | undefined;

  if (options.requireOrigin || hasOriginHeader) {
    const originCheck = validateOriginHeader(req.headers.origin, allowedOrigins);
    if (!originCheck.ok) {
      return {
        ok: false,
        statusCode: 403,
        error: `Forbidden: ${originCheck.reason}`,
      };
    }
    validatedOrigin = originCheck.origin;
  }

  if (options.requireSession) {
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = cookies[PEV_SESSION_COOKIE_NAME];
    const csrfToken = getSingleHeader(req.headers[PEV_CSRF_HEADER]);
    const session = controller.sessions.validate(sessionId, csrfToken);
    if (!session) {
      return {
        ok: false,
        statusCode: 403,
        error: "Forbidden: valid pev_session cookie and matching X-PEV-CSRF header are required.",
      };
    }
  }

  return validatedOrigin !== undefined
    ? { ok: true, origin: validatedOrigin }
    : { ok: true };
}

/**
 * Creates the loopback-only HTTP server for Point. Edit. Verify. Daemon with strict channel
 * isolation between public loopback endpoints, browser `/api/*` endpoints, and
 * external MCP `POST /mcp`.
 */
export function createDaemonHttpServer(
  controller: DaemonServerController
): Server {
  return http.createServer((req, res) => {
    void handleHttpRequest(req, res, controller).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof RequestBodyError) {
        sendJson(res, error.statusCode, { ok: false, error: error.message });
        return;
      }
      if (error instanceof PathEscapeError) {
        sendJson(res, 403, {
          ok: false,
          code: "PATH_OUT_OF_ROOT",
          message: error.message,
        });
        return;
      }
      if (error instanceof VerificationSessionConflictError) {
        sendJson(res, 409, {
          ok: false,
          code: error.code,
          error: error.message,
        });
        return;
      }
      const message =
        error instanceof Error ? error.message : "Internal server error";
      sendJson(res, 500, { ok: false, error: message });
    });
  });
}

async function handleHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  controller: DaemonServerController
): Promise<void> {
  // 1. Real TCP socket loopback guard — completely ignores X-Forwarded-* headers.
  if (!isLoopbackRequest(req)) {
    sendJson(res, 403, {
      ok: false,
      error: "Forbidden: Point. Edit. Verify. Daemon only accepts direct loopback connections.",
    });
    return;
  }

  // 2. Strict loopback Host header guard — blocks DNS-rebinding on EVERY route.
  if (!isLoopbackHostHeader(getSingleHeader(req.headers.host))) {
    sendJson(res, 403, {
      ok: false,
      error: "Forbidden: Point. Edit. Verify. Daemon requires a valid loopback Host header.",
    });
    return;
  }

  const method = (req.method ?? "GET").toUpperCase();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
  } catch {
    sendJson(res, 400, { ok: false, error: "Malformed request URL." });
    return;
  }

  // 2. Strict route allowlist dispatch.
  const route = matchRoute(method, parsedUrl.pathname);

  if (route.kind === "not_found") {
    sendJson(res, 404, { ok: false, error: "Not found." });
    return;
  }

  if (route.kind === "method_not_allowed") {
    sendJson(
      res,
      405,
      { ok: false, error: `Method ${method} not allowed.` },
      { Allow: route.allow }
    );
    return;
  }

  // 3. Public loopback endpoints (zero secrets exposed).
  if (route.kind === "health") {
    sendJson(res, 200, controller.getHealth());
    return;
  }

  if (route.kind === "boot_js") {
    try {
      const script = await controller.loadBootScript();
      const bodyBuffer = Buffer.from(script, "utf8");
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Content-Length": String(bodyBuffer.byteLength),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      if (method === "HEAD") {
        res.end();
      } else {
        res.end(bodyBuffer);
      }
    } catch (error: unknown) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to load overlay boot script.";
      if (method === "HEAD") {
        const errBody = Buffer.from(
          JSON.stringify({ ok: false, error: message }),
          "utf8"
        );
        res.writeHead(503, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": String(errBody.byteLength),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end();
      } else {
        sendJson(res, 503, { ok: false, error: message });
      }
    }
    return;
  }

  // 4. Isolated MCP Streamable HTTP channel (`POST /mcp`).
  if (route.kind === "mcp") {
    // Reject browser session cookie auth if Bearer token is absent or invalid.
    const bearerToken = extractBearerToken(req.headers.authorization);
    if (!timingSafeEqualString(bearerToken ?? undefined, controller.mcpToken)) {
      sendJson(
        res,
        401,
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32001,
            message:
              "Unauthorized: valid MCP Authorization Bearer token is required (browser cookie auth is rejected on /mcp).",
          },
        },
        { "WWW-Authenticate": 'Bearer realm="pev-mcp"' }
      );
      return;
    }

    const rawBody = await readRawBody(req);
    const result = await handleMcpJsonRpcPayload(rawBody, controller);
    if (result.body === undefined) {
      sendEmpty(res, result.statusCode);
      return;
    }
    sendJson(res, result.statusCode, result.body);
    return;
  }

  // 5. Browser channel bootstrap (`POST /api/session/bootstrap`).
  if (route.kind === "api_session_bootstrap") {
    const authCheck = checkBrowserChannelSecurity(req, controller, {
      requireOrigin: true,
      requireSession: false,
    });
    if (!authCheck.ok) {
      sendJson(res, authCheck.statusCode, { ok: false, error: authCheck.error });
      return;
    }

    const origin = authCheck.origin!;
    const session = controller.sessions.createSession(origin);
    const payload: SessionBootstrapResponse = {
      ok: true,
      csrfToken: session.csrfToken,
      projectId: controller.projectId,
      viteOrigin: controller.resolveViteOrigin(origin),
    };

    sendJson(res, 200, payload, {
      "Set-Cookie": formatSessionCookieHeader(session.sessionId),
    });
    return;
  }

  // 6. All other Browser `/api/*` endpoints require session cookie + CSRF + origin/proxy checks.
  // State-changing browser requests (POST/DELETE/PUT/PATCH) MUST ALWAYS carry a valid loopback Origin header.
  const browserCheck = checkBrowserChannelSecurity(req, controller, {
    requireOrigin: method !== "GET" && method !== "HEAD",
    requireSession: true,
  });
  if (!browserCheck.ok) {
    sendJson(res, browserCheck.statusCode, {
      ok: false,
      error: browserCheck.error,
    });
    return;
  }

  switch (route.kind) {
    case "api_tabs_heartbeat": {
      const body = await readJsonBody(req);
      if (
        !isRecord(body) ||
        !isNonEmptyString(body.tabId) ||
        !isNonEmptyString(body.documentId) ||
        typeof body.pageGeneration !== "number" ||
        !Number.isInteger(body.pageGeneration) ||
        body.pageGeneration < 0 ||
        typeof body.url !== "string"
      ) {
        sendJson(res, 400, {
          ok: false,
          error:
            "Invalid heartbeat payload: expected { tabId, documentId, pageGeneration, url }.",
        });
        return;
      }

      let deliveryFailures: ObservationDeliveryFailure[] | undefined;
      if (body.deliveryFailures !== undefined) {
        if (
          !Array.isArray(body.deliveryFailures) ||
          body.deliveryFailures.length > MAX_HEARTBEAT_DELIVERY_FAILURES ||
          !body.deliveryFailures.every((item) => isValidDeliveryFailure(item))
        ) {
          sendJson(res, 400, {
            ok: false,
            error:
              "Invalid deliveryFailures in heartbeat payload: expected bounded array of ObservationDeliveryFailure entries.",
          });
          return;
        }
        deliveryFailures = body.deliveryFailures;
      }

      const result = controller.heartbeatTab({
        tabId: body.tabId,
        documentId: body.documentId,
        pageGeneration: body.pageGeneration,
        url: body.url,
        ...(deliveryFailures ? { deliveryFailures } : {}),
      });
      sendJson(res, 200, result);
      return;
    }

    case "api_tabs_delete": {
      const tabId = decodePathParam(route.tabId);
      if (!tabId) {
        sendJson(res, 400, { ok: false, error: "Invalid tabId." });
        return;
      }
      sendJson(res, 200, controller.removeTab(tabId));
      return;
    }

    case "api_selection_get": {
      sendJson(res, 200, { ok: true, selection: controller.getSelection() });
      return;
    }

    case "api_selection_post": {
      const body = await readJsonBody(req);
      if (
        !isRecord(body) ||
        !isValidSourceAnchor(body.anchor) ||
        !isValidRuntimeInstance(body.instance)
      ) {
        sendJson(res, 400, {
          ok: false,
          error:
            "Invalid selection payload: expected valid { anchor, instance, observedInstances }.",
        });
        return;
      }

      let observedInstances = 1;
      if (body.observedInstances !== undefined) {
        if (
          typeof body.observedInstances !== "number" ||
          !Number.isInteger(body.observedInstances) ||
          body.observedInstances < 0
        ) {
          sendJson(res, 400, {
            ok: false,
            error: "Invalid observedInstances: expected non-negative integer.",
          });
          return;
        }
        observedInstances = body.observedInstances;
      }

      try {
        const result = await controller.recordSelection({
          anchor: body.anchor,
          instance: body.instance,
          observedInstances,
        });
        sendJson(res, 200, result);
      } catch (error: unknown) {
        if (error instanceof PathEscapeError) {
          sendJson(res, 403, {
            ok: false,
            code: "PATH_OUT_OF_ROOT",
            message: error.message,
          });
          return;
        }
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          sendJson(res, 404, {
            ok: false,
            code: "FILE_NOT_FOUND",
            message: `Source file "${body.anchor.file}" does not exist.`,
          });
          return;
        }
        throw error;
      }
      return;
    }

    case "api_plan": {
      const body = await readJsonBody(req);
      if (
        !isRecord(body) ||
        !isValidSourceAnchor(body.anchor) ||
        !isValidEditOperationPayload(body.payload) ||
        typeof body.observedInstances !== "number" ||
        !Number.isInteger(body.observedInstances) ||
        body.observedInstances < 0
      ) {
        sendJson(res, 400, {
          ok: false,
          error:
            "Invalid plan payload: expected { changeId?, anchor, observedInstances, confirmSharedSource?, payload }.",
        });
        return;
      }

      if (body.changeId !== undefined && !isSafeChangeId(body.changeId)) {
        sendJson(res, 400, {
          ok: false,
          error: "Invalid changeId format.",
        });
        return;
      }

      if (
        body.confirmSharedSource !== undefined &&
        typeof body.confirmSharedSource !== "boolean"
      ) {
        sendJson(res, 400, {
          ok: false,
          error: "confirmSharedSource must be a boolean.",
        });
        return;
      }

      const planResult = await controller.planEdit({
        ...(body.changeId !== undefined ? { changeId: body.changeId } : {}),
        anchor: body.anchor,
        observedInstances: body.observedInstances,
        ...(body.confirmSharedSource !== undefined
          ? { confirmSharedSource: body.confirmSharedSource }
          : {}),
        payload: body.payload,
      });

      const statusCode =
        !planResult.ok && planResult.code === "PATH_OUT_OF_ROOT" ? 403 : 200;
      sendJson(res, statusCode, planResult);
      return;
    }

    case "api_apply": {
      const body = await readJsonBody(req);
      if (!isRecord(body) || !isValidEditPlan(body.plan)) {
        sendJson(res, 400, {
          ok: false,
          error: "Invalid apply payload: expected { plan, baseline? }.",
        });
        return;
      }

      let baseline: RuntimeBaseline | undefined;
      if (body.baseline !== undefined) {
        if (!isValidRuntimeBaseline(body.baseline)) {
          sendJson(res, 400, {
            ok: false,
            error: "Invalid runtime baseline in apply payload.",
          });
          return;
        }
        if (body.baseline.changeId !== body.plan.changeId) {
          sendJson(res, 400, {
            ok: false,
            error: "baseline.changeId must match plan.changeId.",
          });
          return;
        }
        baseline = body.baseline;
      }

      const result = await controller.applyEdit(
        baseline !== undefined
          ? { plan: body.plan, baseline }
          : { plan: body.plan }
      );
      if (!result.ok) {
        sendJson(res, 403, {
          ok: false,
          code: result.code,
          message: result.message,
        });
        return;
      }
      const statusCode =
        !result.apply.ok && result.apply.code === "PATH_OUT_OF_ROOT" ? 403 : 200;
      sendJson(res, statusCode, {
        apply: result.apply,
        verification: result.verification,
      });
      return;
    }

    case "api_undo": {
      const body = await readJsonBody(req);
      if (!isRecord(body) || !isSafeChangeId(body.changeId)) {
        sendJson(res, 400, {
          ok: false,
          error: "Invalid undo payload: expected { changeId }.",
        });
        return;
      }

      const undoResult = await controller.undoEdit(body.changeId);
      const statusCode =
        !undoResult.ok && undoResult.code === "PATH_OUT_OF_ROOT" ? 403 : 200;
      sendJson(res, statusCode, undoResult);
      return;
    }

    case "api_journal": {
      const limitParam = parsedUrl.searchParams.get("limit");
      let limit: number | undefined;
      if (limitParam !== null) {
        const parsedLimit = Number(limitParam);
        if (
          !Number.isInteger(parsedLimit) ||
          parsedLimit < 1 ||
          parsedLimit > 200
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'Query parameter "limit" must be an integer between 1 and 200.',
          });
          return;
        }
        limit = parsedLimit;
      }
      const entries: TransactionJournalEntry[] =
        await controller.getJournalEntries(limit);
      sendJson(res, 200, { ok: true, entries });
      return;
    }

    case "api_verify_baseline": {
      const body = await readJsonBody(req);
      if (!isValidRuntimeBaseline(body)) {
        sendJson(res, 400, {
          ok: false,
          error: "Invalid RuntimeBaseline payload.",
        });
        return;
      }
      const evidence = controller.captureVerificationBaseline(body);
      sendJson(res, 200, { ok: true, evidence });
      return;
    }

    case "api_verify_observe": {
      const body = await readJsonBody(req);
      if (
        !isRecord(body) ||
        !isSafeChangeId(body.changeId) ||
        !isValidRuntimeObservation(body.observation)
      ) {
        sendJson(res, 400, {
          ok: false,
          error:
            "Invalid observation payload: expected { changeId, observation }.",
        });
        return;
      }
      if (controller.observeVerificationWithResult) {
        const result = controller.observeVerificationWithResult(
          body.changeId,
          body.observation
        );
        sendJson(res, 200, {
          ok: true,
          accepted: result.accepted,
          ...(result.rejectionReason !== undefined
            ? { rejectionReason: result.rejectionReason }
            : {}),
          evidence: result.evidence,
        });
        return;
      }
      const evidence = controller.observeVerification(
        body.changeId,
        body.observation
      );
      sendJson(res, 200, { ok: true, accepted: true, evidence });
      return;
    }

    case "api_verify_get": {
      const changeId = decodePathParam(route.changeId);
      if (!changeId || !isSafeChangeId(changeId)) {
        sendJson(res, 400, { ok: false, error: "Invalid changeId." });
        return;
      }
      const evidence = controller.getVerificationEvidence(changeId);
      sendJson(res, 200, { ok: true, evidence });
      return;
    }

    case "api_impact": {
      const file = parsedUrl.searchParams.get("file");
      if (!file || file.trim().length === 0) {
        sendJson(res, 400, {
          ok: false,
          error: 'Missing required query parameter "file".',
        });
        return;
      }
      const impact = controller.getImpact(file);
      sendJson(res, 200, { ok: true, impact });
      return;
    }
  }
}
