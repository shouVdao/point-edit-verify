import { randomUUID } from "node:crypto";
import type {
  AgentBackend,
  AgentCapabilities,
  AgentRequest,
  AgentRun,
} from "@pev/protocol";

export const PULL_ONLY_SUMMARY =
  "Pull-only mode is active (v0.1 default). Connect your coding agent to Point. Edit. Verify. via 'pev mcp' instead of spawning.";

/**
 * Default v0.1 AgentBackend representing Pull-only MCP integration.
 * Refuses to spawn external agent processes and directs users to `pev mcp`.
 */
export class PullOnlyAgentBackend implements AgentBackend {
  capabilities(): AgentCapabilities {
    return {
      backendId: "pev-pull-only",
      supportsSpawn: false,
      supportsToolRestrictions: false,
    };
  }

  start(request: AgentRequest, _signal: AbortSignal): AgentRun {
    const suffix = randomUUID().slice(0, 8);
    const runId = `pull-${request.requestId}-${suffix}`;

    return {
      runId,
      done: Promise.resolve({
        exitCode: 1,
        summary: PULL_ONLY_SUMMARY,
      }),
    };
  }

  async cancel(_runId: string): Promise<void> {
    // Pull-only backend never spawns child processes; cancellation is a safe no-op.
  }
}
