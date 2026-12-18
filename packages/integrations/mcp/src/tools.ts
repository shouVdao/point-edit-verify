export const MCP_PROTOCOL_VERSION = "2025-03-26" as const;

export interface McpJsonSchemaProperty {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description: string;
  items?: {
    type: "string" | "number" | "integer" | "boolean" | "object";
  };
  minimum?: number;
  maximum?: number;
}

export interface McpToolInputSchema {
  type: "object";
  properties: Record<string, McpJsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: PevMcpToolName;
  description: string;
  inputSchema: McpToolInputSchema;
  annotations?: McpToolAnnotations;
}

export type PevMcpToolName =
  | "pev_get_selection"
  | "pev_get_impact"
  | "pev_get_verification"
  | "pev_get_journal"
  | "pev_audit_changes";

/**
 * Read-only context and post-hoc review MCP tools exposed by Point. Edit. Verify. v0.1.
 */
export const PEV_MCP_TOOLS: readonly McpToolDefinition[] = [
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
