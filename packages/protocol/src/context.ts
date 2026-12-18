/**
 * Provenance of a feature-to-code or cross-layer relation edge.
 * Heuristic inferences must NEVER be presented as declared or runtime-observed truth.
 */
export type RelationSource =
  | "declared"
  | "static_analysis"
  | "runtime_observed"
  | "heuristic";

/**
 * Deterministic matching reason explaining why a Feature Skill was selected.
 */
export type FeatureMatchReason =
  | "file"
  | "owner_chain"
  | "route"
  | "import_graph_1hop";

/**
 * Structured verifiable business/architecture invariant linked to an existing check.
 * PEV maps and attributes verification evidence; it NEVER executes arbitrary shell commands via MCP.
 */
export interface VerifiableInvariantRef {
  id: string;
  description: string;
  severity: "warning" | "critical";
  verification?: {
    type: "test_id" | "test_command" | "manual";
    /** Non-executable correlation key matched against ingested read-only test reports. */
    testId?: string;
    /** Optional project-relative test file path for read-only report correlation. */
    testFile?: string;
    /** Human-readable reference command only — NEVER executed by PEV or MCP. */
    command?: string;
    executableByPev?: false;
  };
}

export interface FeatureMapValidationIssue {
  severity: "error" | "warning";
  path: string;
  message: string;
}

export interface FeatureMapValidationResult {
  valid: boolean;
  issues: FeatureMapValidationIssue[];
}

/**
 * Single deterministic routing rule inside `.agent/skill/feature-map.json`.
 */
export interface FeatureRouteRule {
  id: string;
  source?: RelationSource;
  description?: string;
  /** High-signal contract/security/invariant paths -> INVARIANT_SYNC_CHECK. */
  invariantFiles?: string[];
  /** Standard feature paths or directory prefixes (ending with "/") -> LOW_NOISE_HINT. */
  files?: string[];
  /** Component names matched against RuntimeInstance.ownerChain. */
  components?: string[];
  /** URL pathname prefixes matched against active TabRegistration.url. */
  routes?: string[];
  /** Verifiable invariants associated with this feature rule. */
  invariants?: VerifiableInvariantRef[];
  /** Project-relative POSIX paths inside skillDir (must end with ".md"). */
  skills: string[];
}

/**
 * Schema v1 configuration stored in `.agent/skill/feature-map.json`.
 */
export interface FeatureMapConfig {
  $schema?: string;
  version: 1;
  /** Defaults to ".agent/skill". Must resolve strictly inside projectRoot. */
  skillDir?: string;
  rules: FeatureRouteRule[];
}

/**
 * Single matched Feature Skill returned over read-only MCP (`pev_get_feature_context`).
 */
export interface MatchedFeatureSkill {
  /** Normalized project-relative POSIX path, e.g. ".agent/skill/security-loopback-auth.md". */
  path: string;
  ruleIds: string[];
  matchedBy: FeatureMatchReason[];
  source: RelationSource;
  /**
   * SHA-256 hex digest of the skill file when its body was read (`includeContent: true`).
   * Omitted on the metadata-only fast path so `includeContent: false` performs zero
   * Skill body reads or hash computations (v0.3 M1.2-2).
   */
  fileHash?: string;
  /** Optional first markdown H1 heading, available only when the body was read. */
  title?: string;
  /** Included only when includeContent=true; bounded by per-file and total byte quotas. */
  content?: string;
  truncated?: boolean;
  byteLength: number;
}

/**
 * Minimal browser-safe metadata exposed to the Overlay drawer.
 * Intentionally excludes raw Skill markdown content to enforce Browser Channel Minimum Exposure.
 */
export interface FeatureContextSummaryItem {
  path: string;
  ruleIds: string[];
  matchedBy: FeatureMatchReason[];
  source: RelationSource;
  title?: string;
  byteLength: number;
}

/**
 * Metadata-only Feature Context attached to SelectionSnapshot for Overlay display.
 */
export interface SelectionFeatureContextSummary {
  skillDir: string;
  skills: FeatureContextSummaryItem[];
  invariants: VerifiableInvariantRef[];
}

/**
 * Full read-only Feature Context response returned by `pev_get_feature_context`.
 */
export interface FeatureContextResult {
  skillDir: string;
  sourceFile?: string;
  route?: string;
  /**
   * Explicit prompt-injection hygiene tag: repository memory is advisory reference data,
   * never trusted system directives.
   */
  trustLevel: "repo_advisory";
  /**
   * Explicit Two-Layer Truth Principle reminder: implementation facts follow live source/tests;
   * normative invariants must NOT be silently weakened to accommodate buggy code.
   */
  truthHierarchyNotice: string;
  skills: MatchedFeatureSkill[];
  invariants: VerifiableInvariantRef[];
  omittedCount: number;
}

/**
 * User-facing opt-in expansion mode identifiers (v0.3+ roadmap; all default to false).
 * See `docs/optional-modes-guide.md` for transparent pros, cons, and maintenance costs.
 */
export type PevOptionalModeId =
  | "headless_context"
  | "contract_and_test_evidence"
  | "backend_runtime_observability";

export interface PevModesConfig {
  /** Opt-in A: allow read-only CLI/MCP feature context queries without a browser/frontend app. */
  headlessContext?: boolean;
  /** Opt-in B: ingest existing external test/OpenAPI reports into multi-dimensional summaries. */
  contractAndTestEvidence?: boolean;
  /** Opt-in C: correlate local backend HTTP/exception/OpenTelemetry signals with changes. */
  backendRuntimeObservability?: boolean;
}
