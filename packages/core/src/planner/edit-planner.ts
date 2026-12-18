import type {
  AstNodeLocatorPort,
  EditPlan,
  EditScopeKind,
  FileSystemPort,
  PlanEditInput,
  PlanResult,
} from "@pev/protocol";
import { verifyOrRelocateAnchor } from "../locator/anchor-guard.js";
import { sha256 } from "../utils/hash.js";
import { PathEscapeError } from "../utils/path-guard.js";

export interface EditPlannerDeps {
  fs: FileSystemPort;
  locator: AstNodeLocatorPort;
  now?: () => string;
}

/**
 * Builds a deterministic, verifiable EditPlan targeting an exact sub-range.
 * Refuses low-confidence anchors, unconfirmed shared-source edits, stale/ambiguous anchors,
 * and dynamic expressions.
 */
export async function createEditPlan(
  input: PlanEditInput,
  deps: EditPlannerDeps
): Promise<PlanResult> {
  const { fs, locator } = deps;
  const now = deps.now ?? (() => new Date().toISOString());

  let normalizedFile: string;
  try {
    normalizedFile = fs.normalizeProjectPath(input.anchor.file);
  } catch (err) {
    return {
      ok: false,
      code: "PATH_OUT_OF_ROOT",
      message:
        err instanceof PathEscapeError
          ? err.message
          : `Path "${input.anchor.file}" is outside project root.`,
      handoffToAgentRecommended: false,
    };
  }

  if (input.anchor.confidence !== "exact_ast") {
    return {
      ok: false,
      code: "LOW_CONFIDENCE_ANCHOR",
      message: `Anchor "${input.anchor.sourceId}" has confidence "${input.anchor.confidence}". Deterministic planning requires "exact_ast".`,
      handoffToAgentRecommended: true,
    };
  }

  const scope: EditScopeKind =
    input.observedInstances === 1
      ? "instance"
      : input.observedInstances > 1
        ? "shared_source"
        : "unknown";

  if (scope === "shared_source" && !input.confirmSharedSource) {
    return {
      ok: false,
      code: "SHARED_SOURCE_CONFIRMATION_REQUIRED",
      message: `Modifying shared source in "${normalizedFile}" will affect ${input.observedInstances} currently observed instances. Explicit user confirmation is required.`,
      handoffToAgentRecommended: false,
    };
  }

  if (!(await fs.exists(normalizedFile))) {
    return {
      ok: false,
      code: "FILE_NOT_FOUND",
      message: `Target source file "${normalizedFile}" does not exist on disk.`,
      handoffToAgentRecommended: false,
    };
  }

  const currentContent = await fs.readFile(normalizedFile);
  const currentHash = sha256(currentContent);

  const verified = await verifyOrRelocateAnchor(
    { ...input.anchor, file: normalizedFile },
    currentContent,
    locator
  );

  if (!verified.ok) {
    return {
      ok: false,
      code: verified.code,
      message: verified.message,
      handoffToAgentRecommended: true,
    };
  }

  const activeAnchor = verified.anchor;
  const subTarget = await locator.resolveEditSubTarget(
    normalizedFile,
    currentContent,
    activeAnchor.range,
    input.payload
  );

  if (!subTarget.ok) {
    return {
      ok: false,
      code: subTarget.code,
      message: subTarget.message,
      handoffToAgentRecommended: subTarget.code !== "RESPONSIVE_INTENT_REQUIRED",
    };
  }

  const [targetStart, targetEnd] = subTarget.targetRange;
  if (
    !Number.isInteger(targetStart) ||
    !Number.isInteger(targetEnd) ||
    targetStart < 0 ||
    targetStart > targetEnd ||
    targetEnd > currentContent.length
  ) {
    return {
      ok: false,
      code: "INVALID_RANGE",
      message: `Resolved sub-target range [${targetStart}, ${targetEnd}) is out of bounds for "${normalizedFile}".`,
      handoffToAgentRecommended: false,
    };
  }

  const actualSlice = currentContent.slice(targetStart, targetEnd);
  if (actualSlice !== subTarget.expectedText) {
    return {
      ok: false,
      code: "STALE_ANCHOR",
      message: `Resolved expectedText does not match current disk slice at [${targetStart}, ${targetEnd}) in "${normalizedFile}".`,
      handoffToAgentRecommended: true,
    };
  }

  const plan: EditPlan = {
    changeId: input.changeId,
    anchorId: activeAnchor.sourceId,
    file: normalizedFile,
    baseFileHash: currentHash,
    targetRange: subTarget.targetRange,
    expectedText: subTarget.expectedText,
    replacement: subTarget.replacement,
    operation: input.payload.operation,
    scope,
    observedInstances: input.observedInstances,
    description: subTarget.description,
    createdAt: now(),
  };

  return {
    ok: true,
    plan,
    relocatedAnchor: verified.relocated ? activeAnchor : undefined,
  };
}
