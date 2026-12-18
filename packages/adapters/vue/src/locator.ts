import type {
  AstNodeLocatorPort,
  EditCapability,
  EditOperationPayload,
  LocatedNodeCandidate,
  ResolvedSubTarget,
  SourceAnchor,
  UnresolvedSubTarget,
  Utf16Range,
} from "@pev/protocol";
import { evaluateEditCapability } from "@pev/core";
import { collectVueNativeElements } from "./instrument.js";

export const VUE_FAST_PATH_UNSUPPORTED_MESSAGE =
  "Vue 3 fast-path source editing is deferred to v0.2; use anchor handoff to an external Agent.";

export const VUE_V01_LOCATOR_ONLY_REASON =
  "Vue 3 adapter is locator-only in v0.1; fast-path source editing is deferred to v0.2. Use anchor handoff to an external Agent.";

export interface AnalyzeVueCapabilityOptions {
  /** Number of live DOM instances on the active document mapped to this sourceId. */
  observedInstances: number;
  /** Static import-graph referrer count, reported separately from observedInstances. */
  staticReferrers: number | null;
}

/**
 * Vue 3 AST locator implementing `@pev/protocol`'s `AstNodeLocatorPort`.
 * Supports unique structural fingerprint relocation via `@pev/core`'s
 * `verifyOrRelocateAnchor`, while cleanly rejecting v0.1 fast-path editing
 * with `UNSUPPORTED_OPERATION` so callers hand off to an external Agent.
 */
export class VueAstLocator implements AstNodeLocatorPort {
  async findCandidatesByFingerprint(
    relativePath: string,
    content: string,
    anchor: SourceAnchor
  ): Promise<LocatedNodeCandidate[]> {
    const collected = collectVueNativeElements(content, relativePath);
    if (!collected.ok) {
      return [];
    }

    const candidates: LocatedNodeCandidate[] = [];
    for (const el of collected.elements) {
      if (el.fingerprint === anchor.fingerprint) {
        candidates.push({
          range: el.range,
          fingerprint: el.fingerprint,
        });
      }
    }
    return candidates;
  }

  async resolveEditSubTarget(
    _relativePath: string,
    _content: string,
    _anchorRange: Utf16Range,
    _payload: EditOperationPayload
  ): Promise<ResolvedSubTarget | UnresolvedSubTarget> {
    return {
      ok: false,
      code: "UNSUPPORTED_OPERATION",
      message: VUE_FAST_PATH_UNSUPPORTED_MESSAGE,
    };
  }
}

/**
 * Evaluates edit capability for a located Vue 3 node.
 * Preserves accurate `scope` ("instance" | "shared_source" | "unknown") and keeps
 * `observedInstances` strictly separate from `staticReferrers`, while reporting
 * `canPlan: false` and `operations: []` per the v0.1 Vue locator-only boundary.
 */
export function analyzeVueNodeCapability(
  anchor: SourceAnchor,
  options: AnalyzeVueCapabilityOptions
): EditCapability {
  const base = evaluateEditCapability({
    anchor,
    observedInstances: options.observedInstances,
    staticReferrers: options.staticReferrers,
    supportedOperations: [],
  });

  const reason =
    anchor.confidence !== "exact_ast" && base.reason
      ? `${base.reason} ${VUE_V01_LOCATOR_ONLY_REASON}`
      : VUE_V01_LOCATOR_ONLY_REASON;

  return {
    ...base,
    canPlan: false,
    operations: [],
    reason,
  };
}
