import path from "node:path";
import type { PevModesConfig } from "@pev/protocol";
import { loadDefaultOverlayBootScript } from "./boot-script-loader.js";
import { DEFAULT_SKILL_DIR } from "./context-router.js";
import {
  DEFAULT_MAX_ISSUED_PLANS,
  DEFAULT_PLAN_TTL_MS,
} from "./edit-coordinator.js";
import { generateSecretToken } from "./security.js";
import { DEFAULT_TAB_TTL_MS } from "./tab-registry.js";
import { DEFAULT_EXTERNAL_VERIFY_TTL_MS } from "./verification-session-store.js";

export const DEFAULT_HMR_TIMEOUT_MS = 5_000;

export interface PevDaemonOptions {
  projectRoot: string;
  /** Port on 127.0.0.1 to bind (default: 0 for OS ephemeral port). */
  port?: number;
  /** Associated Vite dev server port for allowed browser Origins. */
  vitePort?: number;
  /** Additional explicitly allowed browser Origin values. */
  allowedOrigins?: readonly string[];
  /** Isolated MCP Bearer token (generated automatically if omitted). */
  mcpToken?: string;
  /** Shared Vite proxy secret (`X-PEV-Proxy-Secret`, generated automatically if omitted). */
  proxySecret?: string;
  /**
   * Require `X-PEV-Proxy-Secret` on `/api/*` requests.
   * Defaults to `true` to protect browser channel routes behind the Vite proxy.
   */
  requireProxySecret?: boolean;
  /** Maximum age of a tab heartbeat before pruning (default: 30000ms). */
  tabTtlMs?: number;
  /** Timeout waiting for runtime confirmation after apply (default: 5000ms). */
  hmrTimeoutMs?: number;
  /** Maximum age of a server-issued EditPlan before expiry (default: 600000ms = 10 minutes). */
  planTtlMs?: number;
  /** Maximum number of active server-issued EditPlans retained in memory (default: 256). */
  maxIssuedPlans?: number;
  /** Optional loader for `/boot.js` (defaults to dynamically loading `@pev/overlay`'s `dist/boot.js`). */
  bootScriptLoader?: () => Promise<string>;
  /** Optional PID liveness check override for lockfile testing. */
  isProcessAliveImpl?: (pid: number) => boolean;
  /** Optional explicit allowlist of React static class helpers (e.g. ["clsx", "twMerge"]; default []). */
  allowedClassHelpers?: readonly string[];
  /** Optional relative repository directory for Feature Skills (default ".agent/skill"). */
  skillDir?: string;
  /** Maximum age of an in-memory external verification session (default 10 minutes). */
  externalVerifyTtlMs?: number;
  /** Maximum concurrent in-memory external verification sessions (default 64). */
  maxExternalVerifySessions?: number;
  /** Global deduplicated-content budget in bytes for WorkspaceBaselineStore (default 64 MiB). */
  baselineMemoryBudgetBytes?: number;
  /** Metadata-estimate budget in bytes for WorkspaceBaselineStore (default 64 MiB). */
  baselineMetadataBudgetBytes?: number;
  /** Maximum single-file byte size captured by WorkspaceBaselineStore (default 2 MiB). */
  baselineMaxFileBytes?: number;
  /**
   * Explicit opt-in mode configuration (all default to false in Core Mode).
   * See `docs/optional-modes-guide.md` for transparent pros, cons, and costs.
   */
  modes?: PevModesConfig;
  now?: () => string;
  nowMs?: () => number;
}

/** Options after defaults, token generation, root resolution, and mode validation. */
export interface ResolvedDaemonOptions {
  projectRoot: string;
  configuredPort: number;
  vitePort: number | undefined;
  extraAllowedOrigins: readonly string[];
  mcpToken: string;
  proxySecret: string;
  requireProxySecret: boolean;
  tabTtlMs: number;
  hmrTimeoutMs: number;
  planTtlMs: number;
  maxIssuedPlans: number;
  bootScriptLoader: () => Promise<string>;
  isProcessAliveImpl?: (pid: number) => boolean;
  skillDir: string;
  externalVerifyTtlMs: number;
  modes: Required<PevModesConfig>;
  allowedClassHelpers: readonly string[];
  maxExternalVerifySessions?: number;
  baselineMemoryBudgetBytes?: number;
  baselineMetadataBudgetBytes?: number;
  baselineMaxFileBytes?: number;
  now: () => string;
  nowMs: () => number;
}

/**
 * Normalizes PevDaemonOptions exactly once (positive-TTL fallbacks, secret
 * generation, explicit opt-in modes, boot loader default). Throws early for the
 * unimplemented backendRuntimeObservability mode.
 */
export function resolveDaemonOptions(
  options: PevDaemonOptions
): ResolvedDaemonOptions {
  const modes: Required<PevModesConfig> = {
    headlessContext: options.modes?.headlessContext === true,
    contractAndTestEvidence: options.modes?.contractAndTestEvidence === true,
    backendRuntimeObservability:
      options.modes?.backendRuntimeObservability === true,
  };
  if (modes.backendRuntimeObservability) {
    throw new Error(
      'MODE_NOT_IMPLEMENTED (backendRuntimeObservability): Backend runtime / OpenTelemetry observability is deferred to v0.3+ and is not yet implemented. See docs/optional-modes-guide.md.'
    );
  }

  return {
    projectRoot: path.resolve(options.projectRoot),
    configuredPort: options.port ?? 0,
    vitePort: options.vitePort,
    extraAllowedOrigins: options.allowedOrigins
      ? [...options.allowedOrigins]
      : [],
    mcpToken: options.mcpToken ?? generateSecretToken(32),
    proxySecret: options.proxySecret ?? generateSecretToken(32),
    requireProxySecret: options.requireProxySecret ?? true,
    tabTtlMs:
      options.tabTtlMs !== undefined && options.tabTtlMs > 0
        ? options.tabTtlMs
        : DEFAULT_TAB_TTL_MS,
    hmrTimeoutMs:
      options.hmrTimeoutMs !== undefined && options.hmrTimeoutMs > 0
        ? options.hmrTimeoutMs
        : DEFAULT_HMR_TIMEOUT_MS,
    planTtlMs:
      options.planTtlMs !== undefined && options.planTtlMs > 0
        ? options.planTtlMs
        : DEFAULT_PLAN_TTL_MS,
    maxIssuedPlans:
      options.maxIssuedPlans !== undefined &&
      Number.isInteger(options.maxIssuedPlans) &&
      options.maxIssuedPlans > 0
        ? options.maxIssuedPlans
        : DEFAULT_MAX_ISSUED_PLANS,
    bootScriptLoader:
      options.bootScriptLoader ?? loadDefaultOverlayBootScript,
    ...(options.isProcessAliveImpl
      ? { isProcessAliveImpl: options.isProcessAliveImpl }
      : {}),
    skillDir: options.skillDir ?? DEFAULT_SKILL_DIR,
    externalVerifyTtlMs:
      options.externalVerifyTtlMs !== undefined &&
      options.externalVerifyTtlMs > 0
        ? options.externalVerifyTtlMs
        : DEFAULT_EXTERNAL_VERIFY_TTL_MS,
    modes,
    allowedClassHelpers: options.allowedClassHelpers
      ? [...options.allowedClassHelpers]
      : [],
    ...(options.maxExternalVerifySessions !== undefined
      ? { maxExternalVerifySessions: options.maxExternalVerifySessions }
      : {}),
    ...(options.baselineMemoryBudgetBytes !== undefined
      ? { baselineMemoryBudgetBytes: options.baselineMemoryBudgetBytes }
      : {}),
    ...(options.baselineMetadataBudgetBytes !== undefined
      ? { baselineMetadataBudgetBytes: options.baselineMetadataBudgetBytes }
      : {}),
    ...(options.baselineMaxFileBytes !== undefined
      ? { baselineMaxFileBytes: options.baselineMaxFileBytes }
      : {}),
    now: options.now ?? (() => new Date().toISOString()),
    nowMs: options.nowMs ?? (() => Date.now()),
  };
}
