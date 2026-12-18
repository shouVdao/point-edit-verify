/**
 * Public baseline verifier facade. Implementation responsibilities are split
 * into focused modules (v0.3 M1.2-1) without changing this module's exports.
 */
export {
  createVerificationPlan,
  type CreateVerificationPlanInput,
} from "./verification-plan.js";
export {
  evaluateHmrFileAttribution,
  type HmrFileAttributionResult,
} from "./hmr-attribution.js";
export {
  buildMultiDimensionalSummary,
  type BuildMultiDimensionalSummaryOptions,
  type SessionInvalidationState,
} from "./summary-verdict.js";
export {
  ChangeVerifier,
  type EvaluateVerificationInput,
  type SupersedeExternalEvidenceOptions,
} from "./change-verifier.js";
