import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
  DaemonMcpHttpClient,
  type JsonRpcError,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./client.js";
import { discoverRunningDaemon } from "./discovery.js";
import { MCP_PROTOCOL_VERSION, PEV_MCP_TOOLS } from "./tools.js";

export type {
  JsonRpcError,
  JsonRpcId,
  JsonRpcRequest,
  JsonRpcResponse,
} from "./client.js";

export interface StdioMcpBridgeOptions {
  cwd: string;
  input: Readable;
  output: Writable;
  discoverDaemon?: typeof discoverRunningDaemon;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface StdioMcpBridge {
  close(): void;
  readonly closed: Promise<void>;
}

const SERVER_INFO = {
  name: "pev-mcp",
  version: "0.2.0",
} as const;

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null || typeof value === "string" || typeof value === "number"
  );
}

function makeErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown
): JsonRpcResponse {
  const error: JsonRpcError =
    data !== undefined ? { code, message, data } : { code, message };
  return {
    jsonrpc: "2.0",
    id,
    error,
  };
}

function makeToolErrorResult(id: JsonRpcId, message: string): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: message,
        },
      ],
    },
  };
}

/**
 * Stateless stdio JSON-RPC 2.0 MCP bridge forwarding tool invocations to the
 * local project Point. Edit. Verify. Daemon over Streamable HTTP using the isolated mcpToken.
 */
export function createStdioMcpBridge(
  options: StdioMcpBridgeOptions
): StdioMcpBridge {
  const discover = options.discoverDaemon ?? discoverRunningDaemon;
  const discoverOptions = {
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };

  let isClosed = false;
  let queue: Promise<void> = Promise.resolve();

  const rl = readline.createInterface({
    input: options.input,
    crlfDelay: Infinity,
    terminal: false,
  });

  const writeResponse = (response: JsonRpcResponse): void => {
    if (options.output.destroyed || options.output.writableEnded) {
      return;
    }
    options.output.write(`${JSON.stringify(response)}\n`);
  };

  const handleRequest = async (
    request: JsonRpcRequest & { id: JsonRpcId }
  ): Promise<JsonRpcResponse> => {
    switch (request.method) {
      case "initialize": {
        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: {},
            },
            serverInfo: SERVER_INFO,
          },
        };
      }

      case "ping": {
        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {},
        };
      }

      case "tools/list": {
        const discovery = await discover(options.cwd, discoverOptions);
        if (discovery.ok) {
          try {
            const client = new DaemonMcpHttpClient({
              port: discovery.registration.port,
              mcpToken: discovery.registration.mcpToken,
              ...discoverOptions,
            });
            const remote = await client.send({
              jsonrpc: "2.0",
              id: request.id,
              method: "tools/list",
              ...(request.params !== undefined ? { params: request.params } : {}),
            });
            if (remote.result !== undefined) {
              return {
                jsonrpc: "2.0",
                id: request.id,
                result: remote.result,
              };
            }
          } catch {
            // Fall back to static Point. Edit. Verify. MCP tool schema list below.
          }
        }

        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            tools: PEV_MCP_TOOLS,
          },
        };
      }

      case "tools/call": {
        if (
          !isRecord(request.params) ||
          typeof request.params.name !== "string" ||
          request.params.name.trim().length === 0
        ) {
          return makeErrorResponse(
            request.id,
            JSON_RPC_INVALID_PARAMS,
            "Invalid params: tools/call requires a non-empty tool name."
          );
        }

        const discovery = await discover(options.cwd, discoverOptions);
        if (!discovery.ok) {
          return makeToolErrorResult(request.id, discovery.guidance);
        }

        try {
          const client = new DaemonMcpHttpClient({
            port: discovery.registration.port,
            mcpToken: discovery.registration.mcpToken,
            ...discoverOptions,
          });
          const remote = await client.send({
            jsonrpc: "2.0",
            id: request.id,
            method: "tools/call",
            params: request.params,
          });

          if (remote.error !== undefined) {
            return {
              jsonrpc: "2.0",
              id: request.id,
              error: remote.error,
            };
          }

          return {
            jsonrpc: "2.0",
            id: request.id,
            result: remote.result,
          };
        } catch (error: unknown) {
          const message =
            error instanceof Error
              ? error.message
              : "Failed to forward tool call to Point. Edit. Verify. Daemon.";
          return makeToolErrorResult(request.id, message);
        }
      }

      default: {
        return makeErrorResponse(
          request.id,
          JSON_RPC_METHOD_NOT_FOUND,
          `Method not found: ${request.method}`
        );
      }
    }
  };

  const processLine = async (line: string): Promise<void> => {
    if (line.trim().length === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeResponse(
        makeErrorResponse(
          null,
          JSON_RPC_PARSE_ERROR,
          "Parse error: invalid JSON."
        )
      );
      return;
    }

    if (
      !isRecord(parsed) ||
      parsed.jsonrpc !== "2.0" ||
      typeof parsed.method !== "string" ||
      parsed.method.length === 0
    ) {
      const responseId =
        isRecord(parsed) && isJsonRpcId(parsed.id) ? parsed.id : null;
      writeResponse(
        makeErrorResponse(
          responseId,
          JSON_RPC_INVALID_REQUEST,
          "Invalid Request: expected JSON-RPC 2.0 request object."
        )
      );
      return;
    }

    // Notifications omit `id` and MUST NOT receive a response per JSON-RPC 2.0.
    if (!("id" in parsed) || parsed.id === undefined) {
      return;
    }

    if (!isJsonRpcId(parsed.id)) {
      writeResponse(
        makeErrorResponse(
          null,
          JSON_RPC_INVALID_REQUEST,
          "Invalid Request: id must be a string, number, or null."
        )
      );
      return;
    }

    const request: JsonRpcRequest & { id: JsonRpcId } = {
      jsonrpc: "2.0",
      id: parsed.id,
      method: parsed.method,
      ...("params" in parsed ? { params: parsed.params } : {}),
    };

    const response = await handleRequest(request);
    writeResponse(response);
  };

  rl.on("line", (line: string) => {
    queue = queue.then(async () => {
      await processLine(line);
    });
  });

  const closed = new Promise<void>((resolve) => {
    rl.once("close", () => {
      isClosed = true;
      void queue.finally(() => {
        resolve();
      });
    });
  });

  return {
    close(): void {
      if (!isClosed) {
        isClosed = true;
        rl.close();
      }
    },
    closed,
  };
}
