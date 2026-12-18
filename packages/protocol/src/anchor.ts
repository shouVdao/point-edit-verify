/**
 * Confidence level of a SourceAnchor.
 * Only "exact_ast" anchors are eligible for deterministic fast-path edits.
 */
export type AnchorConfidence = "exact_ast" | "owner_stack" | "sourcemap_line";

/**
 * Character span in JavaScript UTF-16 code units: [start, end).
 * Matches String.prototype.slice and MagicString indices exactly.
 */
export type Utf16Range = readonly [start: number, end: number];

/**
 * Source-level identity of a semantic node in a source file.
 * Note: SourceAnchor.range identifies the located semantic node,
 * NOT necessarily the exact sub-range replaced by an EditPlan.
 */
export interface SourceAnchor {
  sourceId: string;
  framework: "react" | "vue3" | (string & {});
  /** Normalized project-relative POSIX path (no leading slash, no '..'). */
  file: string;
  /** SHA-256 hex digest of the full file content at location/instrumentation time. */
  fileHash: string;
  /** UTF-16 code unit range of the semantic node in the source file. */
  range: Utf16Range;
  /** Structured fingerprint used for unique AST relocation if fileHash changes. */
  fingerprint: string;
  confidence: AnchorConfidence;
}

export interface ComponentFrame {
  component: string;
  file: string;
  range?: Utf16Range;
}

export interface RectSnapshot {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * A concrete rendered DOM instance observed inside a browser tab.
 */
export interface RuntimeInstance {
  instanceId: string;
  sourceId: string;
  tabId: string;
  documentId: string;
  ownerChain: ComponentFrame[];
  /**
   * Key -> type name only (e.g. { user: "Object", disabled: "boolean" }).
   * Raw prop values are intentionally excluded by default to avoid PII/token leakage.
   */
  propsShape?: Record<string, string>;
  rect: RectSnapshot;
}

export type EditOperationKind =
  | "replace_class_token"
  | "replace_style_property"
  | "replace_text";

export type EditScopeKind = "instance" | "shared_source" | "unknown";

/**
 * Capability assessment computed BEFORE creating an EditPlan.
 * Separates live observed page instances from static import graph referrers.
 */
export interface EditCapability {
  canPlan: boolean;
  operations: EditOperationKind[];
  scope: EditScopeKind;
  /** Number of mounted DOM instances on the active document mapped to this sourceId. */
  observedInstances: number;
  /** Number of static importer files discovered by the import graph, or null if unavailable. */
  staticReferrers: number | null;
  reason?: string;
}
