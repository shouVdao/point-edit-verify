export const MCP_PROTOCOL_VERSION = "2025-03-26" as const;

export interface McpJsonSchemaProperty {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description: string;
  enum?: readonly string[];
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
  | "pev_audit_changes"
  | "pev_get_feature_context"
  | "pev_begin_external_verify"
  | "pev_ingest_check_report";

/**
 * Read-only context, post-hoc review, and lightweight observation session MCP tools
 * exposed by Point. Edit. Verify. v0.2 (zero arbitrary disk write or shell execution).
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
