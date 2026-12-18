import { createHash, randomBytes } from "node:crypto";
import {
  ReactAstLocator,
  analyzeReactNodeCapability,
} from "@pev/adapter-react";
import {
  VueAstLocator,
  analyzeVueNodeCapability,
} from "@pev/adapter-vue";
import {
  EditTransactionEngine,
  FileJournalStore,
  NodeFileSystemPort,
  PathEscapeError,
  StaticImportGraph,
  createEditPlan,
  verifyOrRelocateAnchor,
} from "@pev/core";
import type {
  AstNodeLocatorPort,
  EditCapability,
  EditPlan,
  PlanResult,
  RuntimeBaseline,
  RuntimeInstance,
  SelectionSnapshot,
  SourceAnchor,
  StaticImpactReport,
  TransactionJournalEntry,
  UndoResult,
  VerificationEvidence,
} from "@pev/protocol";
import { resolveSelectionFeatureSummary } from "./context-router.js";
import { timingSafeEqualString } from "./security.js";
import type {
  ApplyEditResult,
  ApplyRequestInput,
  PlanRequestInput,
  SelectionRequestInput,
} from "./server.js";
import { sanitizePropsShape, type TabRegistry } from "./tab-registry.js";

export const DEFAULT_PLAN_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_MAX_ISSUED_PLANS = 256;

const FORGED_OR_UNKNOWN_PLAN_MESSAGE =
  "EditPlan was not issued by this Daemon, was tampered with, expired, or was already consumed.";

interface IssuedEditPlanRecord {
  planDigest: string;
  plan: EditPlan;
  issuedAtMs: number;
}

/**
 * Returns `true` if a normalized project-relative POSIX path targets Point. Edit. Verify. or Git
 * internal metadata (`.pev`, `.pev/...`, `.git`, `.git/...`).
 * Case-insensitive segment check protects Windows/macOS filesystems as well as POSIX.
 */
export function isProtectedInternalPath(normalizedPath: string): boolean {
  const segments = normalizedPath.split("/");
  return segments.some((segment) => {
    const lower = segment.toLowerCase();
    return lower === ".pev" || lower === ".git";
  });
}

/**
 * Computes a deterministic canonical SHA-256 hex digest over ALL critical EditPlan fields
 * to guarantee that `/api/apply` can ONLY execute unmodified, server-issued EditPlans.
 */
export function computePlanDigest(plan: EditPlan): string {
  const canonicalPayload = JSON.stringify([
    plan.changeId,
    plan.anchorId,
    plan.file,
    plan.baseFileHash,
    [plan.targetRange[0], plan.targetRange[1]],
    plan.expectedText,
    plan.replacement,
    plan.operation,
    plan.scope,
    plan.observedInstances,
  ]);
  return createHash("sha256").update(canonicalPayload, "utf8").digest("hex");
}

function isVueTarget(framework: string, relativePath: string): boolean {
  return (
    framework === "vue3" ||
    framework === "vue" ||
    relativePath.toLowerCase().endsWith(".vue")
  );
}

export interface EditCoordinatorDeps {
  projectRoot: string;
  skillDir: string;
  fs: NodeFileSystemPort;
  journal: FileJournalStore;
  engine: EditTransactionEngine;
  importGraph: StaticImportGraph;
  reactLocator: ReactAstLocator;
  vueLocator: VueAstLocator;
  allowedClassHelpers: readonly string[];
  tabRegistry: TabRegistry;
  planTtlMs: number;
  maxIssuedPlans: number;
  now: () => string;
  nowMs: () => number;
  captureBaseline: (baseline: RuntimeBaseline) => void;
  onEditApplied: (changeId: string) => VerificationEvidence;
  onEditUndo: (changeId: string) => void;
}

/**
 * Coordinates browser selection analysis, anti-forgery server-issued EditPlan
 * registration, deterministic apply/undo transactions, and L1 journal queries.
 */
export class EditCoordinator {
  private readonly deps: EditCoordinatorDeps;
  private readonly issuedPlans = new Map<string, IssuedEditPlanRecord>();
  private currentSelection: SelectionSnapshot | null = null;

  constructor(deps: EditCoordinatorDeps) {
    this.deps = deps;
  }

  clearIssuedPlans(): void {
    this.issuedPlans.clear();
  }

  getCurrentSelectionRef(): SelectionSnapshot | null {
    return this.currentSelection;
  }

  getSelection(): SelectionSnapshot | null {
    return this.currentSelection ? structuredClone(this.currentSelection) : null;
  }

  private pruneIssuedPlans(): void {
    const cutoff = this.deps.nowMs() - this.deps.planTtlMs;
    for (const [changeId, record] of this.issuedPlans.entries()) {
      if (record.issuedAtMs < cutoff) {
        this.issuedPlans.delete(changeId);
      }
    }
    while (this.issuedPlans.size > this.deps.maxIssuedPlans) {
      const oldestKey = this.issuedPlans.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.issuedPlans.delete(oldestKey);
    }
  }

  private recordIssuedPlan(plan: EditPlan): void {
    this.pruneIssuedPlans();
    const cloned = structuredClone(plan);
    this.issuedPlans.delete(cloned.changeId);
    this.issuedPlans.set(cloned.changeId, {
      planDigest: computePlanDigest(cloned),
      plan: cloned,
      issuedAtMs: this.deps.nowMs(),
    });
    while (this.issuedPlans.size > this.deps.maxIssuedPlans) {
      const oldestKey = this.issuedPlans.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.issuedPlans.delete(oldestKey);
    }
  }

  private resolveLocatorForAnchor(
    anchor: SourceAnchor,
    normalizedFile: string
  ): AstNodeLocatorPort {
    return isVueTarget(anchor.framework, normalizedFile)
      ? this.deps.vueLocator
      : this.deps.reactLocator;
  }

  async recordSelection(input: SelectionRequestInput): Promise<{
    ok: true;
    selection: SelectionSnapshot;
    impact: StaticImpactReport;
  }> {
    const normalizedFile = this.deps.fs.normalizeProjectPath(input.anchor.file);
    if (isProtectedInternalPath(normalizedFile)) {
      throw new PathEscapeError(
        `Path "${normalizedFile}" targets protected internal metadata (.pev / .git) and is forbidden.`
      );
    }
    const content = await this.deps.fs.readFile(normalizedFile);
    const impact = this.deps.importGraph.getReferrers(normalizedFile);

    let effectiveAnchor: SourceAnchor = {
      ...input.anchor,
      file: normalizedFile,
    };

    let capability: EditCapability;
    if (isVueTarget(effectiveAnchor.framework, normalizedFile)) {
      if (effectiveAnchor.confidence === "exact_ast") {
        const relocated = await verifyOrRelocateAnchor(
          effectiveAnchor,
          content,
          this.deps.vueLocator
        );
        if (relocated.ok) {
          effectiveAnchor = relocated.anchor;
        }
      }
      capability = analyzeVueNodeCapability(effectiveAnchor, {
        observedInstances: input.observedInstances,
        staticReferrers: impact.count,
        sourceCode: content,
      });
    } else {
      if (effectiveAnchor.confidence === "exact_ast") {
        const relocated = await verifyOrRelocateAnchor(
          effectiveAnchor,
          content,
          this.deps.reactLocator
        );
        if (relocated.ok) {
          effectiveAnchor = relocated.anchor;
        }
      }
      capability = analyzeReactNodeCapability(content, effectiveAnchor, {
        observedInstances: input.observedInstances,
        staticReferrers: impact.count,
        allowedClassHelpers: this.deps.allowedClassHelpers,
      });
    }

    const { propsShape: rawPropsShape, ...instanceWithoutProps } =
      input.instance;
    const sanitizedPropsShape = sanitizePropsShape(rawPropsShape);
    const sanitizedInstance: RuntimeInstance = {
      ...instanceWithoutProps,
      ...(sanitizedPropsShape !== undefined
        ? { propsShape: sanitizedPropsShape }
        : {}),
    };

    const tabRoute = this.deps.tabRegistry.get(sanitizedInstance.tabId)
      ?.registration.url;
    const ownerComponents = sanitizedInstance.ownerChain.map((f) => f.component);
    const featureContext = await resolveSelectionFeatureSummary({
      projectRoot: this.deps.projectRoot,
      skillDir: this.deps.skillDir,
      file: normalizedFile,
      components: ownerComponents,
      ...(tabRoute ? { route: tabRoute } : {}),
      importGraph: this.deps.importGraph,
    });

    const selection: SelectionSnapshot = {
      anchor: effectiveAnchor,
      instance: sanitizedInstance,
      capability,
      selectedAt: this.deps.now(),
      ...(featureContext ? { featureContext } : {}),
    };

    this.currentSelection = selection;
    return { ok: true, selection, impact };
  }

  async planEdit(input: PlanRequestInput): Promise<PlanResult> {
    const changeId =
      input.changeId ?? `chg_${randomBytes(8).toString("hex")}`;

    let normalizedFile: string;
    try {
      normalizedFile = this.deps.fs.normalizeProjectPath(input.anchor.file);
    } catch (error: unknown) {
      return {
        ok: false,
        code: "PATH_OUT_OF_ROOT",
        message:
          error instanceof PathEscapeError
            ? error.message
            : `Path "${input.anchor.file}" escapes project root.`,
        handoffToAgentRecommended: false,
      };
    }

    if (isProtectedInternalPath(normalizedFile)) {
      return {
        ok: false,
        code: "PATH_OUT_OF_ROOT",
        message: `Path "${normalizedFile}" targets protected internal metadata (.pev / .git) and is forbidden.`,
        handoffToAgentRecommended: false,
      };
    }

    const locator = this.resolveLocatorForAnchor(input.anchor, normalizedFile);
    const staticReferrers = this.deps.importGraph.getReferrers(normalizedFile).count;

    const planResult = await createEditPlan(
      {
        changeId,
        anchor: { ...input.anchor, file: normalizedFile },
        observedInstances: input.observedInstances,
        staticReferrers,
        ...(input.confirmSharedSource !== undefined
          ? { confirmSharedSource: input.confirmSharedSource }
          : {}),
        payload: input.payload,
      },
      {
        fs: this.deps.fs,
        locator,
        now: this.deps.now,
      }
    );

    if (planResult.ok) {
      this.recordIssuedPlan(planResult.plan);
    }

    return planResult;
  }

  async applyEdit(input: ApplyRequestInput): Promise<ApplyEditResult> {
    let normalizedFile: string;
    try {
      normalizedFile = this.deps.fs.normalizeProjectPath(input.plan.file);
    } catch (error: unknown) {
      return {
        ok: false,
        code: "PATH_OUT_OF_ROOT",
        message:
          error instanceof PathEscapeError
            ? error.message
            : `Path "${input.plan.file}" escapes project root.`,
      };
    }

    if (isProtectedInternalPath(normalizedFile)) {
      return {
        ok: false,
        code: "PATH_OUT_OF_ROOT",
        message: `Path "${normalizedFile}" targets protected internal metadata (.pev / .git) and is forbidden.`,
      };
    }

    this.pruneIssuedPlans();
    const issuedRecord = this.issuedPlans.get(input.plan.changeId);
    if (!issuedRecord) {
      return {
        ok: false,
        code: "FORGED_OR_UNKNOWN_PLAN",
        message: FORGED_OR_UNKNOWN_PLAN_MESSAGE,
      };
    }

    const nowMs = this.deps.nowMs();
    if (nowMs - issuedRecord.issuedAtMs > this.deps.planTtlMs) {
      this.issuedPlans.delete(input.plan.changeId);
      return {
        ok: false,
        code: "FORGED_OR_UNKNOWN_PLAN",
        message: FORGED_OR_UNKNOWN_PLAN_MESSAGE,
      };
    }

    const candidateDigest = computePlanDigest(input.plan);
    if (!timingSafeEqualString(candidateDigest, issuedRecord.planDigest)) {
      return {
        ok: false,
        code: "FORGED_OR_UNKNOWN_PLAN",
        message: FORGED_OR_UNKNOWN_PLAN_MESSAGE,
      };
    }

    // Consume synchronously BEFORE touching disk/journal to prevent replay and concurrent TOCTOU races.
    this.issuedPlans.delete(input.plan.changeId);

    if (input.baseline) {
      this.deps.captureBaseline(input.baseline);
    }

    const apply = await this.deps.engine.apply(issuedRecord.plan);
    if (!apply.ok) {
      return { ok: true, apply, verification: null };
    }

    // Incrementally refresh static import graph after disk commit.
    try {
      const updatedContent = await this.deps.fs.readFile(apply.file);
      this.deps.importGraph.updateFile(apply.file, updatedContent);
    } catch {
      // Non-fatal: graph will refresh on next edit or scan.
    }

    const verification = this.deps.onEditApplied(apply.changeId);
    return { ok: true, apply, verification };
  }

  async undoEdit(changeId: string): Promise<UndoResult> {
    this.deps.onEditUndo(changeId);
    const result = await this.deps.engine.undo(changeId);

    if (result.ok) {
      try {
        const restoredContent = await this.deps.fs.readFile(result.file);
        this.deps.importGraph.updateFile(result.file, restoredContent);
      } catch {
        // Non-fatal: keep undo success intact.
      }
    }

    return result;
  }

  async getJournalEntries(limit?: number): Promise<TransactionJournalEntry[]> {
    const entries = await this.deps.journal.list();
    if (limit !== undefined && entries.length > limit) {
      return entries.slice(entries.length - limit);
    }
    return entries;
  }
}
