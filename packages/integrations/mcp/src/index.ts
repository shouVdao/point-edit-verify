export {
  DAEMON_NOT_RUNNING_GUIDANCE,
  discoverRunningDaemon,
  findDaemonJsonPath,
  isProcessAlive,
  parseDaemonRegistration,
  type DaemonDiscoveryFailureCode,
  type DaemonDiscoveryResult,
  type DiscoverDaemonOptions,
} from "./discovery.js";

export {
  MCP_PROTOCOL_VERSION,
  PEV_MCP_TOOLS,
  type McpJsonSchemaProperty,
  type McpToolAnnotations,
  type McpToolDefinition,
  type McpToolInputSchema,
  type PevMcpToolName,
} from "./tools.js";

export {
  DaemonMcpHttpClient,
  DaemonMcpHttpError,
  isJsonRpcResponse,
  parseSseJsonRpcResponses,
  type DaemonMcpHttpClientOptions,
  type JsonRpcError,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./client.js";

export {
  createStdioMcpBridge,
  type StdioMcpBridge,
  type StdioMcpBridgeOptions,
} from "./stdio-bridge.js";
