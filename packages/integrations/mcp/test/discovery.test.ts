import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonRegistration } from "@pev/protocol";
import {
  DAEMON_NOT_RUNNING_GUIDANCE,
  discoverRunningDaemon,
  findDaemonJsonPath,
  isProcessAlive,
  parseDaemonRegistration,
} from "../src/discovery.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startHealthServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ server: Server; port: number }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return { server, port: address.port };
}

async function writeDaemonJson(
  projectRoot: string,
  payload: unknown
): Promise<string> {
  const pevDir = path.join(projectRoot, ".pev");
  await mkdir(pevDir, { recursive: true });
  const daemonJsonPath = path.join(pevDir, "daemon.json");
  await writeFile(daemonJsonPath, JSON.stringify(payload, null, 2), "utf8");
  return daemonJsonPath;
}

async function getDeadPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ["-e", "process.exit(0)"],
      { shell: false, windowsHide: true },
      (error) => {
        if (error) {
          reject(error);
          return;
        }
        if (typeof child.pid !== "number") {
          reject(new Error("Expected exited child PID."));
          return;
        }
        resolve(child.pid);
      }
    );
  });
}

afterEach(async () => {
  vi.restoreAllMocks();

  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

describe("@pev/mcp/discovery", () => {
  it("walks up parent directories to locate .pev/daemon.json", async () => {
    const root = await makeTempDir("pev-mcp-disc-");
    const nested = path.join(root, "src", "components", "cards");
    await mkdir(nested, { recursive: true });

    const expectedPath = await writeDaemonJson(root, { placeholder: true });

    expect(await findDaemonJsonPath(root)).toBe(expectedPath);
    expect(await findDaemonJsonPath(nested)).toBe(expectedPath);
  });

  it("returns null when no .pev/daemon.json exists in ancestor directories", async () => {
    const isolated = await makeTempDir("pev-mcp-none-");
    const nested = path.join(isolated, "a", "b");
    await mkdir(nested, { recursive: true });

    expect(await findDaemonJsonPath(nested)).toBeNull();
  });

  it("checks live, dead, invalid, and EPERM PIDs safely", async () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-42)).toBe(false);
    expect(isProcessAlive(1.5)).toBe(false);
    expect(isProcessAlive(Number.NaN)).toBe(false);

    const deadPid = await getDeadPid();
    expect(isProcessAlive(deadPid)).toBe(false);

    const epermError = Object.assign(new Error("EPERM"), { code: "EPERM" });
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw epermError;
    });
    expect(isProcessAlive(12345)).toBe(true);
  });

  it("discovers and verifies a healthy daemon strictly on 127.0.0.1 loopback", async () => {
    const projectRoot = await makeTempDir("pev-mcp-ok-");
    const nestedDir = path.join(projectRoot, "src", "features");
    await mkdir(nestedDir, { recursive: true });

    const nonce = "nonce-live-1234";
    const startedAt = "2026-12-17T19:00:00.000Z";
    const seenPaths: string[] = [];

    const { port } = await startHealthServer((req, res) => {
      seenPaths.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          projectId: "proj-alpha",
          projectRoot,
          pid: process.pid,
          nonce,
          startedAt,
          vitePort: 5173,
          connectedTabs: 2,
        })
      );
    });

    const registration: DaemonRegistration = {
      projectId: "proj-alpha",
      projectRoot,
      pid: process.pid,
      startedAt,
      nonce,
      port,
      mcpToken: "mcp_tok_isolated_secret",
    };
    const daemonJsonPath = await writeDaemonJson(projectRoot, registration);

    const result = await discoverRunningDaemon(nestedDir);
    expect(seenPaths).toEqual(["/health"]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.daemonJsonPath).toBe(daemonJsonPath);
      expect(result.registration).toEqual(registration);
      expect(result.health).toEqual({
        ok: true,
        projectId: "proj-alpha",
        projectRoot,
        pid: process.pid,
        nonce,
        startedAt,
        vitePort: 5173,
        connectedTabs: 2,
      });
    }
  });

  it("returns NOT_FOUND with actionable guidance when daemon.json is missing", async () => {
    const emptyDir = await makeTempDir("pev-mcp-missing-");
    const result = await discoverRunningDaemon(emptyDir);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("NOT_FOUND");
      expect(result.guidance).toBe(DAEMON_NOT_RUNNING_GUIDANCE);
    }
  });

  it("returns INVALID_REGISTRATION for malformed JSON, missing fields, or CRLF-injected token", async () => {
    const projectRoot = await makeTempDir("pev-mcp-invalid-");
    const pevDir = path.join(projectRoot, ".pev");
    await mkdir(pevDir, { recursive: true });
    await writeFile(path.join(pevDir, "daemon.json"), "{broken json", "utf8");

    const malformed = await discoverRunningDaemon(projectRoot);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.code).toBe("INVALID_REGISTRATION");
      expect(malformed.guidance).toBe(DAEMON_NOT_RUNNING_GUIDANCE);
    }

    await writeDaemonJson(projectRoot, {
      projectId: "proj",
      projectRoot,
      pid: process.pid,
      startedAt: "2026-12-17T19:00:00.000Z",
      nonce: "abc",
      port: 4321,
      mcpToken: "bad\r\nX-Injected: yes",
    });

    const injected = await discoverRunningDaemon(projectRoot);
    expect(injected.ok).toBe(false);
    if (!injected.ok) {
      expect(injected.code).toBe("INVALID_REGISTRATION");
    }

    expect(parseDaemonRegistration({ port: 99999 })).toBeNull();
  });

  it("rejects stale dead PID without hitting the network", async () => {
    const projectRoot = await makeTempDir("pev-mcp-stale-");
    const deadPid = await getDeadPid();
    const fetchSpy = vi.fn<typeof fetch>();

    await writeDaemonJson(projectRoot, {
      projectId: "proj-stale",
      projectRoot,
      pid: deadPid,
      startedAt: "2026-12-17T19:00:00.000Z",
      nonce: "stale-nonce",
      port: 49999,
      mcpToken: "tok-stale",
    });

    const result = await discoverRunningDaemon(projectRoot, {
      fetchImpl: fetchSpy,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("DAEMON_NOT_RUNNING");
      expect(result.guidance).toBe(DAEMON_NOT_RUNNING_GUIDANCE);
    }
  });

  it("rejects nonce mismatch with INSTANCE_MISMATCH", async () => {
    const projectRoot = await makeTempDir("pev-mcp-nonce-");
    const { port } = await startHealthServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          projectId: "proj-nonce",
          projectRoot,
          pid: process.pid,
          nonce: "different-daemon-nonce",
          startedAt: "2026-12-17T19:00:00.000Z",
          connectedTabs: 0,
        })
      );
    });

    await writeDaemonJson(projectRoot, {
      projectId: "proj-nonce",
      projectRoot,
      pid: process.pid,
      startedAt: "2026-12-17T19:00:00.000Z",
      nonce: "expected-nonce",
      port,
      mcpToken: "tok-nonce",
    });

    const result = await discoverRunningDaemon(projectRoot);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("INSTANCE_MISMATCH");
      expect(result.guidance).toBe(DAEMON_NOT_RUNNING_GUIDANCE);
    }
  });

  it("rejects PID mismatch in /health response with INSTANCE_MISMATCH", async () => {
    const projectRoot = await makeTempDir("pev-mcp-pid-mismatch-");
    const { port } = await startHealthServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          projectId: "proj-pid",
          projectRoot,
          pid: process.pid + 1,
          nonce: "same-nonce",
          startedAt: "2026-12-17T19:00:00.000Z",
          connectedTabs: 0,
        })
      );
    });

    await writeDaemonJson(projectRoot, {
      projectId: "proj-pid",
      projectRoot,
      pid: process.pid,
      startedAt: "2026-12-17T19:00:00.000Z",
      nonce: "same-nonce",
      port,
      mcpToken: "tok-pid",
    });

    const result = await discoverRunningDaemon(projectRoot);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("INSTANCE_MISMATCH");
      expect(result.guidance).toBe(DAEMON_NOT_RUNNING_GUIDANCE);
    }
  });

  it("refuses HTTP redirects away from loopback /health", async () => {
    const projectRoot = await makeTempDir("pev-mcp-redirect-");
    const { port } = await startHealthServer((_req, res) => {
      res.writeHead(302, { Location: "http://example.com/health" });
      res.end();
    });

    await writeDaemonJson(projectRoot, {
      projectId: "proj-redirect",
      projectRoot,
      pid: process.pid,
      startedAt: "2026-12-17T19:00:00.000Z",
      nonce: "redirect-nonce",
      port,
      mcpToken: "tok-redirect",
    });

    const result = await discoverRunningDaemon(projectRoot);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("DAEMON_NOT_RUNNING");
      expect(result.guidance).toBe(DAEMON_NOT_RUNNING_GUIDANCE);
    }
  });
});
