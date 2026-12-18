import type {
  EditCapability,
  EditOperationKind,
  EditScopeKind,
  SourceAnchor,
} from "@pev/protocol";

export interface EvaluateCapabilityInput {
  anchor: SourceAnchor;
  observedInstances: number;
  staticReferrers: number | null;
  supportedOperations: EditOperationKind[];
  hasDynamicBinding?: boolean;
  externalClassNamePassed?: boolean;
}

/**
 * Evaluates whether a located node can safely enter deterministic EditPlan creation.
 * Explicitly separates observedInstances (live DOM) from staticReferrers (import graph).
 */
export function evaluateEditCapability(
  input: EvaluateCapabilityInput
): EditCapability {
  const scope: EditScopeKind =
    input.observedInstances === 1
      ? "instance"
      : input.observedInstances > 1
        ? "shared_source"
        : "unknown";

  if (input.anchor.confidence !== "exact_ast") {
    return {
      canPlan: false,
      operations: [],
      scope,
      observedInstances: input.observedInstances,
      staticReferrers: input.staticReferrers,
      reason: `Anchor confidence is "${input.anchor.confidence}". Fast-path editing requires "exact_ast".`,
    };
  }

  if (input.hasDynamicBinding) {
    return {
      canPlan: false,
      operations: [],
      scope,
      observedInstances: input.observedInstances,
      staticReferrers: input.staticReferrers,
      reason:
        "Target attribute is driven by a dynamic expression. Hand off to an Agent or edit source manually.",
    };
  }

  if (input.externalClassNamePassed) {
    return {
      canPlan: false,
      operations: [],
      scope,
      observedInstances: input.observedInstances,
      staticReferrers: input.staticReferrers,
      reason:
        "Target receives an external className prop whose upstream impact cannot be guaranteed safely.",
    };
  }

  if (input.supportedOperations.length === 0) {
    return {
      canPlan: false,
      operations: [],
      scope,
      observedInstances: input.observedInstances,
      staticReferrers: input.staticReferrers,
      reason: "No deterministic fast-path edit operations apply to this node.",
    };
  }

  return {
    canPlan: true,
    operations: [...input.supportedOperations],
    scope,
    observedInstances: input.observedInstances,
    staticReferrers: input.staticReferrers,
    reason:
      scope === "shared_source"
        ? `Modifying shared source affects ${input.observedInstances} currently observed instances; explicit confirmation required.`
        : undefined,
  };
}
