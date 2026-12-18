import type { PermissionLayer } from "@pev/protocol";

export interface PermissionClaim {
  layer: PermissionLayer;
  enforcesBeforeExecution: boolean;
  verifiedByNegativeTest: boolean;
  description: string;
}

export interface PermissionClaimValidationResult {
  valid: boolean;
  reason?: string;
}

export const WORKSPACE_ISOLATION_REVIEW_NOTE =
  "Workspace isolation protects the main workspace from direct writes, but agent output still requires explicit human diff review before merge.";

/**
 * Validates external agent permission claims against Point. Edit. Verify. Section 6 honesty rules:
 * - `write_audit` is post-hoc review only and must NEVER claim pre-execution enforcement.
 * - `backend_constraint` may only claim pre-execution enforcement when verified by negative tests.
 * - `workspace_isolation` always reminds callers that output still requires human diff review before merge.
 */
export function validatePermissionClaim(
  claim: PermissionClaim
): PermissionClaimValidationResult {
  if (
    typeof claim.description !== "string" ||
    claim.description.trim().length === 0
  ) {
    return {
      valid: false,
      reason: "Permission claim must provide a non-empty description.",
    };
  }

  switch (claim.layer) {
    case "write_audit": {
      if (claim.enforcesBeforeExecution) {
        return {
          valid: false,
          reason:
            "write_audit is post-hoc diff inspection only and must never claim pre-execution enforcement (enforcesBeforeExecution must be false).",
        };
      }
      return { valid: true };
    }

    case "backend_constraint": {
      if (claim.enforcesBeforeExecution && !claim.verifiedByNegativeTest) {
        return {
          valid: false,
          reason:
            "backend_constraint cannot claim pre-execution enforcement unless verifiedByNegativeTest is true for the target CLI backend version.",
        };
      }
      return { valid: true };
    }

    case "workspace_isolation": {
      return {
        valid: true,
        reason: WORKSPACE_ISOLATION_REVIEW_NOTE,
      };
    }

    default: {
      const exhaustiveCheck: never = claim.layer;
      return {
        valid: false,
        reason: `Unknown permission layer: ${String(exhaustiveCheck)}.`,
      };
    }
  }
}
