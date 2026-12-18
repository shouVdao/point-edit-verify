import type {
  EditOperationKind,
  EditScopeKind,
  SourceAnchor,
  Utf16Range,
} from "./anchor.js";

export type ResponsiveIntent =
  | "base"
  | "active_breakpoint"
  | "add_breakpoint_override";

export interface ReplaceClassTokenRequest {
  operation: "replace_class_token";
  previousToken?: string;
  nextToken: string;
  /** Required when modifying responsive Tailwind classes so the tool never guesses. */
  responsiveIntent?: ResponsiveIntent;
  breakpointPrefix?: string;
}

export interface ReplaceStylePropertyRequest {
  operation: "replace_style_property";
  property: string;
  nextValue: string | number;
}

export interface ReplaceTextRequest {
  operation: "replace_text";
  nextText: string;
  /** When true, escapes JSX-sensitive text characters (<, >, {, }) automatically. */
  escapeJsxText?: boolean;
}

export type EditOperationPayload =
  | ReplaceClassTokenRequest
  | ReplaceStylePropertyRequest
  | ReplaceTextRequest;

export interface PlanEditInput {
  changeId: string;
  anchor: SourceAnchor;
  observedInstances: number;
  staticReferrers: number | null;
  /** Must be explicitly true to allow editing shared source with observedInstances > 1. */
  confirmSharedSource?: boolean;
  payload: EditOperationPayload;
}

/**
 * Deterministic, verifiable local patch plan targeting an exact sub-range.
 */
export interface EditPlan {
  changeId: string;
  anchorId: string;
  file: string;
  baseFileHash: string;
  /** Exact UTF-16 range of the sub-node (literal / style prop / text node) to replace. */
  targetRange: Utf16Range;
  /** Exact text read from disk at targetRange when the plan was constructed. */
  expectedText: string;
  replacement: string;
  operation: EditOperationKind;
  scope: EditScopeKind;
  observedInstances: number;
  description: string;
  createdAt: string;
}

export type PlanFailureCode =
  | "LOW_CONFIDENCE_ANCHOR"
  | "SHARED_SOURCE_CONFIRMATION_REQUIRED"
  | "STALE_ANCHOR"
  | "AMBIGUOUS_RELOCATION"
  | "DYNAMIC_EXPRESSION"
  | "UNSUPPORTED_OPERATION"
  | "RESPONSIVE_INTENT_REQUIRED"
  | "PATH_OUT_OF_ROOT"
  | "INVALID_RANGE"
  | "FILE_NOT_FOUND";

export type PlanResult =
  | {
      ok: true;
      plan: EditPlan;
      /** Populated when anchor was cleanly relocated after a non-conflicting file edit. */
      relocatedAnchor?: SourceAnchor;
    }
  | {
      ok: false;
      code: PlanFailureCode;
      message: string;
      handoffToAgentRecommended: boolean;
    };

export type JournalEntryStatus =
  | "pending"
  | "committed"
  | "reverted"
  | "unknown";

export interface TransactionJournalEntry {
  changeId: string;
  file: string;
  plan: EditPlan;
  beforeContent: string;
  beforeHash: string;
  afterHash?: string;
  status: JournalEntryStatus;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export type ApplyErrorCode =
  | "PATH_OUT_OF_ROOT"
  | "FILE_HASH_MISMATCH"
  | "EXPECTED_TEXT_MISMATCH"
  | "INVALID_SYNTAX_AFTER_EDIT"
  | "JOURNAL_WRITE_FAILED"
  | "DISK_WRITE_UNCERTAIN"
  | "IO_ERROR";

export type ApplyPlanResult =
  | {
      ok: true;
      changeId: string;
      file: string;
      beforeHash: string;
      afterHash: string;
      entry: TransactionJournalEntry;
    }
  | {
      ok: false;
      code: ApplyErrorCode;
      message: string;
      entry?: TransactionJournalEntry;
    };

export type UndoErrorCode =
  | "NOT_FOUND"
  | "INVALID_STATE"
  | "CONCURRENT_MODIFICATION_CONFLICT"
  | "PATH_OUT_OF_ROOT"
  | "IO_ERROR";

export type UndoResult =
  | {
      ok: true;
      changeId: string;
      file: string;
      restoredHash: string;
    }
  | {
      ok: false;
      code: UndoErrorCode;
      message: string;
      currentHash?: string;
      expectedAfterHash?: string;
    };
