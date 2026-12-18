import type { StaticImportGraph } from "@pev/core";
import type {
  FeatureContextResult,
  PevModesConfig,
} from "@pev/protocol";
import { resolveFeatureContext } from "./context-router.js";
import type { EditCoordinator } from "./edit-coordinator.js";
import {
  ModeDisabledError,
  type McpFeatureContextRequest,
} from "./mcp-handler.js";
import type { TabRegistry } from "./tab-registry.js";

export interface FeatureContextQueryDeps {
  projectRoot: string;
  skillDir: string;
  importGraph: StaticImportGraph;
  modes: Required<PevModesConfig>;
  editCoordinator: EditCoordinator;
  tabRegistry: TabRegistry;
  getConnectedTabIds: () => string[];
}

/**
 * Read-only `.agent/skill` Feature Context router exposed to MCP (`pev_get_feature_context`).
 * In default Core Mode (`modes.headlessContext: false`), requires an active browser selection
 * or connected browser tab; enable `modes.headlessContext: true` for headless backend queries.
 */
export async function getFeatureContextForDaemon(
  input: McpFeatureContextRequest,
  deps: FeatureContextQueryDeps
): Promise<FeatureContextResult> {
  const selection = deps.editCoordinator.getCurrentSelectionRef();
  const connectedIds = deps.getConnectedTabIds();
  if (
    !deps.modes.headlessContext &&
    selection === null &&
    connectedIds.length === 0
  ) {
    throw new ModeDisabledError(
      "headlessContext",
      'No browser tab or active selection is present. Enable modes.headlessContext=true (or pass "--enable-mode headless_context") to query .agent/skill headlessly. See docs/optional-modes-guide.md.'
    );
  }

  const effectiveFile = input.file ?? selection?.anchor.file;
  const effectiveComponents =
    input.components ??
    (selection ? selection.instance.ownerChain.map((f) => f.component) : undefined);

  let effectiveRoute = input.route;
  if (!effectiveRoute && selection) {
    effectiveRoute = deps.tabRegistry.get(selection.instance.tabId)
      ?.registration.url;
  }
  if (!effectiveRoute && connectedIds.length === 1) {
    effectiveRoute = deps.tabRegistry.get(connectedIds[0]!)?.registration.url;
  }

  return resolveFeatureContext({
    projectRoot: deps.projectRoot,
    skillDir: deps.skillDir,
    ...(effectiveFile !== undefined ? { file: effectiveFile } : {}),
    ...(effectiveComponents !== undefined
      ? { components: effectiveComponents }
      : {}),
    ...(effectiveRoute !== undefined ? { route: effectiveRoute } : {}),
    importGraph: deps.importGraph,
    ...(input.includeContent !== undefined
      ? { includeContent: input.includeContent }
      : {}),
    ...(input.includeImportGraph !== undefined
      ? { includeImportGraph: input.includeImportGraph }
      : {}),
    ...(input.maxSkills !== undefined ? { maxSkills: input.maxSkills } : {}),
  });
}
