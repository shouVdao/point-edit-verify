/**
 * Public verifier evidence facade. The implementation is split by responsibility
 * (v0.3 M1.2-1) while preserving every existing export from this module.
 */
export {
  DEFAULT_MTIME_TOLERANCE_MS,
  PEV_EVIDENCE_BUNDLE_FORMAT,
  computeEvidenceBundleDigest,
  ingestExternalCheckReport,
  packEvidenceBundle,
  parseEvidenceBundle,
  type IngestExternalCheckReportDeps,
  type PackEvidenceBundleOptions,
  type PackEvidenceBundleResult,
  type ParseEvidenceBundleResult,
} from "./evidence-bundle.js";
export {
  matchTestToInvariant,
  normalizeWorktreeRoot,
} from "./invariant-matcher.js";
export {
  parseVitestJsonReport,
  type ParseVitestJsonOptions,
  type ParseVitestJsonResult,
} from "./vitest-parser.js";
export { evaluateOpenApiContractDiff } from "./openapi-diff.js";
export { evaluateExternalEvidenceDimensions } from "./evidence-dimensions.js";
