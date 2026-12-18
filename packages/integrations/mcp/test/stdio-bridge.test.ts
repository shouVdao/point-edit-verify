import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonRegistration } from "@pev/protocol";
import {
  DAEMON_NOT_RUNNING_GUIDANCE,
  DaemonMcpHttpClient,
  DaemonMcpHttpError,
  MCP_PROTOCOL_VERSION,
  PEV_MCP_TOOLS,
  createStdioMcpBridge,
  parseSseJsonRpcResponses,
  type JsonRpcResponse,
} from "../src/index.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function writeDaemonJson(
  projectRoot: string,
  registration: DaemonRegistration
): Promise<void> {
  const dir = path.join(projectRoot, ".pev");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "daemon.json"),
    JSON.stringify(registration, null, 2),
    "utf8"
  );
}

async function runBridgeSession(
  cwd: string,
  lines: string[]
): Promise<JsonRpcResponse[]> {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    chunks.push(chunk);
  });

  const bridge = createStdioMcpBridge({ cwd, input, output });
  for (const line of lines) {
    input.write(`${line}\n`);
  }
  input.end();

  await bridge.closed;

  const rawOutput = chunks.join("");
  return rawOutput
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as JsonRpcResponse);
}

afterEach(async () => {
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

describe("@pev/mcp/stdio-bridge & Streamable HTTP client", () => {
  it("defines the 8 read-only/post-hoc/observation Point. Edit. Verify. v0.2 MCP tools with accurate schemas", () => {
    expect(MCP_PROTOCOL_VERSION).toBe("2025-03-26");
    expect(PEV_MCP_TOOLS.map((tool) => tool.name)).toEqual([
      "pev_get_selection",
      "pev_get_impact",
      "pev_get_verification",
      "pev_get_journal",
      "pev_audit_changes",
      "pev_get_feature_context",
      "pev_begin_external_verify",
      "pev_ingest_check_report",
    ]);

    for (const tool of PEV_MCP_TOOLS) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }

    const auditTool = PEV_MCP_TOOLS.find(
      (tool) => tool.name === "pev_audit_changes"
    );
    expect(auditTool?.description.toLowerCase()).toContain("post-hoc");
    expect(auditTool?.inputSchema.required).toEqual(["allowedFiles"]);

    const ingestTool = PEV_MCP_TOOLS.find(
      (tool) => tool.name === "pev_ingest_check_report"
    );
    expect(ingestTool?.inputSchema.required).toEqual(["changeId"]);
    expect(ingestTool?.inputSchema.properties.evidenceBundleFile).toBeDefined();
    expect(ingestTool?.inputSchema.properties.reportFile).toBeDefined();
    expect(ingestTool?.inputSchema.properties.source?.enum).toEqual([
      "vitest_json",
      "openapi_diff",
      "structured_report",
    ]);
  });

  it("validates loopback client constructor inputs and parses SSE streams with notifications", () => {
    expect(
      () => new DaemonMcpHttpClient({ port: 0, mcpToken: "tok" })
    ).toThrow(RangeError);
    expect(
      () => new DaemonMcpHttpClient({ port: 70000, mcpToken: "tok" })
    ).toThrow(RangeError);
    expect(
      () => new DaemonMcpHttpClient({ port: 4000, mcpToken: "" })
    ).toThrow();
    expect(
      () => new DaemonMcpHttpClient({ port: 4000, mcpToken: "tok\r\nEvil: 1" })
    ).toThrow();

    const client = new DaemonMcpHttpClient({ port: 4123, mcpToken: "tok_123" });
    expect(client.endpointUrl).toBe("http://127.0.0.1:4123/mcp");

    const sseSample = [
      ": keep-alive comment",
      "event: message",
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}',
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":7,',
      'data: "result":{"content":[{"type":"text","text":"verified"}]}}',
      "",
    ].join("\r\n");

    const parsed = parseSseJsonRpcResponses(sseSample);
    expect(parsed).toEqual([
      {
        jsonrpc: "2.0",
        id: 7,
        result: {
          content: [{ type: "text", text: "verified" }],
        },
      },
    ]);
  });

  it("runs full end-to-end stdio bridge against a real 127.0.0.1 mock Streamable HTTP daemon (JSON + SSE)", async () => {
    const projectRoot = await makeTempDir("pev-mcp-e2e-");
    const mcpToken = "mcp_isolated_token_9f8e7d6c";
    const nonce = "daemon-nonce-e2e-42";
    const startedAt = "2026-12-17T19:15:00.000Z";

    const receivedMcpHeaders: Array<{
      authorization: string | undefined;
      accept: string | undefined;
      contentType: string | undefined;
      method: string;
    }> = [];

    const server = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            projectId: "proj-e2e",
            projectRoot,
            pid: process.pid,
            nonce,
            startedAt,
            connectedTabs: 1,
          })
        );
        return;
      }

      if (req.method === "POST" && req.url === "/mcp") {
        const auth = req.headers.authorization;
        const bodyText = await readRequestBody(req);
        const rpc = JSON.parse(bodyText) as {
          id: string | number | null;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };

        receivedMcpHeaders.push({
          authorization: auth,
          accept: req.headers.accept,
          contentType: req.headers["content-type"],
          method: rpc.method,
        });

        if (auth !== `Bearer ${mcpToken}`) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32001, message: "Unauthorized MCP token" },
            })
          );
          return;
        }

        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: PEV_MCP_TOOLS,
              },
            })
          );
          return;
        }

        if (rpc.method === "tools/call" && rpc.params?.name === "pev_get_selection") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      sourceId: "src/App.tsx::button#0",
                      propsShape: { disabled: "boolean", label: "string" },
                    }),
                  },
                ],
              },
            })
          );
          return;
        }

        if (
          rpc.method === "tools/call" &&
          rpc.params?.name === "pev_get_verification"
        ) {
          // Respond using Streamable HTTP text/event-stream framing with an intermediate notification.
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(": stream open\n\n");
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/message",
              params: { level: "info", data: "fetching verification evidence" },
            })}\n\n`
          );
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      changeId: rpc.params.arguments?.changeId,
                      status: "checks_passed",
                      crossedFullReload: false,
                      newErrors: [],
                      suspectedLayoutAnomalies: [],
                    }),
                  },
                ],
              },
            })}\n\n`
          );
          res.end();
          return;
        }

        res.writeHead(404);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });
    servers.push(server);

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;

    await writeDaemonJson(projectRoot, {
      projectId: "proj-e2e",
      projectRoot,
      pid: process.pid,
      startedAt,
      nonce,
      port,
      mcpToken,
    });

    const responses = await runBridgeSession(projectRoot, [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "test-agent", version: "1.0.0" },
        },
      }),
      // Notification without id -> MUST produce zero response frames.
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "ping",
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "pev_get_selection",
          arguments: {},
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "pev_get_verification",
          arguments: { changeId: "chg-101" },
        },
      }),
    ]);

    // 5 requests + 1 notification = strictly 5 responses.
    expect(responses).toHaveLength(5);

    // 1. initialize
    expect(responses[0]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "pev-mcp", version: "0.2.0" },
      },
    });

    // 2. ping
    expect(responses[1]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {},
    });

    // 3. tools/list forwarded to daemon
    expect(responses[2]?.id).toBe(3);
    const listResult = responses[2]?.result as { tools: Array<{ name: string }> };
    expect(listResult.tools.map((t) => t.name)).toContain("pev_get_impact");

    // 4. tools/call (application/json)
    expect(responses[3]?.id).toBe(4);
    const selectionResult = responses[3]?.result as {
      content: Array<{ type: string; text: string }>;
    };
    expect(JSON.parse(selectionResult.content[0]?.text ?? "{}")).toEqual({
      sourceId: "src/App.tsx::button#0",
      propsShape: { disabled: "boolean", label: "string" },
    });

    // 5. tools/call (text/event-stream Streamable HTTP)
    expect(responses[4]?.id).toBe(5);
    const verifyResult = responses[4]?.result as {
      content: Array<{ type: string; text: string }>;
    };
    expect(JSON.parse(verifyResult.content[0]?.text ?? "{}")).toEqual({
      changeId: "chg-101",
      status: "checks_passed",
      crossedFullReload: false,
      newErrors: [],
      suspectedLayoutAnomalies: [],
    });

    // Verify every forwarded request carried the isolated Bearer token & Streamable HTTP Accept header.
    expect(receivedMcpHeaders).toHaveLength(3);
    for (const reqInfo of receivedMcpHeaders) {
      expect(reqInfo.authorization).toBe(`Bearer ${mcpToken}`);
      expect(reqInfo.contentType).toBe("application/json");
      expect(reqInfo.accept).toBe("application/json, text/event-stream");
    }
  });

  it("handles stopped daemon gracefully with guidance and fallback tools/list without crashing", async () => {
    const emptyProject = await makeTempDir("pev-mcp-stopped-");

    const responses = await runBridgeSession(emptyProject, [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "pev_get_selection", arguments: {} },
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
    ]);

    expect(responses).toHaveLength(4);
    expect(responses[0]?.id).toBe(1);
    expect(responses[0]?.error).toBeUndefined();

    const toolsList = responses[1]?.result as { tools: typeof PEV_MCP_TOOLS };
    expect(toolsList.tools).toHaveLength(8);

    expect(responses[2]).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: DAEMON_NOT_RUNNING_GUIDANCE,
          },
        ],
      },
    });

    // Bridge stays healthy and processes subsequent requests.
    expect(responses[3]).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: {},
    });
  });

  it("returns -32700 Parse error for invalid JSON and handles invalid params/methods cleanly", async () => {
    const emptyProject = await makeTempDir("pev-mcp-errors-");

    const responses = await runBridgeSession(emptyProject, [
      "{not valid json",
      JSON.stringify({ jsonrpc: "1.0", id: "bad-ver", method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 11, method: "unknown/method" }),
      JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" }),
    ]);

    expect(responses).toHaveLength(5);
    expect(responses[0]).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32700,
        message: "Parse error: invalid JSON.",
      },
    });
    expect(responses[1]?.id).toBe("bad-ver");
    expect(responses[1]?.error?.code).toBe(-32600);
    expect(responses[2]?.id).toBe(10);
    expect(responses[2]?.error?.code).toBe(-32602);
    expect(responses[3]?.id).toBe(11);
    expect(responses[3]?.error?.code).toBe(-32601);
    expect(responses[4]).toEqual({
      jsonrpc: "2.0",
      id: 12,
      result: {},
    });
  });

  it("surfaces HTTP 401 from DaemonMcpHttpClient without ever leaking the mcpToken", async () => {
    const secretToken = "super_secret_mcp_token_xyz987";
    const server = http.createServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32001, message: "Invalid bearer credential" },
        })
      );
    });
    servers.push(server);

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;

    const client = new DaemonMcpHttpClient({ port, mcpToken: secretToken });
    let caught: unknown;
    try {
      await client.callTool("pev_get_selection", {}, 1);
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DaemonMcpHttpError);
    const httpError = caught as DaemonMcpHttpError;
    expect(httpError.status).toBe(401);
    expect(httpError.message).not.toContain(secretToken);
  });
});
