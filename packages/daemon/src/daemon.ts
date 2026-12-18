import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ReactAstLocator,
  analyzeReactNodeCapability,
} from "@pev/adapter-react";
import {
  VueAstLocator,
  analyzeVueNodeCapability,
} from "@pev/adapter-vue";
import {
  ChangeVerifier,
  EditTransactionEngine,
  FileJournalStore,
  NodeFileSystemPort,
  OxcSyntaxValidator,
  PathEscapeError,
  StaticImportGraph,
  auditWorkspaceChanges,
  createEditPlan,
  verifyOrRelocateAnchor,
} from "@pev/core";
import type {
  AstNodeLocatorPort,
  DaemonHealthResponse,
  DaemonRegistration,
  EditCapability,
  EditPlan,
  PlanResult,
  RuntimeBaseline,
  RuntimeInstance,
  RuntimeObservation,
  SelectionSnapshot,
  SourceAnchor,
  StaticImpactReport,
  TabRegistration,
  TransactionJournalEntry,
  UndoResult,
  VerificationEvidence,
  WriteAuditReport,
} from "@pev/protocol";
import {
  acquireDaemonLockfile,
  computeProjectId,
  releaseDaemonLockfile,
} from "./lockfile.js";
import type { McpAuditRequest } from "./mcp-handler.js";
import {
  BrowserSessionStore,
  DAEMON_BIND_HOST,
  buildAllowedOrigins,
  generateSecretToken,
  timingSafeEqualString,
} from "./security.js";
import {
  createDaemonHttpServer,
  type ApplyEditResult,
  type ApplyRequestInput,
  type DaemonServerController,
  type PlanRequestInput,
  type SelectionRequestInput,
  type TabHeartbeatInput,
} from "./server.js";

const IGNORED_SCAN_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  ".pev",
]);

const IMPORT_GRAPH_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
  ".vue",
  ".json",
]);

const MAX_BASELINE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_TAB_TTL_MS = 30_000;
const DEFAULT_HMR_TIMEOUT_MS = 5_000;
const DEFAULT_PLAN_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_MAX_ISSUED_PLANS = 256;

const FORGED_OR_UNKNOWN_PLAN_MESSAGE =
  "EditPlan was not issued by this Daemon, was tampered with, expired, or was already consumed.";

/**
 * Strict allowlist of legitimate type-name labels emitted by `@pev/adapter-react`,
 * `@pev/adapter-vue`, and standard JavaScript runtime type classifiers.
 * Any unrecognized client string (e.g. raw secrets, emails, PII) is normalized to `"unknown"`.
 */
export const ALLOWED_PROP_TYPE_NAMES: ReadonlySet<string> = new Set([
  // Lowercase primitive & adapter labels
  "string",
  "number",
  "boolean",
  "function",
  "array",
  "object",
  "null",
  "undefined",
  "symbol",
  "bigint",
  "react_element",
  "vue_vnode",
  "date",
  "regexp",
  "map",
  "set",
  "promise",
  "error",
  "element",
  "node",
  "unknown",
  // Standard PascalCase JS / adapter constructor type labels
  "Object",
  "Array",
  "Date",
  "RegExp",
  "Map",
  "Set",
  "Promise",
  "Error",
  "Function",
  "Symbol",
  "ReactElement",
  "VNode",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "TypedArray",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "URL",
  "URLSearchParams",
  "WeakMap",
  "WeakSet",
]);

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
  now?: () => string;
  nowMs?: () => number;
}

interface TrackedTab {
  registration: TabRegistration;
  lastSeenMs: number;
}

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

/**
 * Default runtime boot script loader that resolves `@pev/overlay`'s built
 * `dist/boot.js` dynamically without compile-time TypeScript symbol coupling.
 */
export async function loadDefaultOverlayBootScript(): Promise<string> {
  let resolvedUrl: string;
  try {
    resolvedUrl = import.meta.resolve("@pev/overlay");
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Unable to resolve "@pev/overlay" for /boot.js: ${reason}. Build @pev/overlay before requesting /boot.js.`
    );
  }

  const entryPath = fileURLToPath(resolvedUrl);
  const bootScriptPath = path.resolve(path.dirname(entryPath), "boot.js");

  try {
    return await readFile(bootScriptPath, "utf8");
  } catch (error: unknown) {
    const errCode = (error as NodeJS.ErrnoException | null)?.code;
    if (errCode === "ENOENT") {
      throw new Error(
        `Overlay boot script was not found at "${bootScriptPath}". Run "pnpm --filter @pev/overlay build" first.`
      );
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to read overlay boot script at "${bootScriptPath}": ${reason}`
    );
  }
}

function isVueTarget(framework: string, relativePath: string): boolean {
  return (
    framework === "vue3" ||
    framework === "vue" ||
    relativePath.toLowerCase().endsWith(".vue")
  );
}

/**
 * Strictly allowlists known type-name labels in `propsShape` so a malicious or
 * buggy client cannot smuggle raw secrets, tokens, or PII through selection payloads.
 */
export function sanitizePropsShape(
  propsShape: Record<string, unknown> | undefined
): Record<string, string> | undefined {
  if (
    !propsShape ||
    typeof propsShape !== "object" ||
    Array.isArray(propsShape)
  ) {
    return undefined;
  }
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(propsShape)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      continue;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      sanitized[key] = ALLOWED_PROP_TYPE_NAMES.has(trimmed)
        ? trimmed
        : "unknown";
    } else if (value === null) {
      sanitized[key] = "null";
    } else if (Array.isArray(value)) {
      sanitized[key] = "array";
    } else {
      const inferred = typeof value;
      sanitized[key] = ALLOWED_PROP_TYPE_NAMES.has(inferred)
        ? inferred
        : "unknown";
    }
  }
  return sanitized;
}

async function collectProjectFiles(
  projectRoot: string
): Promise<string[]> {
  const discovered: string[] = [];

  async function walk(currentAbsDir: string, relPrefix: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(currentAbsDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const relPath =
        relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = path.join(currentAbsDir, entry.name);

      if (entry.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(entry.name)) {
          continue;
        }
        await walk(absPath, relPath);
      } else if (entry.isFile()) {
        discovered.push(relPath);
      }
    }
  }

  await walk(projectRoot, "");
  return discovered.sort();
}

async function readTextFileForBaseline(
  absPath: string
): Promise<string | null> {
  try {
    const info = await stat(absPath);
    if (!info.isFile() || info.size > MAX_BASELINE_FILE_BYTES) {
      return null;
    }
    const content = await readFile(absPath, "utf8");
    if (content.includes("\0")) {
      return null;
    }
    return content;
  } catch {
    return null;
  }
}

/**
 * Point. Edit. Verify. Project Supervisor Daemon.
 * Coordinates loopback HTTP security, channel isolation, multi-project lockfile,
 * Core edit transactions, static import graph, multi-tab tracking, per-changeId
 * runtime verification, and read-only / post-hoc MCP tooling.
 */
export class PevDaemon implements DaemonServerController {
  readonly projectRoot: string;
  readonly projectId: string;
  readonly nonce: string;
  readonly startedAt: string;
  readonly mcpToken: string;
  readonly proxySecret: string;
  readonly requireProxySecret: boolean;
  readonly sessions = new BrowserSessionStore();

  private readonly configuredPort: number;
  private readonly extraAllowedOrigins: readonly string[];
  private readonly tabTtlMs: number;
  private readonly hmrTimeoutMs: number;
  private readonly planTtlMs: number;
  private readonly maxIssuedPlans: number;
  private readonly bootScriptLoader: () => Promise<string>;
  private readonly isProcessAliveImpl?: (pid: number) => boolean;
  private readonly now: () => string;
  private readonly nowMs: () => number;

  private readonly fs: NodeFileSystemPort;
  private readonly journal: FileJournalStore;
  private readonly syntaxValidator: OxcSyntaxValidator;
  private readonly engine: EditTransactionEngine;
  private readonly verifier: ChangeVerifier;
  private readonly importGraph: StaticImportGraph;
  private readonly reactLocator: ReactAstLocator;
  private readonly vueLocator: VueAstLocator;

  private readonly tabs = new Map<string, TrackedTab>();
  private readonly issuedPlans = new Map<string, IssuedEditPlanRecord>();
  private readonly observations = new Map<string, RuntimeObservation>();
  private readonly pendingHmrTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly workspaceBaseline = new Map<string, string>();

  private currentSelection: SelectionSnapshot | null = null;
  private vitePortValue: number | undefined;
  private server: Server | null = null;
  private boundPort: number | undefined;
  private activeRegistration: DaemonRegistration | null = null;

  constructor(options: PevDaemonOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.projectId = computeProjectId(this.projectRoot);
    this.nonce = generateSecretToken(24);
    this.now = options.now ?? (() => new Date().toISOString());
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.startedAt = this.now();

    this.configuredPort = options.port ?? 0;
    this.vitePortValue = options.vitePort;
    this.extraAllowedOrigins = options.allowedOrigins
      ? [...options.allowedOrigins]
      : [];
    this.mcpToken = options.mcpToken ?? generateSecretToken(32);
    this.proxySecret = options.proxySecret ?? generateSecretToken(32);
    this.requireProxySecret = options.requireProxySecret ?? true;
    this.tabTtlMs =
      options.tabTtlMs !== undefined && options.tabTtlMs > 0
        ? options.tabTtlMs
        : DEFAULT_TAB_TTL_MS;
    this.hmrTimeoutMs =
      options.hmrTimeoutMs !== undefined && options.hmrTimeoutMs > 0
        ? options.hmrTimeoutMs
        : DEFAULT_HMR_TIMEOUT_MS;
    this.planTtlMs =
      options.planTtlMs !== undefined && options.planTtlMs > 0
        ? options.planTtlMs
        : DEFAULT_PLAN_TTL_MS;
    this.maxIssuedPlans =
      options.maxIssuedPlans !== undefined &&
      Number.isInteger(options.maxIssuedPlans) &&
      options.maxIssuedPlans > 0
        ? options.maxIssuedPlans
        : DEFAULT_MAX_ISSUED_PLANS;
    this.bootScriptLoader =
      options.bootScriptLoader ?? loadDefaultOverlayBootScript;
    if (options.isProcessAliveImpl) {
      this.isProcessAliveImpl = options.isProcessAliveImpl;
    }

    this.fs = new NodeFileSystemPort(this.projectRoot);
    this.journal = new FileJournalStore(
      path.join(this.projectRoot, ".pev", "journal")
    );
    this.syntaxValidator = new OxcSyntaxValidator();
    this.engine = new EditTransactionEngine({
      fs: this.fs,
      journal: this.journal,
      syntaxValidator: this.syntaxValidator,
      now: this.now,
    });
    this.verifier = new ChangeVerifier();
    this.importGraph = new StaticImportGraph();
    this.reactLocator = new ReactAstLocator();
    this.vueLocator = new VueAstLocator();
  }

  get port(): number | undefined {
    return this.boundPort;
  }

  get vitePort(): number | undefined {
    return this.vitePortValue;
  }

  get registration(): DaemonRegistration | null {
    return this.activeRegistration ? { ...this.activeRegistration } : null;
  }

  setVitePort(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new RangeError(`Invalid vitePort: ${String(port)}`);
    }
    this.vitePortValue = port;
  }

  getAllowedOrigins(): Set<string> {
    return buildAllowedOrigins({
      ...(this.vitePortValue !== undefined
        ? { vitePort: this.vitePortValue }
        : {}),
      ...(this.boundPort !== undefined ? { daemonPort: this.boundPort } : {}),
      allowedOrigins: this.extraAllowedOrigins,
    });
  }

  resolveViteOrigin(requestOrigin: string): string {
    if (this.vitePortValue !== undefined) {
      const viteOrigins = buildAllowedOrigins({ vitePort: this.vitePortValue });
      if (viteOrigins.has(requestOrigin)) {
        return requestOrigin;
      }
      return `http://127.0.0.1:${this.vitePortValue}`;
    }
    return requestOrigin;
  }

  /**
   * Starts the loopback HTTP server, scans the workspace for static imports and
   * post-hoc audit baseline, and acquires `.pev/daemon.json`.
   */
  async start(): Promise<DaemonRegistration> {
    if (this.activeRegistration && this.server) {
      return { ...this.activeRegistration };
    }

    const server = createDaemonHttpServer(this);

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      // Security invariant: strictly bind 127.0.0.1, NEVER 0.0.0.0 or ::.
      server.listen(this.configuredPort, DAEMON_BIND_HOST);
    });

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address.port !== "number") {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error("Failed to determine bound port for Point. Edit. Verify. Daemon.");
    }

    this.server = server;
    this.boundPort = address.port;

    const registration: DaemonRegistration = {
      projectId: this.projectId,
      projectRoot: this.projectRoot,
      pid: process.pid,
      startedAt: this.startedAt,
      nonce: this.nonce,
      port: address.port,
      mcpToken: this.mcpToken,
    };

    try {
      await acquireDaemonLockfile(
        registration,
        this.isProcessAliveImpl
          ? { isProcessAliveImpl: this.isProcessAliveImpl }
          : {}
      );
      await this.scanWorkspace();
    } catch (error) {
      await releaseDaemonLockfile(this.projectRoot, this.nonce).catch(
        () => false
      );
      await this.closeServer();
      throw error;
    }

    this.activeRegistration = registration;
    return { ...registration };
  }

  /**
   * Stops the daemon cleanly, clears timers/sessions, and removes `.pev/daemon.json`
   * ONLY if the lockfile's `nonce` still matches this daemon instance.
   */
  async stop(): Promise<void> {
    for (const timer of this.pendingHmrTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingHmrTimers.clear();
    this.issuedPlans.clear();
    this.sessions.clear();

    await this.closeServer();
    await releaseDaemonLockfile(this.projectRoot, this.nonce);
    this.activeRegistration = null;
  }

  private async closeServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundPort = undefined;
    if (!server) {
      return;
    }

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
  }

  /**
   * Scans workspace files (ignoring node_modules, .git, dist, .pev) to populate
   * the Oxc StaticImportGraph and capture the initial baseline for post-hoc write auditing.
   */
  async scanWorkspace(): Promise<void> {
    const relFiles = await collectProjectFiles(this.projectRoot);
    const graphFiles: Record<string, string> = {};
    this.workspaceBaseline.clear();

    for (const relFile of relFiles) {
      const normalized = this.fs.normalizeProjectPath(relFile);
      const absPath = path.resolve(this.projectRoot, normalized);
      const content = await readTextFileForBaseline(absPath);
      if (content === null) {
        continue;
      }

      this.workspaceBaseline.set(normalized, content);

      const ext = path.posix.extname(normalized).toLowerCase();
      if (IMPORT_GRAPH_EXTENSIONS.has(ext)) {
        graphFiles[normalized] = content;
      }
    }

    this.importGraph.indexFiles(graphFiles);
  }

  private pruneStaleTabs(): void {
    const cutoff = this.nowMs() - this.tabTtlMs;
    for (const [tabId, tracked] of this.tabs.entries()) {
      if (tracked.lastSeenMs < cutoff) {
        this.tabs.delete(tabId);
      }
    }
  }

  private pruneIssuedPlans(): void {
    const cutoff = this.nowMs() - this.planTtlMs;
    for (const [changeId, record] of this.issuedPlans.entries()) {
      if (record.issuedAtMs < cutoff) {
        this.issuedPlans.delete(changeId);
      }
    }
    while (this.issuedPlans.size > this.maxIssuedPlans) {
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
      issuedAtMs: this.nowMs(),
    });
    while (this.issuedPlans.size > this.maxIssuedPlans) {
      const oldestKey = this.issuedPlans.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.issuedPlans.delete(oldestKey);
    }
  }

  getConnectedTabIds(): string[] {
    this.pruneStaleTabs();
    return Array.from(this.tabs.keys()).sort();
  }

  getHealth(): DaemonHealthResponse {
    return {
      ok: true,
      projectId: this.projectId,
      projectRoot: this.projectRoot,
      pid: process.pid,
      nonce: this.nonce,
      startedAt: this.startedAt,
      ...(this.vitePortValue !== undefined
        ? { vitePort: this.vitePortValue }
        : {}),
      connectedTabs: this.getConnectedTabIds().length,
    };
  }

  async loadBootScript(): Promise<string> {
    return this.bootScriptLoader();
  }

  heartbeatTab(input: TabHeartbeatInput): {
    ok: true;
    connectedTabIds: string[];
  } {
    this.pruneStaleTabs();
    const lastSeenAt = this.now();
    this.tabs.set(input.tabId, {
      registration: {
        tabId: input.tabId,
        documentId: input.documentId,
        pageGeneration: input.pageGeneration,
        url: input.url,
        lastSeenAt,
      },
      lastSeenMs: this.nowMs(),
    });
    return {
      ok: true,
      connectedTabIds: this.getConnectedTabIds(),
    };
  }

  removeTab(tabId: string): {
    ok: true;
    removed: boolean;
    connectedTabIds: string[];
  } {
    const removed = this.tabs.delete(tabId);
    return {
      ok: true,
      removed,
      connectedTabIds: this.getConnectedTabIds(),
    };
  }

  async recordSelection(input: SelectionRequestInput): Promise<{
    ok: true;
    selection: SelectionSnapshot;
    impact: StaticImpactReport;
  }> {
    const normalizedFile = this.fs.normalizeProjectPath(input.anchor.file);
    if (isProtectedInternalPath(normalizedFile)) {
      throw new PathEscapeError(
        `Path "${normalizedFile}" targets protected internal metadata (.pev / .git) and is forbidden.`
      );
    }
    const content = await this.fs.readFile(normalizedFile);
    const impact = this.importGraph.getReferrers(normalizedFile);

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
          this.vueLocator
        );
        if (relocated.ok) {
          effectiveAnchor = relocated.anchor;
        }
      }
      capability = analyzeVueNodeCapability(effectiveAnchor, {
        observedInstances: input.observedInstances,
        staticReferrers: impact.count,
      });
    } else {
      if (effectiveAnchor.confidence === "exact_ast") {
        const relocated = await verifyOrRelocateAnchor(
          effectiveAnchor,
          content,
          this.reactLocator
        );
        if (relocated.ok) {
          effectiveAnchor = relocated.anchor;
        }
      }
      capability = analyzeReactNodeCapability(content, effectiveAnchor, {
        observedInstances: input.observedInstances,
        staticReferrers: impact.count,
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

    const selection: SelectionSnapshot = {
      anchor: effectiveAnchor,
      instance: sanitizedInstance,
      capability,
      selectedAt: this.now(),
    };

    this.currentSelection = selection;
    return { ok: true, selection, impact };
  }

  getSelection(): SelectionSnapshot | null {
    return this.currentSelection ? structuredClone(this.currentSelection) : null;
  }

  private resolveLocatorForAnchor(
    anchor: SourceAnchor,
    normalizedFile: string
  ): AstNodeLocatorPort {
    return isVueTarget(anchor.framework, normalizedFile)
      ? this.vueLocator
      : this.reactLocator;
  }

  async planEdit(input: PlanRequestInput): Promise<PlanResult> {
    const changeId =
      input.changeId ?? `chg_${randomBytes(8).toString("hex")}`;

    let normalizedFile: string;
    try {
      normalizedFile = this.fs.normalizeProjectPath(input.anchor.file);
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
    const staticReferrers = this.importGraph.getReferrers(normalizedFile).count;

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
        fs: this.fs,
        locator,
        now: this.now,
      }
    );

    if (planResult.ok) {
      this.recordIssuedPlan(planResult.plan);
    }

    return planResult;
  }

  private cancelHmrTimeout(changeId: string): void {
    const existing = this.pendingHmrTimers.get(changeId);
    if (existing) {
      clearTimeout(existing);
      this.pendingHmrTimers.delete(changeId);
    }
  }

  private startHmrTimeout(changeId: string): void {
    this.cancelHmrTimeout(changeId);
    const timer = setTimeout(() => {
      this.pendingHmrTimers.delete(changeId);
      if (this.observations.has(changeId)) {
        return;
      }

      const baseline = this.verifier.getBaseline(changeId);
      const connectedTabIds = this.getConnectedTabIds();
      const singleTabId =
        connectedTabIds.length === 1 ? connectedTabIds[0] : undefined;
      const boundTabId = baseline?.tabId ?? singleTabId;
      const tracked = boundTabId ? this.tabs.get(boundTabId) : undefined;

      const timeoutObservation: RuntimeObservation = {
        tabId: boundTabId ?? "unknown",
        documentId:
          baseline?.documentId ?? tracked?.registration.documentId ?? "unknown",
        pageGeneration:
          baseline?.pageGeneration ?? tracked?.registration.pageGeneration ?? 0,
        observedAt: this.now(),
        updateApplied: false,
        crossedFullReload: false,
        timedOut: true,
        events: [],
      };
      this.observations.set(changeId, timeoutObservation);
    }, this.hmrTimeoutMs);
    timer.unref?.();
    this.pendingHmrTimers.set(changeId, timer);
  }

  async applyEdit(input: ApplyRequestInput): Promise<ApplyEditResult> {
    let normalizedFile: string;
    try {
      normalizedFile = this.fs.normalizeProjectPath(input.plan.file);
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

    const nowMs = this.nowMs();
    if (nowMs - issuedRecord.issuedAtMs > this.planTtlMs) {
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
      this.verifier.captureBaseline(input.baseline);
    }

    const apply = await this.engine.apply(issuedRecord.plan);
    if (!apply.ok) {
      return { ok: true, apply, verification: null };
    }

    // Incrementally refresh static import graph after disk commit.
    try {
      const updatedContent = await this.fs.readFile(apply.file);
      this.importGraph.updateFile(apply.file, updatedContent);
    } catch {
      // Non-fatal: graph will refresh on next edit or scan.
    }

    this.observations.delete(apply.changeId);
    this.startHmrTimeout(apply.changeId);

    const verification = this.getVerificationEvidence(apply.changeId);
    return { ok: true, apply, verification };
  }

  async undoEdit(changeId: string): Promise<UndoResult> {
    this.cancelHmrTimeout(changeId);
    const result = await this.engine.undo(changeId);

    if (result.ok) {
      try {
        const restoredContent = await this.fs.readFile(result.file);
        this.importGraph.updateFile(result.file, restoredContent);
      } catch {
        // Non-fatal: keep undo success intact.
      }
    }

    return result;
  }

  async getJournalEntries(limit?: number): Promise<TransactionJournalEntry[]> {
    const entries = await this.journal.list();
    if (limit !== undefined && entries.length > limit) {
      return entries.slice(entries.length - limit);
    }
    return entries;
  }

  captureVerificationBaseline(baseline: RuntimeBaseline): VerificationEvidence {
    this.verifier.captureBaseline(baseline);
    return this.getVerificationEvidence(baseline.changeId);
  }

  observeVerification(
    changeId: string,
    observation: RuntimeObservation
  ): VerificationEvidence {
    this.cancelHmrTimeout(changeId);
    this.observations.set(changeId, structuredClone(observation));
    return this.getVerificationEvidence(changeId);
  }

  getVerificationEvidence(changeId: string): VerificationEvidence {
    const connectedTabIds = this.getConnectedTabIds();
    const observation = this.observations.get(changeId);
    return this.verifier.evaluate({
      changeId,
      connectedTabIds,
      ...(observation !== undefined ? { observation } : {}),
      now: this.now,
    });
  }

  getImpact(file: string): StaticImpactReport {
    const normalized = this.fs.normalizeProjectPath(file);
    return this.importGraph.getReferrers(normalized);
  }

  /**
   * Strictly read-only post-hoc write audit comparing startup workspace baseline
   * against current disk contents. Enforces strict path containment on all inputs.
   */
  async auditChanges(input: McpAuditRequest): Promise<WriteAuditReport> {
    const normalizedAllowed = input.allowedFiles.map((file) =>
      this.fs.normalizeProjectPath(file)
    );

    const targetFiles = new Set<string>();
    if (input.files !== undefined) {
      for (const file of input.files) {
        targetFiles.add(this.fs.normalizeProjectPath(file));
      }
    } else {
      for (const file of this.workspaceBaseline.keys()) {
        targetFiles.add(file);
      }
      for (const file of normalizedAllowed) {
        targetFiles.add(file);
      }
      const currentDiskFiles = await collectProjectFiles(this.projectRoot);
      for (const file of currentDiskFiles) {
        targetFiles.add(this.fs.normalizeProjectPath(file));
      }
    }

    const beforeFiles: Record<string, string | undefined> = {};
    const afterFiles: Record<string, string | undefined> = {};

    for (const file of Array.from(targetFiles).sort()) {
      beforeFiles[file] = this.workspaceBaseline.get(file);

      const absPath = path.resolve(this.projectRoot, file);
      if (await this.fs.exists(file)) {
        const diskText = await readTextFileForBaseline(absPath);
        afterFiles[file] = diskText ?? undefined;
      } else {
        afterFiles[file] = undefined;
      }
    }

    return auditWorkspaceChanges({
      allowedFiles: normalizedAllowed,
      beforeFiles,
      afterFiles,
      now: this.now,
    });
  }
}
