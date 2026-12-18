import { PathEscapeError } from "@pev/core";
import type {
  SelectionSnapshot,
  StaticImpactReport,
  TransactionJournalEntry,
  VerificationEvidence,
  WriteAuditReport,
} from "@pev/protocol";

export const MCP_PROTOCOL_VERSION = "2025-03-26" as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export interface DaemonMcpToolDefinition {
  name:
    | "pev_get_selection"
    | "pev_get_impact"
    | "pev_get_verification"
    | "pev_get_journal"
    | "pev_audit_changes";
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<
      string,
      {
        type: "string" | "number" | "integer" | "boolean" | "array" | "object";
        description: string;
        items?: {
          type: "string" | "number" | "integer" | "boolean" | "object";
        };
        minimum?: number;
        maximum?: number;
      }
    >;
    required?: readonly string[];
    additionalProperties?: boolean;
  };
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
}

/**
 * Read-only context and post-hoc review MCP tools exposed on the daemon's
 * isolated `POST /mcp` Streamable HTTP channel.
 */
export const PEV_DAEMON_MCP_TOOLS: readonly DaemonMcpToolDefinition[] = [
  {
    name: "pev_get_selection",
    description:
      "Retrieve the currently selected element's SourceAnchor, RuntimeInstance (with type-only propsShape and zero raw prop values), and EditCapability.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "pev_get_impact",
    description:
      "Query static Oxc import graph referrers for a project-relative file. Static referrers are reported separately from live runtime observedInstances.",
    inputSchema: {
      type: "object",
      properties: {
        file: {
          type: "string",
          description:
            "Project-relative POSIX path of the source file to query in the static import graph.",
        },
      },
      required: ["file"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "pev_get_verification",
    description:
      "Retrieve per-changeId VerificationEvidence including the 7-state status, baseline-diffed newErrors, suspectedLayoutAnomalies, and crossedFullReload. Note: checks_passed means no new runtime errors were observed, not that visual or product intent is complete.",
    inputSchema: {
      type: "object",
      properties: {
        changeId: {
          type: "string",
          description: "Unique changeId of the edit transaction to inspect.",
        },
      },
      required: ["changeId"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "pev_get_journal",
    description:
      "List recent L1 edit transactions and their commit/revert statuses from the local transaction journal.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Maximum number of recent journal entries to return.",
          minimum: 1,
          maximum: 200,
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "pev_audit_changes",
    description:
      "Run a post-hoc write audit flagging out-of-scope edits, package.json/lockfile modifications, deleted tests, and @ts-ignore/as any escapes. Explicitly post-hoc review only, NOT pre-execution enforcement.",
    inputSchema: {
      type: "object",
      properties: {
        allowedFiles: {
          type: "array",
          items: { type: "string" },
          description:
            "Project-relative POSIX paths considered in-scope for the change.",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of specific project-relative POSIX files to audit.",
        },
      },
      required: ["allowedFiles"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
] as const;

export interface McpAuditRequest {
  allowedFiles: string[];
  files?: string[];
}

export interface McpDaemonContext {
  getSelection(): SelectionSnapshot | null;
  getImpact(file: string): StaticImpactReport;
  getVerificationEvidence(changeId: string): VerificationEvidence;
  getJournalEntries(limit?: number): Promise<TransactionJournalEntry[]>;
  auditChanges(input: McpAuditRequest): Promise<WriteAuditReport>;
}

export interface McpHandleResult {
  statusCode: number;
  body?: JsonRpcResponse;
}

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;

const SERVER_INFO = {
  name: "pev-daemon",
  version: "0.1.0",
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null || typeof value === "string" || typeof value === "number"
  );
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim().length > 0)
  );
}

function makeError(
  id: JsonRpcId,
  code: number,
  message: string
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
}

function makeToolResult(
  id: JsonRpcId,
  textPayload: unknown,
  structuredContent?: Record<string, unknown>
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify(textPayload, null, 2),
        },
      ],
      ...(structuredContent !== undefined ? { structuredContent } : {}),
    },
  };
}

function makeToolError(id: JsonRpcId, message: string): JsonRpcResponse {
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
 * Processes a single Streamable HTTP JSON-RPC 2.0 MCP request body against
 * the read-only/post-hoc Point. Edit. Verify. Daemon context.
 */
export async function handleMcpJsonRpcPayload(
  rawBody: string,
  context: McpDaemonContext
): Promise<McpHandleResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return {
      statusCode: 400,
      body: makeError(null, JSON_RPC_PARSE_ERROR, "Parse error: invalid JSON."),
    };
  }

  if (
    !isRecord(parsed) ||
    parsed.jsonrpc !== "2.0" ||
    typeof parsed.method !== "string" ||
    parsed.method.length === 0
  ) {
    const id = isRecord(parsed) && isJsonRpcId(parsed.id) ? parsed.id : null;
    return {
      statusCode: 400,
      body: makeError(
        id,
        JSON_RPC_INVALID_REQUEST,
        "Invalid Request: expected JSON-RPC 2.0 request object."
      ),
    };
  }

  // JSON-RPC notifications omit `id` and receive HTTP 202 Accepted with no body.
  if (!("id" in parsed) || parsed.id === undefined) {
    return { statusCode: 202 };
  }

  if (!isJsonRpcId(parsed.id)) {
    return {
      statusCode: 400,
      body: makeError(
        null,
        JSON_RPC_INVALID_REQUEST,
        "Invalid Request: id must be a string, number, or null."
      ),
    };
  }

  const id = parsed.id;
  const method = parsed.method;
  const params = parsed.params;

  switch (method) {
    case "initialize": {
      return {
        statusCode: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: {},
            },
            serverInfo: SERVER_INFO,
          },
        },
      };
    }

    case "ping": {
      return {
        statusCode: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {},
        },
      };
    }

    case "tools/list": {
      return {
        statusCode: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            tools: PEV_DAEMON_MCP_TOOLS,
          },
        },
      };
    }

    case "tools/call": {
      if (
        !isRecord(params) ||
        typeof params.name !== "string" ||
        params.name.trim().length === 0
      ) {
        return {
          statusCode: 200,
          body: makeError(
            id,
            JSON_RPC_INVALID_PARAMS,
            "Invalid params: tools/call requires a non-empty tool name."
          ),
        };
      }

      const rawArgs = params.arguments;
      if (rawArgs !== undefined && !isRecord(rawArgs)) {
        return {
          statusCode: 200,
          body: makeError(
            id,
            JSON_RPC_INVALID_PARAMS,
            "Invalid params: tool arguments must be a JSON object."
          ),
        };
      }
      const args: Record<string, unknown> = rawArgs ?? {};

      try {
        switch (params.name) {
          case "pev_get_selection": {
            const selection = context.getSelection();
            return {
              statusCode: 200,
              body: makeToolResult(id, selection, { selection }),
            };
          }

          case "pev_get_impact": {
            if (typeof args.file !== "string" || args.file.trim().length === 0) {
              return {
                statusCode: 200,
                body: makeError(
                  id,
                  JSON_RPC_INVALID_PARAMS,
                  'Invalid params: pev_get_impact requires a non-empty "file" string.'
                ),
              };
            }
            const impact = context.getImpact(args.file);
            return {
              statusCode: 200,
              body: makeToolResult(id, impact, {
                file: impact.file,
                referrers: impact.referrers,
                count: impact.count,
                scannedFiles: impact.scannedFiles,
              }),
            };
          }

          case "pev_get_verification": {
            if (
              typeof args.changeId !== "string" ||
              args.changeId.trim().length === 0
            ) {
              return {
                statusCode: 200,
                body: makeError(
                  id,
                  JSON_RPC_INVALID_PARAMS,
                  'Invalid params: pev_get_verification requires a non-empty "changeId" string.'
                ),
              };
            }
            const evidence = context.getVerificationEvidence(args.changeId);
            return {
              statusCode: 200,
              body: makeToolResult(id, evidence, {
                ...evidence,
              }),
            };
          }

          case "pev_get_journal": {
            let limit: number | undefined;
            if (args.limit !== undefined) {
              if (
                typeof args.limit !== "number" ||
                !Number.isInteger(args.limit) ||
                args.limit < 1 ||
                args.limit > 200
              ) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "limit" must be an integer between 1 and 200.'
                  ),
                };
              }
              limit = args.limit;
            }
            const entries = await context.getJournalEntries(limit);
            return {
              statusCode: 200,
              body: makeToolResult(id, { entries }, { entries }),
            };
          }

          case "pev_audit_changes": {
            if (!isStringArray(args.allowedFiles)) {
              return {
                statusCode: 200,
                body: makeError(
                  id,
                  JSON_RPC_INVALID_PARAMS,
                  'Invalid params: pev_audit_changes requires "allowedFiles" to be an array of non-empty path strings.'
                ),
              };
            }
            let files: string[] | undefined;
            if (args.files !== undefined) {
              if (!isStringArray(args.files)) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "files" must be an array of non-empty path strings.'
                  ),
                };
              }
              files = args.files;
            }

            const report = await context.auditChanges(
              files !== undefined
                ? { allowedFiles: args.allowedFiles, files }
                : { allowedFiles: args.allowedFiles }
            );
            return {
              statusCode: 200,
              body: makeToolResult(id, report, {
                ...report,
              }),
            };
          }

          default: {
            return {
              statusCode: 200,
              body: makeError(
                id,
                JSON_RPC_INVALID_PARAMS,
                `Unknown MCP tool: "${params.name}".`
              ),
            };
          }
        }
      } catch (error: unknown) {
        if (error instanceof PathEscapeError) {
          return {
            statusCode: 200,
            body: makeToolError(id, error.message),
          };
        }
        const message =
          error instanceof Error ? error.message : String(error);
        return {
          statusCode: 200,
          body: makeError(id, JSON_RPC_INTERNAL_ERROR, message),
        };
      }
    }

    default: {
      return {
        statusCode: 200,
        body: makeError(
          id,
          JSON_RPC_METHOD_NOT_FOUND,
          `Method not found: ${method}`
        ),
      };
    }
  }
}
