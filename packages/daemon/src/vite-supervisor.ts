import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export type ViteSupervisorStatus = "running" | "exited" | "stopped";

export interface ViteProcessSupervisorOptions {
  projectRoot: string;
  vitePort: number;
  daemonPort: number;
  proxySecret: string;
  nonce: string;
  /** Optional explicit path to Vite's JS CLI entrypoint (auto-resolved if omitted). */
  viteBinPath?: string;
  /** Extra non-secret CLI arguments forwarded to Vite (e.g. `["--host", "127.0.0.1"]`). */
  extraArgs?: readonly string[];
  /** Pipe Vite stdout/stderr to current process stdio (default: false). */
  inheritOutput?: boolean;
  /** Timeout before escalating SIGTERM to SIGKILL on stop (default: 3000ms). */
  stopTimeoutMs?: number;
  onPortDetected?: (port: number) => void;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

const ANSI_ESCAPE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g;

const LOCAL_URL_PORT_PATTERN =
  /Local:\s+https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})\b/i;

/**
 * Strips ANSI escape codes and extracts Vite's actual listening port from its
 * `Local: http://localhost:<port>/` banner output.
 */
export function parseViteListeningPort(chunk: string): number | null {
  const clean = chunk.replace(ANSI_ESCAPE_PATTERN, "");
  const match = LOCAL_URL_PORT_PATTERN.exec(clean);
  if (!match || !match[1]) {
    return null;
  }
  const port = Number.parseInt(match[1], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return null;
  }
  return port;
}

function resolveViteBinFromPackageJson(vitePkgJsonPath: string): string {
  const raw = readFileSync(vitePkgJsonPath, "utf8");
  const parsed = JSON.parse(raw) as {
    bin?: string | Record<string, string>;
  };
  const binRel =
    typeof parsed.bin === "string"
      ? parsed.bin
      : typeof parsed.bin?.vite === "string"
        ? parsed.bin.vite
        : "bin/vite.js";
  return path.resolve(path.dirname(vitePkgJsonPath), binRel);
}

/**
 * Resolves the JS CLI entrypoint of `vite` from `projectRoot` first,
 * falling back to the daemon package's resolution scope.
 */
export function resolveViteBinPath(projectRoot: string): string {
  const resolvedRoot = path.resolve(projectRoot);
  const projectRequire = createRequire(path.join(resolvedRoot, "package.json"));

  try {
    const vitePkgPath = projectRequire.resolve("vite/package.json");
    return resolveViteBinFromPackageJson(vitePkgPath);
  } catch {
    // Fall back to daemon module resolution scope.
  }

  const localRequire = createRequire(import.meta.url);
  try {
    const vitePkgPath = localRequire.resolve("vite/package.json");
    return resolveViteBinFromPackageJson(vitePkgPath);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Unable to resolve Vite CLI entrypoint from "${resolvedRoot}": ${reason}`
    );
  }
}

/**
 * Supervises the project's sole Vite dev server child process.
 * Security invariants:
 * - Always uses `spawn(process.execPath, [...], { shell: false })`.
 * - Never passes secrets or tokens via CLI argv (only via dedicated env vars).
 * - Never exposes `mcpToken` to the Vite child process.
 */
export class ViteProcessSupervisor {
  private readonly options: ViteProcessSupervisorOptions;
  private child: ChildProcess | null = null;
  private currentStatus: ViteSupervisorStatus = "stopped";
  private detectedPort: number | undefined;
  private lastArgs: string[] = [];
  private lastExitCode: number | null = null;
  private lastExitSignal: NodeJS.Signals | null = null;
  private stopping = false;

  constructor(options: ViteProcessSupervisorOptions) {
    if (
      !Number.isInteger(options.vitePort) ||
      options.vitePort < 0 ||
      options.vitePort > 65_535
    ) {
      throw new RangeError(`Invalid vitePort: ${String(options.vitePort)}`);
    }
    if (
      !Number.isInteger(options.daemonPort) ||
      options.daemonPort < 1 ||
      options.daemonPort > 65_535
    ) {
      throw new RangeError(`Invalid daemonPort: ${String(options.daemonPort)}`);
    }
    if (!options.proxySecret || /[\r\n\0]/.test(options.proxySecret)) {
      throw new Error("Invalid proxySecret for ViteProcessSupervisor.");
    }
    this.options = options;
  }

  status(): ViteSupervisorStatus {
    return this.currentStatus;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get listeningPort(): number | undefined {
    return this.detectedPort;
  }

  get args(): readonly string[] {
    return [...this.lastArgs];
  }

  get exitInfo(): {
    code: number | null;
    signal: NodeJS.Signals | null;
  } {
    return { code: this.lastExitCode, signal: this.lastExitSignal };
  }

  /**
   * Launches the sole Vite child process. Refuses to launch a duplicate instance
   * if one is already running.
   */
  start(): ChildProcess {
    if (this.currentStatus === "running" && this.child) {
      throw new Error(
        `Sole Vite child process is already running (PID ${this.child.pid ?? "unknown"}).`
      );
    }

    const projectRoot = path.resolve(this.options.projectRoot);
    const viteBinPath =
      this.options.viteBinPath ?? resolveViteBinPath(projectRoot);
    const extraArgs = this.options.extraArgs ? [...this.options.extraArgs] : [];

    // Secrets are NEVER placed in CLI argv.
    const argv = [
      viteBinPath,
      "--port",
      String(this.options.vitePort),
      ...extraArgs,
    ];

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PEV_DAEMON_PORT: String(this.options.daemonPort),
      PEV_DAEMON_PROXY_SECRET: this.options.proxySecret,
      PEV_PROJECT_ROOT: projectRoot,
      PEV_DAEMON_NONCE: this.options.nonce,
    };
    // Ensure external MCP credentials never leak into Vite or user dev tooling.
    delete childEnv.PEV_MCP_TOKEN;

    this.stopping = false;
    this.detectedPort = undefined;
    this.lastExitCode = null;
    this.lastExitSignal = null;
    this.lastArgs = argv;

    const child = spawn(process.execPath, argv, {
      cwd: projectRoot,
      shell: false,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    this.child = child;
    this.currentStatus = "running";

    let stdoutBuffer = "";

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (this.options.inheritOutput) {
        process.stdout.write(chunk);
      }
      this.options.onStdout?.(chunk);

      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";

      for (const line of lines) {
        const port = parseViteListeningPort(line);
        if (port !== null && port !== this.detectedPort) {
          this.detectedPort = port;
          this.options.onPortDetected?.(port);
        }
      }
      // Also inspect incomplete trailing buffer in case output arrived without trailing newline.
      const trailingPort = parseViteListeningPort(stdoutBuffer);
      if (trailingPort !== null && trailingPort !== this.detectedPort) {
        this.detectedPort = trailingPort;
        this.options.onPortDetected?.(trailingPort);
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (this.options.inheritOutput) {
        process.stderr.write(chunk);
      }
      this.options.onStderr?.(chunk);
    });

    child.once("exit", (code, signal) => {
      this.lastExitCode = code;
      this.lastExitSignal = signal;
      this.child = null;
      this.currentStatus = this.stopping ? "stopped" : "exited";
      this.options.onExit?.(code, signal);
    });

    child.once("error", () => {
      this.child = null;
      this.currentStatus = this.stopping ? "stopped" : "exited";
    });

    return child;
  }

  /**
   * Gracefully terminates the supervised Vite child process with timeout escalation.
   * Safe on both Windows and POSIX.
   */
  async stop(): Promise<void> {
    const child = this.child;
    this.stopping = true;

    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.child = null;
      this.currentStatus = "stopped";
      return;
    }

    const timeoutMs =
      this.options.stopTimeoutMs !== undefined && this.options.stopTimeoutMs > 0
        ? this.options.stopTimeoutMs
        : 3_000;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(fallbackTimer);
        this.child = null;
        this.currentStatus = "stopped";
        resolve();
      };

      child.once("exit", finish);
      child.once("close", finish);

      const killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        } catch {
          // Process may have already terminated.
        }
      }, timeoutMs);
      killTimer.unref?.();

      const fallbackTimer = setTimeout(() => {
        finish();
      }, timeoutMs + 1_500);
      fallbackTimer.unref?.();

      try {
        child.kill("SIGTERM");
      } catch {
        finish();
      }
    });
  }
}
