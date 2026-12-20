#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type {
  DaemonHealthResponse,
  ExternalEvidenceSourceKind,
  PevModesConfig,
} from "@pev/protocol";
import { PevDaemon } from "./daemon.js";
import {
  DAEMON_LOCKFILE_NAME,
  PEV_DIR_NAME,
  isProcessAlive,
  readDaemonLockfile,
} from "./lockfile.js";
import { packEvidenceBundleFromDisk } from "./report-packer.js";
import { ViteProcessSupervisor } from "./vite-supervisor.js";

export interface ParsedReportPackOptions {
  subcommand: "pack";
  reportFile?: string;
  stdin?: boolean;
  files: string[];
  source?: ExternalEvidenceSourceKind;
  contractFile?: string;
  outFile?: string;
  startedAt?: string;
}

export interface CliIoStreams {
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
}

export interface ParsedCliCommand {
  command: "dev" | "health" | "mcp" | "report" | "help";
  root: string;
  vitePort: number;
  daemonPort: number;
  host?: string;
  headless?: boolean;
  modes?: PevModesConfig;
  reportPack?: ParsedReportPackOptions;
}

const DEFAULT_VITE_PORT = 5173;
const DEFAULT_DAEMON_PORT = 0;

function parsePortFlag(flagName: string, rawValue: string | undefined): number {
  if (!rawValue) {
    throw new Error(`Missing value for ${flagName}.`);
  }
  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error(
      `Invalid value for ${flagName}: "${rawValue}". Expected an integer between 0 and 65535.`
    );
  }
  return parsed;
}

export function parseCliArgs(
  argv: readonly string[],
  cwd: string = process.cwd()
): ParsedCliCommand {
  const args = [...argv];
  const first = args[0];

  if (!first || first === "-h" || first === "--help" || first === "help") {
    return {
      command: "help",
      root: path.resolve(cwd),
      vitePort: DEFAULT_VITE_PORT,
      daemonPort: DEFAULT_DAEMON_PORT,
    };
  }

  if (
    first !== "dev" &&
    first !== "health" &&
    first !== "mcp" &&
    first !== "report"
  ) {
    throw new Error(
      `Unknown command "${first}". Expected one of: dev, health, mcp, report.`
    );
  }

  let root = path.resolve(cwd);
  let vitePort = DEFAULT_VITE_PORT;
  let daemonPort = DEFAULT_DAEMON_PORT;
  let host: string | undefined;
  let headless: boolean | undefined;
  let modes: PevModesConfig | undefined;

  if (first === "report") {
    const sub = args[1];
    if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
      return {
        command: "help",
        root,
        vitePort,
        daemonPort,
      };
    }
    if (sub !== "pack") {
      throw new Error(
        `Unknown report subcommand "${sub}". Expected: pack (usage: pev report pack ...).`
      );
    }

    let reportFile: string | undefined;
    let stdin = false;
    const files: string[] = [];
    let source: ExternalEvidenceSourceKind | undefined;
    let contractFile: string | undefined;
    let outFile: string | undefined;
    let startedAt: string | undefined;

    for (let i = 2; i < args.length; i += 1) {
      const token = args[i]!;
      if (token === "-h" || token === "--help") {
        return {
          command: "help",
          root,
          vitePort,
          daemonPort,
        };
      }

      const eqIdx = token.indexOf("=");
      const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
      const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);
      const nextValue = (): string | undefined => {
        if (inlineValue !== undefined) {
          return inlineValue;
        }
        i += 1;
        return args[i];
      };

      switch (flag) {
        case "--root": {
          const val = nextValue();
          if (!val) {
            throw new Error("Missing value for --root.");
          }
          root = path.resolve(cwd, val);
          break;
        }
        case "--report-file":
        case "--vitest-report": {
          const val = nextValue();
          if (!val) {
            throw new Error(`Missing value for ${flag}.`);
          }
          reportFile = val;
          break;
        }
        case "--stdin": {
          stdin = true;
          break;
        }
        case "--file": {
          const val = nextValue();
          if (!val) {
            throw new Error("Missing value for --file.");
          }
          files.push(val);
          break;
        }
        case "--files": {
          const val = nextValue();
          if (!val) {
            throw new Error("Missing value for --files.");
          }
          for (const part of val.split(",")) {
            const trimmed = part.trim();
            if (trimmed.length > 0) {
              files.push(trimmed);
            }
          }
          break;
        }
        case "--source": {
          const val = nextValue();
          if (
            val !== "vitest_json" &&
            val !== "openapi_diff" &&
            val !== "structured_report"
          ) {
            throw new Error(
              `Invalid value for --source: "${String(val ?? "")}". Expected one of: vitest_json, openapi_diff, structured_report.`
            );
          }
          source = val;
          break;
        }
        case "--contract-file": {
          const val = nextValue();
          if (!val) {
            throw new Error("Missing value for --contract-file.");
          }
          contractFile = val;
          break;
        }
        case "--out": {
          const val = nextValue();
          if (!val) {
            throw new Error("Missing value for --out.");
          }
          outFile = val;
          break;
        }
        case "--started-at": {
          const val = nextValue();
          if (!val) {
            throw new Error("Missing value for --started-at.");
          }
          startedAt = val;
          break;
        }
        default: {
          throw new Error(`Unknown option "${flag}" for "pev report pack".`);
        }
      }
    }

    if (stdin && reportFile !== undefined) {
      throw new Error("Pass either --stdin or --report-file/--vitest-report, not both.");
    }
    if (
      !stdin &&
      reportFile === undefined &&
      contractFile === undefined &&
      source !== "structured_report"
    ) {
      throw new Error(
        'pev report pack requires at least one of --report-file <vitest.json>, --stdin, --contract-file <openapi.json>, or --source structured_report.'
      );
    }

    return {
      command: "report",
      root,
      vitePort,
      daemonPort,
      reportPack: {
        subcommand: "pack",
        files,
        ...(reportFile !== undefined ? { reportFile } : {}),
        ...(stdin ? { stdin: true } : {}),
        ...(source !== undefined ? { source } : {}),
        ...(contractFile !== undefined ? { contractFile } : {}),
        ...(outFile !== undefined ? { outFile } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
      },
    };
  }

  for (let i = 1; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "-h" || token === "--help") {
      return {
        command: "help",
        root,
        vitePort,
        daemonPort,
      };
    }

    const eqIdx = token.indexOf("=");
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);
    const nextValue = (): string | undefined => {
      if (inlineValue !== undefined) {
        return inlineValue;
      }
      i += 1;
      return args[i];
    };

    switch (flag) {
      case "--root": {
        const val = nextValue();
        if (!val) {
          throw new Error("Missing value for --root.");
        }
        root = path.resolve(cwd, val);
        break;
      }
      case "--port": {
        vitePort = parsePortFlag("--port", nextValue());
        break;
      }
      case "--daemon-port": {
        daemonPort = parsePortFlag("--daemon-port", nextValue());
        break;
      }
      case "--host": {
        const val = nextValue();
        if (!val) {
          throw new Error("Missing value for --host.");
        }
        host = val;
        break;
      }
      case "--headless":
      case "--no-vite": {
        headless = true;
        break;
      }
      case "--enable-mode": {
        const val = nextValue();
        if (!val) {
          throw new Error("Missing value for --enable-mode.");
        }
        modes = modes ?? {};
        if (val === "headless_context") {
          modes.headlessContext = true;
        } else if (val === "contract_and_test_evidence") {
          modes.contractAndTestEvidence = true;
        } else if (val === "backend_runtime_observability") {
          modes.backendRuntimeObservability = true;
        } else {
          throw new Error(
            `Unknown mode "${val}". Expected one of: headless_context, contract_and_test_evidence, backend_runtime_observability.`
          );
        }
        break;
      }
      default: {
        throw new Error(`Unknown option "${flag}".`);
      }
    }
  }

  return {
    command: first,
    root,
    vitePort,
    daemonPort,
    ...(host !== undefined ? { host } : {}),
    ...(headless ? { headless: true } : {}),
    ...(modes !== undefined ? { modes } : {}),
  };
}

function formatUsage(): string {
  return [
    "Point. Edit. Verify. CLI (pev)",
    "",
    "Usage:",
    "  pev dev [--root <dir>] [--port <vitePort>] [--daemon-port <port>] [--host <host>] [--headless] [--enable-mode <mode>]",
    "  pev health [--root <dir>]",
    "  pev mcp [--root <dir>]",
    "  pev report pack [--root <dir>] [--report-file <vitest.json> | --stdin] [--files <p1,p2,...>] [--contract-file <openapi.json>] [--out <.pev/reports/bundle.json>]",
    "",
    "Optional modes (default OFF; see docs/optional-modes-guide.md):",
    "  --headless                   Start Daemon on 127.0.0.1 without spawning Vite (for pure-backend / headless MCP usage)",
    "  headless_context             Allow headless .agent/skill queries without an active browser tab",
    "  contract_and_test_evidence   Enable read-only external test & OpenAPI contract report ingestion",
    "",
    "Evidence packing (read-only, zero test command execution):",
    "  pev report pack binds worktreeRoot, live file SHA-256 hashes, file mtimes, startedAt, reportedAt,",
    "  and Vitest JSON into a digest-protected bundle for `pev_ingest_check_report({ changeId, evidenceBundleFile })`.",
    "",
    "Security invariants:",
    "  - Daemon ALWAYS binds strictly to 127.0.0.1 and validates socket.remoteAddress.",
    "  - Passing --host only forwards to the supervised Vite child process; Point. Edit. Verify. routes stay loopback-only.",
    "  - MCP and `pev report pack` NEVER execute shell or test commands.",
  ].join("\n");
}

async function findProjectRootWithDaemonJson(
  startDir: string
): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, PEV_DIR_NAME, DAEMON_LOCKFILE_NAME);
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        return current;
      }
    } catch {
      // Keep ascending parent directories.
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

async function runHealthCommand(root: string): Promise<number> {
  const discoveredRoot = await findProjectRootWithDaemonJson(root);
  if (!discoveredRoot) {
    process.stderr.write(
      `Point. Edit. Verify. Daemon is not running (no .pev/daemon.json found from "${root}").\nStart it with: pev dev --root "${root}"\n`
    );
    return 1;
  }

  const registration = await readDaemonLockfile(discoveredRoot);
  if (!registration) {
    process.stderr.write(
      `Invalid .pev/daemon.json in "${discoveredRoot}". Restart with 'pev dev'.\n`
    );
    return 1;
  }

  if (!isProcessAlive(registration.pid)) {
    process.stderr.write(
      `Stale .pev/daemon.json in "${discoveredRoot}": PID ${registration.pid} is not running.\n`
    );
    return 1;
  }

  const healthUrl = `http://127.0.0.1:${registration.port}/health`;
  try {
    const response = await fetch(healthUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
    });

    if (!response.ok) {
      process.stderr.write(
        `Daemon health endpoint ${healthUrl} returned HTTP ${response.status}.\n`
      );
      return 1;
    }

    const health = (await response.json()) as DaemonHealthResponse;
    if (
      health.ok !== true ||
      health.pid !== registration.pid ||
      health.nonce !== registration.nonce
    ) {
      process.stderr.write(
        `Daemon health check failed PID/nonce verification against .pev/daemon.json.\n`
      );
      return 1;
    }

    process.stdout.write(`${JSON.stringify(health, null, 2)}\n`);
    return 0;
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `Failed to contact Point. Edit. Verify. Daemon at ${healthUrl}: ${reason}\n`
    );
    return 1;
  }
}

async function runMcpCommand(root: string): Promise<number> {
  try {
    const specifier = "@pev/mcp";
    const mcpModule = (await import(specifier)) as {
      createStdioMcpBridge?: (options: {
        cwd: string;
        input: NodeJS.ReadStream;
        output: NodeJS.WriteStream;
      }) => { closed: Promise<void> };
    };

    if (typeof mcpModule.createStdioMcpBridge === "function") {
      const bridge = mcpModule.createStdioMcpBridge({
        cwd: root,
        input: process.stdin,
        output: process.stdout,
      });
      await bridge.closed;
      return 0;
    }
  } catch {
    // Fall through to guidance below when @pev/mcp is not installed.
  }

  process.stderr.write(
    [
      'Unable to launch stdio MCP bridge directly because "@pev/mcp" is not installed in this environment.',
      "To connect an external Coding Agent via MCP:",
      '  1. Start the project supervisor:  pev dev --root "<project>"',
      "  2. Run the MCP stdio bridge:      pev-mcp (from @pev/mcp)",
      "  3. Or configure Streamable HTTP:  POST http://127.0.0.1:<port>/mcp with Authorization: Bearer <mcpToken> from .pev/daemon.json",
    ].join("\n") + "\n"
  );
  return 1;
}

async function runDevCommand(parsed: ParsedCliCommand): Promise<number> {
  const daemon = new PevDaemon({
    projectRoot: parsed.root,
    port: parsed.daemonPort,
    vitePort: parsed.vitePort,
    requireProxySecret: true,
    ...(parsed.modes ? { modes: parsed.modes } : {}),
  });

  const registration = await daemon.start();
  process.stdout.write(
    `[pev] Daemon listening strictly on http://127.0.0.1:${registration.port} (projectId=${registration.projectId})\n`
  );

  let shuttingDown = false;
  let resolveExit!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  if (parsed.headless) {
    process.stdout.write(
      `[pev] Running in headless mode (--headless; Vite child process skipped). MCP ready via .pev/daemon.json.\n`
    );
    const shutdownHeadless = async (exitCode: number): Promise<void> => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      await daemon.stop().catch(() => {});
      resolveExit(exitCode);
    };
    const onSigInt = (): void => {
      void shutdownHeadless(0);
    };
    const onSigTerm = (): void => {
      void shutdownHeadless(0);
    };
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
    return done;
  }

  if (parsed.host) {
    process.stdout.write(
      `[pev] Forwarding --host ${parsed.host} to Vite; Point. Edit. Verify. Daemon & /__pev routes remain strictly loopback-only.\n`
    );
  }

  const extraArgs: string[] = [];
  if (parsed.host) {
    extraArgs.push("--host", parsed.host);
  }

  const supervisor = new ViteProcessSupervisor({
    projectRoot: parsed.root,
    vitePort: parsed.vitePort,
    daemonPort: registration.port,
    proxySecret: daemon.proxySecret,
    nonce: registration.nonce,
    extraArgs,
    inheritOutput: true,
    onPortDetected(detectedPort) {
      daemon.setVitePort(detectedPort);
      process.stdout.write(
        `[pev] Detected Vite server on port ${detectedPort}.\n`
      );
    },
    onExit(code) {
      if (!shuttingDown) {
        void shutdown(code ?? 1);
      }
    },
  });

  const shutdown = async (exitCode: number): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await supervisor.stop().catch(() => {});
    await daemon.stop().catch(() => {});
    resolveExit(exitCode);
  };

  const onSigInt = (): void => {
    void shutdown(0);
  };
  const onSigTerm = (): void => {
    void shutdown(0);
  };

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  try {
    supervisor.start();
  } catch (error) {
    await daemon.stop().catch(() => {});
    throw error;
  }

  return done;
}

async function runReportPackCommand(
  parsed: ParsedCliCommand,
  io: Required<CliIoStreams>
): Promise<number> {
  const opts = parsed.reportPack;
  if (!opts) {
    io.stderr.write("Error: Missing report pack options.\n");
    return 1;
  }

  try {
    const result = await packEvidenceBundleFromDisk({
      projectRoot: parsed.root,
      ...(opts.files.length > 0 ? { files: opts.files } : {}),
      ...(opts.source !== undefined ? { source: opts.source } : {}),
      ...(opts.reportFile !== undefined ? { reportFile: opts.reportFile } : {}),
      ...(opts.stdin ? { stdinStream: io.stdin } : {}),
      ...(opts.contractFile !== undefined
        ? { contractFile: opts.contractFile }
        : {}),
      ...(opts.outFile !== undefined ? { outFile: opts.outFile } : {}),
      ...(opts.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
    });

    if (!result.ok) {
      io.stderr.write(
        `[pev report pack] FAILED (${result.code}): ${result.error}\n`
      );
      return 1;
    }

    if (result.outFile !== undefined) {
      io.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            evidenceBundleFile: result.outFile,
            format: result.bundle.format,
            version: result.bundle.version,
            source: result.bundle.source,
            worktreeRoot: result.bundle.worktreeRoot,
            startedAt: result.bundle.startedAt,
            reportedAt: result.bundle.reportedAt,
            ...(result.bundle.reportStartTimeMs !== undefined
              ? { reportStartTimeMs: result.bundle.reportStartTimeMs }
              : {}),
            fileCount: Object.keys(result.bundle.fileHashes).length,
            bundleDigest: result.bundle.bundleDigest,
          },
          null,
          2
        )}\n`
      );
    } else {
      io.stdout.write(`${JSON.stringify(result.bundle, null, 2)}\n`);
    }
    return 0;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`[pev report pack] Error: ${message}\n`);
    return 1;
  }
}

export async function runCli(
  argv: readonly string[],
  cwd: string = process.cwd(),
  io: CliIoStreams = {}
): Promise<number> {
  const streams: Required<CliIoStreams> = {
    stdin: io.stdin ?? process.stdin,
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
  };

  let parsed: ParsedCliCommand;
  try {
    parsed = parseCliArgs(argv, cwd);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    streams.stderr.write(`Error: ${message}\n\n${formatUsage()}\n`);
    return 1;
  }

  switch (parsed.command) {
    case "help":
      streams.stdout.write(`${formatUsage()}\n`);
      return 0;
    case "health":
      return runHealthCommand(parsed.root);
    case "mcp":
      return runMcpCommand(parsed.root);
    case "report":
      return runReportPackCommand(parsed, streams);
    case "dev":
      return runDevCommand(parsed);
  }
}

export interface DirectCliInvocationOptions {
  platform?: NodeJS.Platform;
  realpath?: (filePath: string) => string;
  cwd?: string;
}

function defaultRealpathSync(filePath: string): string {
  try {
    return realpathSync.native(filePath);
  } catch {
    return realpathSync(filePath);
  }
}

function resolveCanonicalCliPath(
  targetPath: string,
  options: {
    realpath: (filePath: string) => string;
    platform: NodeJS.Platform;
    cwd?: string;
  }
): string {
  const fallbackResolved =
    options.cwd !== undefined
      ? path.resolve(options.cwd, targetPath)
      : path.resolve(targetPath);
  const realpathInput =
    options.cwd !== undefined ? fallbackResolved : targetPath;

  let canonical: string;
  try {
    canonical = path.resolve(options.realpath(realpathInput));
  } catch {
    canonical = fallbackResolved;
  }

  return options.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function isDirectCliInvocation(
  argv1: string | undefined,
  moduleUrl: string,
  options: DirectCliInvocationOptions = {}
): boolean {
  if (!argv1) {
    return false;
  }

  let modulePath: string;
  try {
    modulePath = fileURLToPath(moduleUrl);
  } catch {
    return false;
  }

  const platform = options.platform ?? process.platform;
  const realpath = options.realpath ?? defaultRealpathSync;

  const resolvedArgv = resolveCanonicalCliPath(argv1, {
    realpath,
    platform,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });
  const resolvedModule = resolveCanonicalCliPath(modulePath, {
    realpath,
    platform,
  });

  return resolvedArgv === resolvedModule;
}

const isMainModule = isDirectCliInvocation(process.argv[1], import.meta.url);

if (isMainModule) {
  void runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[pev] Fatal error: ${message}\n`);
      process.exitCode = 1;
    });
}
