import { PathEscapeError } from "@pev/core";
import type {
  ContractCheckResult,
  ExternalEvidenceSourceKind,
  ExternalTestCaseResult,
  ExternalVerificationSession,
  FeatureContextResult,
  IngestedExternalEvidence,
  SelectionSnapshot,
  StaticImpactReport,
  TransactionJournalEntry,
  VerificationEvidence,
  WriteAuditReport,
} from "@pev/protocol";
import { FeatureMapValidationError } from "./context-router.js";
import { EvidenceFileReadError } from "./report-packer.js";

export class ModeDisabledError extends Error {
  readonly code = "MODE_DISABLED" as const;
  readonly mode: string;

  constructor(mode: string, guidance: string) {
    super(`MODE_DISABLED (${mode}): ${guidance}`);
    this.name = "ModeDisabledError";
    this.mode = mode;
  }
}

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
    | "pev_audit_changes"
    | "pev_get_feature_context"
    | "pev_begin_external_verify"
    | "pev_ingest_check_report";
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<
      string,
      {
        type: "string" | "number" | "integer" | "boolean" | "array" | "object";
        description: string;
        enum?: readonly string[];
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
    idempotentHint: boolean;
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
      "Retrieve per-changeId (or external verificationId) VerificationEvidence including the 8-state status, multi-dimensional summaryDimensions (with active VerificationPlan, missingRequiredDimensions, and missingRequiredInvariants), baseline-diffed newErrors, suspectedLayoutAnomalies, and crossedFullReload. Note: checks_passed means no new runtime errors were observed, not that visual or product intent is complete.",
    inputSchema: {
      type: "object",
      properties: {
        changeId: {
          type: "string",
          description:
            "Unique changeId (or external verificationId from pev_begin_external_verify) to inspect.",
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
      "Run a post-hoc write audit flagging out-of-scope edits, package.json/lockfile modifications, deleted tests, @ts-ignore/as any escapes, and tiered advisory skill_sync_suggested hints. Explicitly post-hoc review only, NOT pre-execution enforcement.",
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
        changeId: {
          type: "string",
          description:
            "Optional changeId or verificationId to attach this post-hoc write_audit result into multi-dimensional verification evidence. When referencing a verificationId from pev_begin_external_verify, auditing diffs strictly against that session's file baseline snapshot.",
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
  {
    name: "pev_get_feature_context",
    description:
      "Deterministically route repository Feature Skills (.agent/skill/*.md) and verifiable invariants from .agent/skill/feature-map.json using the current selection or explicit file/route/components (with optional 1-hop Oxc static import graph enrichment). Strictly read-only, realpath-contained, quota-bounded, and tagged repo_advisory.",
    inputSchema: {
      type: "object",
      properties: {
        file: {
          type: "string",
          description:
            "Optional project-relative POSIX path to resolve (defaults to current selection anchor file).",
        },
        route: {
          type: "string",
          description:
            "Optional URL or route pathname to match against feature-map routes (defaults to active bound tab URL).",
        },
        components: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional component names to match against feature-map components (defaults to current selection ownerChain).",
        },
        includeContent: {
          type: "boolean",
          description:
            "Whether to include quota-bounded Skill markdown contents (default: true).",
        },
        includeImportGraph: {
          type: "boolean",
          description:
            "Whether to include 1-hop Oxc static import graph referrers when matching rules (default: true).",
        },
        maxSkills: {
          type: "integer",
          description:
            "Maximum number of matched Feature Skills to return (1-10, default: 5).",
          minimum: 1,
          maximum: 10,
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
    name: "pev_begin_external_verify",
    description:
      "Register a lightweight in-memory runtime observation baseline, capture a session-scoped file baseline snapshot, and resolve linked .agent/skill/feature-map.json invariants into an upfront VerificationPlan before an external Coding Agent edits watchedFiles. Returns a verificationId and plan (requiredDimensions, requiredInvariants, optionalDimensions, baselineVersion) for subsequent pev_get_verification, pev_ingest_check_report(contractFile), and pev_audit_changes(changeId) queries without cross-session drift. Performs ZERO disk writes and ZERO shell execution.",
    inputSchema: {
      type: "object",
      properties: {
        watchedFiles: {
          type: "array",
          items: { type: "string" },
          description:
            "Project-relative POSIX paths the external Agent expects to edit, used to enforce HMR file attribution.",
        },
        tabId: {
          type: "string",
          description:
            "Optional target browser tabId when multiple tabs are connected.",
        },
      },
      required: ["watchedFiles"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "pev_ingest_check_report",
    description:
      'Read-only ingestion of external test results and OpenAPI contract checks bound to worktreeRoot, live file SHA-256 hashes, and reportStartTime/mtime anti-forgery verification. Preferred usage: pass only {"changeId", "evidenceBundleFile"} produced by `pev report pack` (zero manual hashing). Also supports legacy inline fields (source, worktreeRoot, fileHashes, reportedAt, plus vitestJson or reportFile or tests or contractFile). Requires modes.contractAndTestEvidence=true; performs ZERO disk writes and ZERO shell execution.',
    inputSchema: {
      type: "object",
      properties: {
        changeId: {
          type: "string",
          description:
            "Target changeId or external verificationId to attach verified evidence to.",
        },
        evidenceBundleFile: {
          type: "string",
          description:
            'Recommended: project-relative path (e.g. ".pev/reports/bundle.json") to an atomic PevEvidenceBundle produced by `pev report pack`. Read-only and strictly realpath-contained inside projectRoot. When provided, source/worktreeRoot/fileHashes/reportedAt/vitestJson are loaded from the bundle.',
        },
        reportFile: {
          type: "string",
          description:
            'Optional project-relative path (e.g. ".pev/reports/vitest.json") to a raw Vitest --reporter=json file to read strictly read-only (realpath-contained). Mutually exclusive with evidenceBundleFile and vitestJson.',
        },
        source: {
          type: "string",
          enum: ["vitest_json", "openapi_diff", "structured_report"],
          description:
            'Evidence source kind (required unless evidenceBundleFile is provided): must be one of "vitest_json", "openapi_diff", or "structured_report".',
        },
        worktreeRoot: {
          type: "string",
          description:
            "Canonical worktree root where the test/contract check ran (required unless evidenceBundleFile is provided; verified against active projectRoot).",
        },
        fileHashes: {
          type: "object",
          description:
            "Map of project-relative POSIX file paths to 64-char SHA-256 hex digests verified against live disk (required unless evidenceBundleFile is provided).",
        },
        reportedAt: {
          type: "string",
          description:
            "ISO 8601 timestamp when the report was generated (required unless evidenceBundleFile is provided).",
        },
        startedAt: {
          type: "string",
          description:
            "Optional ISO 8601 timestamp when the external check/test started (checked against live disk file mtimeMs).",
        },
        reportStartTimeMs: {
          type: "number",
          description:
            "Optional epoch millisecond start time of the external test run (cross-checked against Vitest startTime and live disk file mtimeMs).",
        },
        tests: {
          type: "array",
          items: { type: "object" },
          description:
            "Optional structured ExternalTestCaseResult[] entries.",
        },
        vitestJson: {
          type: "string",
          description:
            "Optional raw Vitest --reporter=json output string (or parsed Vitest JSON object) parsed read-only without executing commands.",
        },
        contractCheck: {
          type: "object",
          description:
            "Optional pre-computed ContractCheckResult payload.",
        },
        contractFile: {
          type: "string",
          description:
            "Optional project-relative OpenAPI 3.x JSON path to diff read-only against the session baseline (when changeId is from pev_begin_external_verify) or Daemon startup baseline.",
        },
      },
      required: ["changeId"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
] as const;

export interface McpAuditRequest {
  allowedFiles: string[];
  files?: string[];
  changeId?: string;
}

export interface McpFeatureContextRequest {
  file?: string;
  route?: string;
  components?: string[];
  includeContent?: boolean;
  includeImportGraph?: boolean;
  maxSkills?: number;
}

export interface McpBeginExternalVerifyRequest {
  watchedFiles: string[];
  tabId?: string;
}

export interface McpIngestCheckReportRequest {
  changeId: string;
  /** Preferred M1 atomic evidence bundle path (strictly read-only, realpath-contained). */
  evidenceBundleFile?: string;
  /** Optional project-relative raw Vitest JSON report path (strictly read-only, realpath-contained). */
  reportFile?: string;
  source?: ExternalEvidenceSourceKind;
  worktreeRoot?: string;
  fileHashes?: Record<string, string>;
  reportedAt?: string;
  startedAt?: string;
  reportStartTimeMs?: number;
  tests?: ExternalTestCaseResult[];
  vitestJson?: string;
  contractCheck?: ContractCheckResult;
  contractFile?: string;
}

export interface McpIngestCheckReportResult {
  ingested: IngestedExternalEvidence;
  verification: VerificationEvidence;
}

export interface McpDaemonContext {
  getSelection(): SelectionSnapshot | null;
  getImpact(file: string): StaticImpactReport;
  getVerificationEvidence(changeId: string): VerificationEvidence;
  getJournalEntries(limit?: number): Promise<TransactionJournalEntry[]>;
  auditChanges(input: McpAuditRequest): Promise<WriteAuditReport>;
  getFeatureContext?(
    input: McpFeatureContextRequest
  ): Promise<FeatureContextResult>;
  beginExternalVerification?(
    input: McpBeginExternalVerifyRequest
  ): ExternalVerificationSession | Promise<ExternalVerificationSession>;
  ingestCheckReport?(
    input: McpIngestCheckReportRequest
  ): Promise<McpIngestCheckReportResult>;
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
  version: "0.2.0",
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

            let changeId: string | undefined;
            if (args.changeId !== undefined) {
              if (typeof args.changeId !== "string" || args.changeId.trim().length === 0) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "changeId" must be a non-empty string.'
                  ),
                };
              }
              changeId = args.changeId.trim();
            }

            const report = await context.auditChanges({
              allowedFiles: args.allowedFiles,
              ...(files !== undefined ? { files } : {}),
              ...(changeId !== undefined ? { changeId } : {}),
            });
            return {
              statusCode: 200,
              body: makeToolResult(id, report, {
                ...report,
              }),
            };
          }

          case "pev_get_feature_context": {
            if (!context.getFeatureContext) {
              return {
                statusCode: 200,
                body: makeToolError(
                  id,
                  "pev_get_feature_context is not enabled on this daemon context."
                ),
              };
            }
            const req: McpFeatureContextRequest = {};
            if (args.file !== undefined) {
              if (typeof args.file !== "string" || args.file.trim().length === 0) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "file" must be a non-empty string.'
                  ),
                };
              }
              req.file = args.file;
            }
            if (args.route !== undefined) {
              if (typeof args.route !== "string" || args.route.trim().length === 0) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "route" must be a non-empty string.'
                  ),
                };
              }
              req.route = args.route;
            }
            if (args.components !== undefined) {
              if (!isStringArray(args.components)) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "components" must be an array of non-empty strings.'
                  ),
                };
              }
              req.components = args.components;
            }
            if (args.includeContent !== undefined) {
              if (typeof args.includeContent !== "boolean") {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "includeContent" must be a boolean.'
                  ),
                };
              }
              req.includeContent = args.includeContent;
            }
            if (args.includeImportGraph !== undefined) {
              if (typeof args.includeImportGraph !== "boolean") {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "includeImportGraph" must be a boolean.'
                  ),
                };
              }
              req.includeImportGraph = args.includeImportGraph;
            }
            if (args.maxSkills !== undefined) {
              if (
                typeof args.maxSkills !== "number" ||
                !Number.isInteger(args.maxSkills) ||
                args.maxSkills < 1 ||
                args.maxSkills > 10
              ) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "maxSkills" must be an integer between 1 and 10.'
                  ),
                };
              }
              req.maxSkills = args.maxSkills;
            }

            const result = await context.getFeatureContext(req);
            return {
              statusCode: 200,
              body: makeToolResult(id, result, {
                ...result,
              }),
            };
          }

          case "pev_begin_external_verify": {
            if (!context.beginExternalVerification) {
              return {
                statusCode: 200,
                body: makeToolError(
                  id,
                  "pev_begin_external_verify is not enabled on this daemon context."
                ),
              };
            }
            if (
              !isStringArray(args.watchedFiles) ||
              args.watchedFiles.length === 0
            ) {
              return {
                statusCode: 200,
                body: makeError(
                  id,
                  JSON_RPC_INVALID_PARAMS,
                  'Invalid params: pev_begin_external_verify requires a non-empty "watchedFiles" array of path strings.'
                ),
              };
            }
            let tabId: string | undefined;
            if (args.tabId !== undefined) {
              if (typeof args.tabId !== "string" || args.tabId.trim().length === 0) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "tabId" must be a non-empty string.'
                  ),
                };
              }
              tabId = args.tabId.trim();
            }

            const session = await context.beginExternalVerification(
              tabId !== undefined
                ? { watchedFiles: args.watchedFiles, tabId }
                : { watchedFiles: args.watchedFiles }
            );
            return {
              statusCode: 200,
              body: makeToolResult(id, session, {
                ...session,
              }),
            };
          }

          case "pev_ingest_check_report": {
            if (!context.ingestCheckReport) {
              return {
                statusCode: 200,
                body: makeToolError(
                  id,
                  "pev_ingest_check_report is not enabled on this daemon context."
                ),
              };
            }
            if (
              typeof args.changeId !== "string" ||
              args.changeId.trim().length === 0
            ) {
              return {
                statusCode: 200,
                body: makeError(
                  id,
                  JSON_RPC_INVALID_PARAMS,
                  'Invalid params: "changeId" must be a non-empty string.'
                ),
              };
            }

            let contractFile: string | undefined;
            if (args.contractFile !== undefined) {
              if (
                typeof args.contractFile !== "string" ||
                args.contractFile.trim().length === 0
              ) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "contractFile" must be a non-empty string.'
                  ),
                };
              }
              contractFile = args.contractFile.trim();
            }

            let ingestReq: McpIngestCheckReportRequest;

            if (args.evidenceBundleFile !== undefined) {
              if (
                typeof args.evidenceBundleFile !== "string" ||
                args.evidenceBundleFile.trim().length === 0
              ) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "evidenceBundleFile" must be a non-empty project-relative path string (e.g. ".pev/reports/bundle.json").'
                  ),
                };
              }
              const conflictingInlineFields = (
                [
                  "reportFile",
                  "source",
                  "worktreeRoot",
                  "fileHashes",
                  "reportedAt",
                  "startedAt",
                  "reportStartTimeMs",
                  "tests",
                  "vitestJson",
                  "contractCheck",
                ] as const
              ).filter((field) => args[field] !== undefined);
              if (conflictingInlineFields.length > 0) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    `Invalid params: when passing "evidenceBundleFile", omit inline fields (${conflictingInlineFields.join(", ")}). Only "changeId", "evidenceBundleFile", and optional "contractFile" are needed.`
                  ),
                };
              }
              ingestReq = {
                changeId: args.changeId.trim(),
                evidenceBundleFile: args.evidenceBundleFile.trim(),
                ...(contractFile !== undefined ? { contractFile } : {}),
              };
            } else {
              const missingInline: string[] = [];
              if (args.source === undefined) missingInline.push("source");
              if (args.worktreeRoot === undefined) missingInline.push("worktreeRoot");
              if (args.fileHashes === undefined) missingInline.push("fileHashes");
              if (args.reportedAt === undefined) missingInline.push("reportedAt");
              if (missingInline.length > 0) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    `Invalid params: pass either "evidenceBundleFile" (recommended, generated by \`pev report pack\`) OR all inline provenance fields ("source", "worktreeRoot", "fileHashes", "reportedAt"). Missing: ${missingInline.join(", ")}. Valid "source" values: "vitest_json", "openapi_diff", "structured_report".`
                  ),
                };
              }
              if (
                args.source !== "vitest_json" &&
                args.source !== "openapi_diff" &&
                args.source !== "structured_report"
              ) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    `Invalid params: "source" must be one of "vitest_json", "openapi_diff", or "structured_report" (received ${JSON.stringify(args.source)}).`
                  ),
                };
              }
              if (
                typeof args.worktreeRoot !== "string" ||
                args.worktreeRoot.trim().length === 0
              ) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "worktreeRoot" must be a non-empty workspace path string.'
                  ),
                };
              }
              if (!isRecord(args.fileHashes)) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "fileHashes" must be an object mapping project-relative file paths to 64-char SHA-256 hex strings.'
                  ),
                };
              }
              if (
                typeof args.reportedAt !== "string" ||
                args.reportedAt.trim().length === 0
              ) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: "reportedAt" must be a non-empty ISO 8601 timestamp string.'
                  ),
                };
              }

              const fileHashes: Record<string, string> = {};
              for (const [k, v] of Object.entries(args.fileHashes)) {
                if (typeof v !== "string") {
                  return {
                    statusCode: 200,
                    body: makeError(
                      id,
                      JSON_RPC_INVALID_PARAMS,
                      `Invalid params: fileHashes["${k}"] must be a SHA-256 hex string.`
                    ),
                  };
                }
                fileHashes[k] = v;
              }

              ingestReq = {
                changeId: args.changeId.trim(),
                source: args.source,
                worktreeRoot: args.worktreeRoot,
                fileHashes,
                reportedAt: args.reportedAt,
                ...(contractFile !== undefined ? { contractFile } : {}),
              };

              if (args.startedAt !== undefined) {
                if (
                  typeof args.startedAt !== "string" ||
                  args.startedAt.trim().length === 0
                ) {
                  return {
                    statusCode: 200,
                    body: makeError(
                      id,
                      JSON_RPC_INVALID_PARAMS,
                      'Invalid params: "startedAt" must be a non-empty ISO 8601 timestamp string.'
                    ),
                  };
                }
                ingestReq.startedAt = args.startedAt.trim();
              }

              if (args.reportStartTimeMs !== undefined) {
                if (
                  typeof args.reportStartTimeMs !== "number" ||
                  !Number.isFinite(args.reportStartTimeMs) ||
                  args.reportStartTimeMs <= 0
                ) {
                  return {
                    statusCode: 200,
                    body: makeError(
                      id,
                      JSON_RPC_INVALID_PARAMS,
                      'Invalid params: "reportStartTimeMs" must be a positive finite epoch millisecond number.'
                    ),
                  };
                }
                ingestReq.reportStartTimeMs = args.reportStartTimeMs;
              }

              if (args.reportFile !== undefined && args.vitestJson !== undefined) {
                return {
                  statusCode: 200,
                  body: makeError(
                    id,
                    JSON_RPC_INVALID_PARAMS,
                    'Invalid params: pass either "reportFile" or "vitestJson", not both.'
                  ),
                };
              }

              if (args.reportFile !== undefined) {
                if (
                  typeof args.reportFile !== "string" ||
                  args.reportFile.trim().length === 0
                ) {
                  return {
                    statusCode: 200,
                    body: makeError(
                      id,
                      JSON_RPC_INVALID_PARAMS,
                      'Invalid params: "reportFile" must be a non-empty project-relative path string.'
                    ),
                  };
                }
                ingestReq.reportFile = args.reportFile.trim();
              }

              if (args.tests !== undefined) {
                if (!Array.isArray(args.tests)) {
                  return {
                    statusCode: 200,
                    body: makeError(
                      id,
                      JSON_RPC_INVALID_PARAMS,
                      'Invalid params: "tests" must be an array.'
                    ),
                  };
                }
                ingestReq.tests = args.tests as ExternalTestCaseResult[];
              }
              if (args.vitestJson !== undefined) {
                if (typeof args.vitestJson === "string") {
                  ingestReq.vitestJson = args.vitestJson;
                } else if (isRecord(args.vitestJson)) {
                  ingestReq.vitestJson = JSON.stringify(args.vitestJson);
                } else {
                  return {
                    statusCode: 200,
                    body: makeError(
                      id,
                      JSON_RPC_INVALID_PARAMS,
                      'Invalid params: "vitestJson" must be a Vitest JSON string or parsed JSON object.'
                    ),
                  };
                }
              }
              if (args.contractCheck !== undefined) {
                if (!isRecord(args.contractCheck)) {
                  return {
                    statusCode: 200,
                    body: makeError(
                      id,
                      JSON_RPC_INVALID_PARAMS,
                      'Invalid params: "contractCheck" must be an object.'
                    ),
                  };
                }
                ingestReq.contractCheck =
                  args.contractCheck as unknown as ContractCheckResult;
              }
            }

            const ingestResult = await context.ingestCheckReport(ingestReq);
            return {
              statusCode: 200,
              body: makeToolResult(id, ingestResult, {
                ...ingestResult,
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
        if (
          error instanceof PathEscapeError ||
          error instanceof ModeDisabledError ||
          error instanceof FeatureMapValidationError ||
          error instanceof EvidenceFileReadError
        ) {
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
