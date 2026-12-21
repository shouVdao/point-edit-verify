import type {
  ApplyPlanResult,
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

export type { TabHeartbeatResponse };

export const PEV_API_BASE_PATH = "/__pev/api";
export const PEV_CSRF_HEADER = "X-PEV-CSRF";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface PevApiClientOptions {
  /** Base relative API path on the same origin. Defaults to "/__pev/api". */
  basePath?: string;
  /** Optional custom fetch implementation (primarily for deterministic unit tests). */
  fetchImpl?: FetchLike;
}

export interface TabHeartbeatRequest {
  tabId: string;
  documentId: string;
  pageGeneration: number;
  url: string;
  deliveryFailures?: ObservationDeliveryFailure[];
}

export interface VerifyBaselineResponse {
  ok: true;
  evidence: VerificationEvidence;
}

export interface ReportSelectionRequest {
  anchor: SourceAnchor;
  instance: RuntimeInstance;
  observedInstances: number;
}

export interface ReportSelectionResponse {
  ok: true;
  selection: SelectionSnapshot;
  impact: StaticImpactReport;
}

export interface CreatePlanRequest {
  changeId?: string;
  anchor: SourceAnchor;
  observedInstances: number;
  confirmSharedSource?: boolean;
  payload: EditOperationPayload;
}

export interface ApplyPlanRequest {
  plan: EditPlan;
  baseline?: RuntimeBaseline;
}

export interface ApplyPlanEndpointResponse {
  apply: ApplyPlanResult;
  verification?: VerificationEvidence;
}

export interface JournalResponse {
  ok: true;
  entries: TransactionJournalEntry[];
}

export interface VerifyObservationResponse {
  ok: true;
  evidence: VerificationEvidence;
  accepted?: boolean;
  rejectionReason?: string;
}

export interface VerifyStatusResponse {
  ok: true;
  evidence: VerificationEvidence;
}

export class PevApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "PevApiError";
    this.status = status;
    this.body = body;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSessionBootstrapResponse(
  value: unknown
): value is SessionBootstrapResponse {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.ok === true &&
    typeof value.csrfToken === "string" &&
    value.csrfToken.length > 0 &&
    typeof value.projectId === "string" &&
    typeof value.viteOrigin === "string"
  );
}

function normalizeBasePath(basePath: string): string {
  const trimmed = basePath.trim();
  if (trimmed.length === 0) {
    return PEV_API_BASE_PATH;
  }
  // Security guard: enforce same-origin relative path, never absolute cross-origin URLs
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed) || trimmed.startsWith("//")) {
    throw new Error("PevApiClient basePath must be a same-origin relative path.");
  }
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeadingSlash.replace(/\/+$/, "");
}

async function parseJsonSafely(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { rawText: text };
  }
}

/**
 * Same-origin Point. Edit. Verify. daemon API client for the browser overlay and Crash Rescue bar.
 *
 * SECURITY INVARIANT:
 * - The session CSRF token is kept strictly inside the ES private field `#csrfToken`.
 * - It is NEVER written to window, globalThis, localStorage, sessionStorage,
 *   DOM attributes, cookies, or URL query parameters.
 * - Every request uses `credentials: "same-origin"` so the daemon's
 *   `HttpOnly; SameSite=Strict; Path=/__pev` session cookie is sent automatically.
 */
export class PevApiClient {
  readonly #basePath: string;
  readonly #fetchImpl: FetchLike | undefined;
  #csrfToken: string | null = null;
  #projectId: string | null = null;
  #viteOrigin: string | null = null;
  #bootstrapInFlight: Promise<SessionBootstrapResponse> | null = null;

  constructor(options: PevApiClientOptions = {}) {
    this.#basePath = normalizeBasePath(options.basePath ?? PEV_API_BASE_PATH);
    this.#fetchImpl = options.fetchImpl;
  }

  get projectId(): string | null {
    return this.#projectId;
  }

  get viteOrigin(): string | null {
    return this.#viteOrigin;
  }

  get isBootstrapped(): boolean {
    return this.#csrfToken !== null;
  }

  #resolveFetch(): FetchLike {
    if (this.#fetchImpl) {
      return this.#fetchImpl;
    }
    if (typeof globalThis.fetch !== "function") {
      throw new Error("Global fetch API is unavailable in this environment.");
    }
    return (input, init) => globalThis.fetch(input, init);
  }

  #url(subpath: string): string {
    const normalizedSub = subpath.startsWith("/") ? subpath : `/${subpath}`;
    return `${this.#basePath}${normalizedSub}`;
  }

  /**
   * Performs the protected same-origin session bootstrap handshake.
   * Receives an HttpOnly session cookie from the daemon and retains `csrfToken`
   * strictly in private memory.
   */
  async bootstrap(): Promise<SessionBootstrapResponse> {
    if (this.#bootstrapInFlight) {
      return this.#bootstrapInFlight;
    }

    const promise = (async (): Promise<SessionBootstrapResponse> => {
      const fetchFn = this.#resolveFetch();
      const response = await fetchFn(this.#url("/session/bootstrap"), {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      });

      const payload = await parseJsonSafely(response);
      if (!response.ok || !isSessionBootstrapResponse(payload)) {
        const message =
          isRecord(payload) && typeof payload.message === "string"
            ? payload.message
            : `Point. Edit. Verify. session bootstrap failed with HTTP ${response.status}`;
        throw new PevApiError(response.status, message, payload);
      }

      this.#csrfToken = payload.csrfToken;
      this.#projectId = payload.projectId;
      this.#viteOrigin = payload.viteOrigin;

      return {
        ok: true,
        csrfToken: "", // Never leak token back out if callers inspect the return object
        projectId: payload.projectId,
        viteOrigin: payload.viteOrigin,
      };
    })();

    this.#bootstrapInFlight = promise;
    try {
      return await promise;
    } finally {
      if (this.#bootstrapInFlight === promise) {
        this.#bootstrapInFlight = null;
      }
    }
  }

  /**
   * Clears the in-memory CSRF token (e.g. on destroy or session reset).
   */
  resetSession(): void {
    this.#csrfToken = null;
  }

  async #authenticatedFetch(
    method: "GET" | "POST" | "DELETE",
    subpath: string,
    body?: unknown,
    options: { keepalive?: boolean; retried?: boolean } = {}
  ): Promise<{ response: Response; data: unknown }> {
    if (this.#csrfToken === null) {
      await this.bootstrap();
    }

    const csrfToken = this.#csrfToken;
    if (csrfToken === null) {
      throw new PevApiError(401, "Point. Edit. Verify. session has not been bootstrapped.");
    }

    const headers: Record<string, string> = {
      [PEV_CSRF_HEADER]: csrfToken,
    };

    const init: RequestInit = {
      method,
      credentials: "same-origin",
      headers,
      ...(options.keepalive ? { keepalive: true } : {}),
    };

    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    const fetchFn = this.#resolveFetch();
    const response = await fetchFn(this.#url(subpath), init);

    // Retry once if session cookie / CSRF token expired (e.g. daemon restart)
    if ((response.status === 401 || response.status === 403) && !options.retried) {
      this.#csrfToken = null;
      await this.bootstrap();
      return this.#authenticatedFetch(method, subpath, body, {
        ...options,
        retried: true,
      });
    }

    const data = await parseJsonSafely(response);
    return { response, data };
  }

  #assertOkResponse<T>(response: Response, data: unknown, context: string): T {
    if (!response.ok) {
      const message =
        isRecord(data) && typeof data.message === "string"
          ? data.message
          : `${context} failed with HTTP ${response.status}`;
      throw new PevApiError(response.status, message, data);
    }
    return data as T;
  }

  async heartbeatTab(input: TabHeartbeatRequest): Promise<TabHeartbeatResponse> {
    const payload: TabHeartbeatRequest = {
      tabId: input.tabId,
      documentId: input.documentId,
      pageGeneration: input.pageGeneration,
      url: input.url,
      ...(input.deliveryFailures && input.deliveryFailures.length > 0
        ? { deliveryFailures: input.deliveryFailures }
        : {}),
    };
    const { response, data } = await this.#authenticatedFetch(
      "POST",
      "/tabs/heartbeat",
      payload
    );
    return this.#assertOkResponse<TabHeartbeatResponse>(
      response,
      data,
      "Tab heartbeat"
    );
  }

  async unregisterTab(
    tabId: string,
    options: { keepalive?: boolean } = {}
  ): Promise<void> {
    if (this.#csrfToken === null) {
      return;
    }
    const { response, data } = await this.#authenticatedFetch(
      "DELETE",
      `/tabs/${encodeURIComponent(tabId)}`,
      undefined,
      { keepalive: options.keepalive }
    );
    if (!response.ok && response.status !== 404) {
      const message =
        isRecord(data) && typeof data.message === "string"
          ? data.message
          : `Unregister tab failed with HTTP ${response.status}`;
      throw new PevApiError(response.status, message, data);
    }
  }

  async reportSelection(
    input: ReportSelectionRequest
  ): Promise<ReportSelectionResponse> {
    const { response, data } = await this.#authenticatedFetch(
      "POST",
      "/selection",
      input
    );
    return this.#assertOkResponse<ReportSelectionResponse>(
      response,
      data,
      "Selection report"
    );
  }

  async createPlan(input: CreatePlanRequest): Promise<PlanResult> {
    const { response, data } = await this.#authenticatedFetch(
      "POST",
      "/plan",
      input
    );
    if (isRecord(data) && typeof data.ok === "boolean") {
      if (data.ok === true && isRecord(data.plan)) {
        return data as unknown as PlanResult;
      }
      if (data.ok === false && typeof data.code === "string") {
        return data as unknown as PlanResult;
      }
    }
    return this.#assertOkResponse<PlanResult>(response, data, "Create plan");
  }

  async applyPlan(input: ApplyPlanRequest): Promise<ApplyPlanEndpointResponse> {
    const { response, data } = await this.#authenticatedFetch(
      "POST",
      "/apply",
      input
    );
    if (isRecord(data) && isRecord(data.apply) && typeof data.apply.ok === "boolean") {
      return data as unknown as ApplyPlanEndpointResponse;
    }
    return this.#assertOkResponse<ApplyPlanEndpointResponse>(
      response,
      data,
      "Apply plan"
    );
  }

  async undo(changeId: string): Promise<UndoResult> {
    const { response, data } = await this.#authenticatedFetch("POST", "/undo", {
      changeId,
    });
    if (isRecord(data) && typeof data.ok === "boolean") {
      if (data.ok === true) {
        return data as unknown as UndoResult;
      }
      if (data.ok === false && typeof data.code === "string") {
        return data as unknown as UndoResult;
      }
    }
    return this.#assertOkResponse<UndoResult>(response, data, "L1 Undo");
  }

  async getJournal(): Promise<JournalResponse> {
    const { response, data } = await this.#authenticatedFetch("GET", "/journal");
    return this.#assertOkResponse<JournalResponse>(
      response,
      data,
      "Fetch journal"
    );
  }

  async reportBaseline(
    baseline: RuntimeBaseline
  ): Promise<VerifyBaselineResponse> {
    const { response, data } = await this.#authenticatedFetch(
      "POST",
      "/verify/baseline",
      baseline
    );
    return this.#assertOkResponse<VerifyBaselineResponse>(
      response,
      data,
      "Report runtime baseline"
    );
  }

  async reportObservation(
    changeId: string,
    observation: RuntimeObservation
  ): Promise<VerifyObservationResponse> {
    const { response, data } = await this.#authenticatedFetch(
      "POST",
      "/verify/observe",
      {
        changeId,
        observation,
      }
    );
    const payload = this.#assertOkResponse<VerifyObservationResponse>(
      response,
      data,
      "Report runtime observation"
    );
    if (
      !isRecord(payload) ||
      payload.ok !== true ||
      !isRecord(payload.evidence)
    ) {
      const message =
        isRecord(payload) && typeof payload.message === "string"
          ? payload.message
          : isRecord(payload) && typeof payload.error === "string"
            ? payload.error
            : `Report runtime observation returned malformed payload (HTTP ${response.status})`;
      throw new PevApiError(response.status, message, data);
    }
    const accepted = payload.accepted !== false;
    const rejectionReason =
      typeof payload.rejectionReason === "string" &&
      payload.rejectionReason.trim().length > 0
        ? payload.rejectionReason.trim()
        : undefined;
    return {
      ok: true,
      accepted,
      ...(rejectionReason !== undefined ? { rejectionReason } : {}),
      evidence: payload.evidence as unknown as VerificationEvidence,
    };
  }

  async getVerification(changeId: string): Promise<VerifyStatusResponse> {
    const { response, data } = await this.#authenticatedFetch(
      "GET",
      `/verify/${encodeURIComponent(changeId)}`
    );
    return this.#assertOkResponse<VerifyStatusResponse>(
      response,
      data,
      "Fetch verification evidence"
    );
  }
}
