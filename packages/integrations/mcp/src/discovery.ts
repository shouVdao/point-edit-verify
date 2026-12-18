import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  DaemonHealthResponse,
  DaemonRegistration,
} from "@pev/protocol";

export const DAEMON_NOT_RUNNING_GUIDANCE =
  "Point. Edit. Verify. Daemon is not running for this project. Start it by running 'pev dev' in the project root.";

export type DaemonDiscoveryFailureCode =
  | "NOT_FOUND"
  | "INVALID_REGISTRATION"
  | "DAEMON_NOT_RUNNING"
  | "INSTANCE_MISMATCH";

export type DaemonDiscoveryResult =
  | {
      ok: true;
      registration: DaemonRegistration;
      daemonJsonPath: string;
      health: DaemonHealthResponse;
    }
  | {
      ok: false;
      code: DaemonDiscoveryFailureCode;
      message: string;
      guidance: string;
    };

export interface DiscoverDaemonOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  isProcessAliveImpl?: (pid: number) => boolean;
}

const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isValidPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65_535
  );
}

/**
 * Validates raw JSON parsed from `.pev/daemon.json` against DaemonRegistration.
 */
export function parseDaemonRegistration(raw: unknown): DaemonRegistration | null {
  if (!isRecord(raw)) {
    return null;
  }

  const { projectId, projectRoot, pid, startedAt, nonce, port, mcpToken } = raw;
  if (
    !isNonEmptyString(projectId) ||
    !isNonEmptyString(projectRoot) ||
    !isPositiveInteger(pid) ||
    !isNonEmptyString(startedAt) ||
    !isNonEmptyString(nonce) ||
    !isValidPort(port) ||
    !isNonEmptyString(mcpToken)
  ) {
    return null;
  }

  if (/[\r\n]/.test(mcpToken)) {
    return null;
  }

  return {
    projectId,
    projectRoot,
    pid,
    startedAt,
    nonce,
    port,
    mcpToken,
  };
}

/**
 * Walks up parent directories from `startDir` looking for `.pev/daemon.json`.
 */
export async function findDaemonJsonPath(startDir: string): Promise<string | null> {
  let currentDir = path.resolve(startDir);

  while (true) {
    const candidate = path.join(currentDir, ".pev", "daemon.json");
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        return candidate;
      }
    } catch {
      // Directory does not contain .pev/daemon.json; continue ascending.
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return null;
    }
    currentDir = parentDir;
  }
}

/**
 * Safely checks whether a process with the given positive PID is alive.
 * `EPERM` means the process exists (owned by another user/elevation level);
 * `ESRCH` means no process with that PID exists.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

function validateHealthResponse(
  raw: unknown,
  registration: DaemonRegistration
): DaemonHealthResponse | null {
  if (!isRecord(raw)) {
    return null;
  }

  if (
    raw.ok !== true ||
    raw.nonce !== registration.nonce ||
    raw.pid !== registration.pid
  ) {
    return null;
  }

  if (
    raw.projectId !== undefined &&
    raw.projectId !== registration.projectId
  ) {
    return null;
  }

  const projectId = isNonEmptyString(raw.projectId)
    ? raw.projectId
    : registration.projectId;
  const projectRoot = isNonEmptyString(raw.projectRoot)
    ? raw.projectRoot
    : registration.projectRoot;
  const startedAt = isNonEmptyString(raw.startedAt)
    ? raw.startedAt
    : registration.startedAt;
  const connectedTabs =
    typeof raw.connectedTabs === "number" &&
    Number.isInteger(raw.connectedTabs) &&
    raw.connectedTabs >= 0
      ? raw.connectedTabs
      : 0;

  const response: DaemonHealthResponse = {
    ok: true,
    projectId,
    projectRoot,
    pid: registration.pid,
    nonce: registration.nonce,
    startedAt,
    connectedTabs,
  };

  if (isValidPort(raw.vitePort)) {
    response.vitePort = raw.vitePort;
  }

  return response;
}

/**
 * Discovers and cryptographically verifies the running Point. Edit. Verify. Daemon for `cwd`.
 * Connects strictly to `127.0.0.1` loopback and verifies PID + instance nonce.
 */
export async function discoverRunningDaemon(
  cwd: string,
  options: DiscoverDaemonOptions = {}
): Promise<DaemonDiscoveryResult> {
  const daemonJsonPath = await findDaemonJsonPath(cwd);
  if (!daemonJsonPath) {
    return {
      ok: false,
      code: "NOT_FOUND",
      message: `No .pev/daemon.json found searching upwards from ${path.resolve(cwd)}.`,
      guidance: DAEMON_NOT_RUNNING_GUIDANCE,
    };
  }

  let rawText: string;
  try {
    rawText = await readFile(daemonJsonPath, "utf8");
  } catch (error: unknown) {
    const errCode = (error as NodeJS.ErrnoException | null)?.code;
    return {
      ok: false,
      code: errCode === "ENOENT" ? "NOT_FOUND" : "INVALID_REGISTRATION",
      message: `Unable to read daemon registration at ${daemonJsonPath}.`,
      guidance: DAEMON_NOT_RUNNING_GUIDANCE,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      code: "INVALID_REGISTRATION",
      message: `Malformed JSON in ${daemonJsonPath}.`,
      guidance: DAEMON_NOT_RUNNING_GUIDANCE,
    };
  }

  const registration = parseDaemonRegistration(parsedJson);
  if (!registration) {
    return {
      ok: false,
      code: "INVALID_REGISTRATION",
      message: `Invalid or incomplete daemon registration fields in ${daemonJsonPath}.`,
      guidance: DAEMON_NOT_RUNNING_GUIDANCE,
    };
  }

  const checkAlive = options.isProcessAliveImpl ?? isProcessAlive;
  if (!checkAlive(registration.pid)) {
    return {
      ok: false,
      code: "DAEMON_NOT_RUNNING",
      message: `Stale daemon registration in ${daemonJsonPath}: PID ${registration.pid} is not running.`,
      guidance: DAEMON_NOT_RUNNING_GUIDANCE,
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_HEALTH_TIMEOUT_MS;

  // Security invariant: strictly loopback 127.0.0.1, never follow redirects.
  const healthUrl = `http://127.0.0.1:${registration.port}/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  let httpResponse: Response;
  try {
    httpResponse = await fetchImpl(healthUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
      redirect: "error",
      signal: controller.signal,
    });
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: "DAEMON_NOT_RUNNING",
      message: `Failed to reach Point. Edit. Verify. Daemon health endpoint on 127.0.0.1:${registration.port}: ${reason}`,
      guidance: DAEMON_NOT_RUNNING_GUIDANCE,
    };
  } finally {
    clearTimeout(timer);
  }

  if (!httpResponse.ok) {
    return {
      ok: false,
      code: "DAEMON_NOT_RUNNING",
      message: `Point. Edit. Verify. Daemon health endpoint on 127.0.0.1:${registration.port} returned HTTP ${httpResponse.status}.`,
      guidance: DAEMON_NOT_RUNNING_GUIDANCE,
    };
  }

  let healthBody: unknown;
  try {
    healthBody = await httpResponse.json();
  } catch {
    return {
      ok: false,
      code: "INSTANCE_MISMATCH",
      message: `Service on 127.0.0.1:${registration.port} did not return valid JSON health payload.`,
      guidance: DAEMON_NOT_RUNNING_GUIDANCE,
    };
  }

  const health = validateHealthResponse(healthBody, registration);
  if (!health) {
    return {
      ok: false,
      code: "INSTANCE_MISMATCH",
      message: `Service on 127.0.0.1:${registration.port} failed PID/nonce verification against ${daemonJsonPath}.`,
      guidance: DAEMON_NOT_RUNNING_GUIDANCE,
    };
  }

  return {
    ok: true,
    registration,
    daemonJsonPath,
    health,
  };
}
