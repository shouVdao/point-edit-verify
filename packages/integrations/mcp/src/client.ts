import { MCP_PROTOCOL_VERSION } from "./tools.js";

export type JsonRpcId = string | number | null;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export interface DaemonMcpHttpClientOptions {
  port: number;
  mcpToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class DaemonMcpHttpError extends Error {
  readonly status?: number;
  readonly jsonRpcError?: JsonRpcError;

  constructor(
    message: string,
    options?: { status?: number; jsonRpcError?: JsonRpcError }
  ) {
    super(message);
    this.name = "DaemonMcpHttpError";
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.jsonRpcError !== undefined) {
      this.jsonRpcError = options.jsonRpcError;
    }
  }
}

const DEFAULT_CLIENT_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null || typeof value === "string" || typeof value === "number"
  );
}

function isJsonRpcError(value: unknown): value is JsonRpcError {
  return (
    isRecord(value) &&
    typeof value.code === "number" &&
    typeof value.message === "string"
  );
}

export function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  if (!isRecord(value)) {
    return false;
  }
  if (value.jsonrpc !== "2.0" || !isJsonRpcId(value.id)) {
    return false;
  }
  const hasResult = "result" in value && value.result !== undefined;
  const hasError = "error" in value && value.error !== undefined;
  if (hasResult === hasError) {
    return false;
  }
  if (hasError && !isJsonRpcError(value.error)) {
    return false;
  }
  return true;
}

/**
 * Parses a Streamable HTTP `text/event-stream` response body and extracts all
 * JSON-RPC 2.0 response frames (ignoring comments and non-response notifications).
 */
export function parseSseJsonRpcResponses(sseBody: string): JsonRpcResponse[] {
  const normalized = sseBody.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = normalized.split(/\n\n+/);
  const responses: JsonRpcResponse[] = [];

  for (const block of blocks) {
    if (block.trim().length === 0) {
      continue;
    }

    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) {
        // SSE comment line
        continue;
      }
      if (line.startsWith("data:")) {
        const rawValue = line.slice("data:".length);
        dataLines.push(
          rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue
        );
      }
    }

    if (dataLines.length === 0) {
      continue;
    }

    const payloadText = dataLines.join("\n").trim();
    if (payloadText.length === 0) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadText);
    } catch {
      continue;
    }

    if (isJsonRpcResponse(parsed)) {
      responses.push(parsed);
    }
  }

  return responses;
}

function normalizeContentType(headerValue: string | null): string {
  if (!headerValue) {
    return "";
  }
  const [mediaType = ""] = headerValue.split(";");
  return mediaType.trim().toLowerCase();
}

/**
 * Loopback-only Streamable HTTP client for communicating with a Point. Edit. Verify. Daemon's
 * `/mcp` endpoint using the isolated `mcpToken` bearer credential.
 */
export class DaemonMcpHttpClient {
  readonly endpointUrl: string;
  private readonly mcpToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: DaemonMcpHttpClientOptions) {
    if (
      !Number.isInteger(options.port) ||
      options.port < 1 ||
      options.port > 65_535
    ) {
      throw new RangeError(
        `Invalid daemon port: ${String(options.port)}. Expected an integer between 1 and 65535.`
      );
    }

    if (
      typeof options.mcpToken !== "string" ||
      options.mcpToken.trim().length === 0 ||
      /[\r\n]/.test(options.mcpToken)
    ) {
      throw new Error(
        "Invalid mcpToken: expected a non-empty single-line token."
      );
    }

    // Security invariant: strictly loopback 127.0.0.1, never external hosts.
    this.endpointUrl = `http://127.0.0.1:${options.port}/mcp`;
    this.mcpToken = options.mcpToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_CLIENT_TIMEOUT_MS;
  }

  async send(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);
    timer.unref?.();

    let response: Response;
    try {
      response = await this.fetchImpl(this.endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${this.mcpToken}`,
          "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        },
        body: JSON.stringify(request),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new DaemonMcpHttpError(
        `Failed to contact Point. Edit. Verify. Daemon MCP endpoint at ${this.endpointUrl}: ${reason}`
      );
    } finally {
      clearTimeout(timer);
    }

    const contentType = normalizeContentType(
      response.headers.get("content-type")
    );

    if (!response.ok) {
      let jsonRpcError: JsonRpcError | undefined;
      if (contentType === "application/json") {
        try {
          const parsed: unknown = await response.json();
          if (isJsonRpcResponse(parsed) && parsed.error) {
            jsonRpcError = parsed.error;
          }
        } catch {
          // Ignore malformed error body; surface HTTP status below.
        }
      }

      throw new DaemonMcpHttpError(
        jsonRpcError
          ? `Daemon MCP error (${response.status}): ${jsonRpcError.message}`
          : `Daemon MCP endpoint returned HTTP ${response.status}.`,
        {
          status: response.status,
          ...(jsonRpcError ? { jsonRpcError } : {}),
        }
      );
    }

    if (contentType === "application/json") {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        throw new DaemonMcpHttpError(
          "Daemon MCP endpoint returned invalid JSON payload."
        );
      }

      if (!isJsonRpcResponse(parsed)) {
        throw new DaemonMcpHttpError(
          "Daemon MCP endpoint returned a non-JSON-RPC 2.0 response."
        );
      }

      return parsed;
    }

    if (contentType === "text/event-stream") {
      const bodyText = await response.text();
      const frames = parseSseJsonRpcResponses(bodyText);

      if (frames.length === 0) {
        throw new DaemonMcpHttpError(
          "Daemon MCP Streamable HTTP response contained no JSON-RPC response frame."
        );
      }

      if (request.id !== undefined) {
        const matched = frames.find((frame) => frame.id === request.id);
        if (matched) {
          return matched;
        }
      }

      const lastFrame = frames[frames.length - 1];
      if (!lastFrame) {
        throw new DaemonMcpHttpError(
          "Daemon MCP Streamable HTTP response contained no JSON-RPC response frame."
        );
      }
      return lastFrame;
    }

    throw new DaemonMcpHttpError(
      `Unsupported Content-Type from Daemon MCP endpoint: "${contentType || "missing"}".`
    );
  }

  async listTools(id: JsonRpcId = 1): Promise<JsonRpcResponse> {
    return this.send({
      jsonrpc: "2.0",
      id,
      method: "tools/list",
    });
  }

  async callTool(
    name: string,
    args?: Record<string, unknown>,
    id: JsonRpcId = 1
  ): Promise<JsonRpcResponse> {
    return this.send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: args !== undefined ? { name, arguments: args } : { name },
    });
  }
}
