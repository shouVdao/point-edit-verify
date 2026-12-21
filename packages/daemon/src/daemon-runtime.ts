import path from "node:path";
import { ReactAstLocator } from "@pev/adapter-react";
import { VueAstLocator, createVueSyntaxValidator } from "@pev/adapter-vue";
import {
  ChangeVerifier,
  EditTransactionEngine,
  FileJournalStore,
  NodeFileSystemPort,
  OxcSyntaxValidator,
  StaticImportGraph,
} from "@pev/core";
import type {
  SyntaxValidatorPort,
  VerificationEvidence,
} from "@pev/protocol";
import { EditCoordinator } from "./edit-coordinator.js";
import { startHmrObservationTimeout } from "./hmr-observation-timeout.js";
import { TabRegistry } from "./tab-registry.js";
import { VerificationSessionStore } from "./verification-session-store.js";
import { WorkspaceBaselineStore } from "./workspace-baseline-store.js";

/**
 * Inputs needed to compose the daemon's in-process runtime services.
 * Validation of option ranges/defaults stays in the PevDaemon constructor.
 */
export interface DaemonRuntimeOptions {
  projectRoot: string;
  skillDir: string;
  fs: NodeFileSystemPort;
  now: () => string;
  nowMs: () => number;
  tabTtlMs: number;
  hmrTimeoutMs: number;
  planTtlMs: number;
  maxIssuedPlans: number;
  allowedClassHelpers: readonly string[];
  maxExternalVerifySessions?: number;
  baselineMemoryBudgetBytes?: number;
  baselineMetadataBudgetBytes?: number;
  baselineMaxFileBytes?: number;
}

/** Services wired together by `createDaemonRuntime`. */
export interface DaemonRuntime {
  fs: NodeFileSystemPort;
  verifier: ChangeVerifier;
  importGraph: StaticImportGraph;
  tabRegistry: TabRegistry;
  sessionStore: VerificationSessionStore;
  baselineStore: WorkspaceBaselineStore;
  editCoordinator: EditCoordinator;
}

/**
 * Composition root for the daemon's stateful services. Builds the edit engine,
 * syntax validators, shared stores, and EditCoordinator callbacks that wire
 * HMR observation timeouts and verification evidence together without any
 * network or filesystem *scanning* side effects (journal directory is lazy).
 */
export function createDaemonRuntime(options: DaemonRuntimeOptions): DaemonRuntime {
  const fs = options.fs;
  const journal = new FileJournalStore(
    path.join(options.projectRoot, ".pev", "journal")
  );
  const oxcValidator = new OxcSyntaxValidator();
  const vueValidator = createVueSyntaxValidator();
  const syntaxValidator: SyntaxValidatorPort = {
    validate(relativePath: string, content: string) {
      if (relativePath.toLowerCase().endsWith(".vue")) {
        return vueValidator.validate(relativePath, content);
      }
      return oxcValidator.validate(relativePath, content);
    },
  };
  const engine = new EditTransactionEngine({
    fs,
    journal,
    syntaxValidator,
    now: options.now,
  });
  const verifier = new ChangeVerifier();
  const importGraph = new StaticImportGraph();
  const allowedClassHelpers = [...options.allowedClassHelpers];

  const tabRegistry = new TabRegistry({
    tabTtlMs: options.tabTtlMs,
    now: options.now,
    nowMs: options.nowMs,
  });
  const sessionStore = new VerificationSessionStore({
    projectRoot: options.projectRoot,
    fs,
    verifier,
    ...(options.maxExternalVerifySessions !== undefined
      ? { maxExternalSessions: options.maxExternalVerifySessions }
      : {}),
    now: options.now,
    nowMs: options.nowMs,
  });
  const baselineStore = new WorkspaceBaselineStore({
    projectRoot: options.projectRoot,
    fs,
    ...(options.baselineMemoryBudgetBytes !== undefined
      ? { maxTotalBytes: options.baselineMemoryBudgetBytes }
      : {}),
    ...(options.baselineMetadataBudgetBytes !== undefined
      ? { maxMetadataBytes: options.baselineMetadataBudgetBytes }
      : {}),
    ...(options.baselineMaxFileBytes !== undefined
      ? { maxFileBytes: options.baselineMaxFileBytes }
      : {}),
    now: options.now,
  });

  const getConnectedTabIds = (): string[] => tabRegistry.getConnectedTabIds();
  const getVerificationEvidence = (changeId: string): VerificationEvidence =>
    sessionStore.evaluateVerification({ changeId, connectedTabIds: getConnectedTabIds() });

  const editCoordinator = new EditCoordinator({
    projectRoot: options.projectRoot,
    skillDir: options.skillDir,
    fs,
    journal,
    engine,
    importGraph,
    reactLocator: new ReactAstLocator({ allowedClassHelpers }),
    vueLocator: new VueAstLocator(),
    allowedClassHelpers,
    tabRegistry,
    planTtlMs: options.planTtlMs,
    maxIssuedPlans: options.maxIssuedPlans,
    now: options.now,
    nowMs: options.nowMs,
    captureBaseline: (baseline) => {
      sessionStore.deleteObservation(baseline.changeId);
      sessionStore.setRuntimeBaseline(baseline);
    },
    onEditApplied: (changeId) => {
      const evidence = getVerificationEvidence(changeId);
      if (evidence.status === "waiting_for_runtime") {
        startHmrObservationTimeout(changeId, {
          verifier,
          tabRegistry,
          sessionStore,
          hmrTimeoutMs: options.hmrTimeoutMs,
          now: options.now,
          getConnectedTabIds,
        });
      }
      return evidence;
    },
    onEditUndo: (changeId) => {
      sessionStore.cancelHmrTimer(changeId);
    },
  });

  return {
    fs,
    verifier,
    importGraph,
    tabRegistry,
    sessionStore,
    baselineStore,
    editCoordinator,
  };
}
