#!/usr/bin/env node
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DaemonHealthResponse } from "@pev/protocol";
import { PevDaemon } from "./daemon.js";
import {
  DAEMON_LOCKFILE_NAME,
  PEV_DIR_NAME,
  isProcessAlive,
  readDaemonLockfile,
} from "./lockfile.js";
import { ViteProcessSupervisor } from "./vite-supervisor.js";

export interface ParsedCliCommand {
  command: "dev" | "health" | "mcp" | "help";
  root: string;
  vitePort: number;
  daemonPort: number;
  host?: string;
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

  if (first !== "dev" && first !== "health" && first !== "mcp") {
    throw new Error(
      `Unknown command "${first}". Expected one of: dev, health, mcp.`
    );
  }

  let root = path.resolve(cwd);
  let vitePort = DEFAULT_VITE_PORT;
  let daemonPort = DEFAULT_DAEMON_PORT;
  let host: string | undefined;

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
  };
}

function formatUsage(): string {
  return [
    "Point. Edit. Verify. CLI (pev)",
    "",
    "Usage:",
    "  pev dev [--root <dir>] [--port <vitePort>] [--daemon-port <port>] [--host <host>]",
    "  pev health [--root <dir>]",
    "  pev mcp [--root <dir>]",
    "",
    "Security invariants:",
    "  - Daemon ALWAYS binds strictly to 127.0.0.1 and validates socket.remoteAddress.",
    "  - Passing --host only forwards to the supervised Vite child process; Point. Edit. Verify. routes stay loopback-only.",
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
  });

  const registration = await daemon.start();
  process.stdout.write(
    `[pev] Daemon listening strictly on http://127.0.0.1:${registration.port} (projectId=${registration.projectId})\n`
  );

  if (parsed.host) {
    process.stdout.write(
      `[pev] Forwarding --host ${parsed.host} to Vite; Point. Edit. Verify. Daemon & /__pev routes remain strictly loopback-only.\n`
    );
  }

  const extraArgs: string[] = [];
  if (parsed.host) {
    extraArgs.push("--host", parsed.host);
  }

  let shuttingDown = false;
  let resolveExit!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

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

export async function runCli(
  argv: readonly string[],
  cwd: string = process.cwd()
): Promise<number> {
  let parsed: ParsedCliCommand;
  try {
    parsed = parseCliArgs(argv, cwd);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${message}\n\n${formatUsage()}\n`);
    return 1;
  }

  switch (parsed.command) {
    case "help":
      process.stdout.write(`${formatUsage()}\n`);
      return 0;
    case "health":
      return runHealthCommand(parsed.root);
    case "mcp":
      return runMcpCommand(parsed.root);
    case "dev":
      return runDevCommand(parsed);
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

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
