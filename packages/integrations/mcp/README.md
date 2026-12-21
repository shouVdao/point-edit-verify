# `@pev/mcp`

Point. Edit. Verify. 的**可选 MCP Pull 集成层**（默认外部 Agent 接入方式），提供极薄无状态 `stdio` JSON-RPC 2.0 转发桥与 Streamable HTTP 客户端，让外部 BYO Coding Agent（Claude Code / Codex / Cursor 等）在原有终端或 IDE 会话中按需拉取选区锚点、静态引用、仓内工程记忆（`.agent/skill`）与按 `changeId` / `verificationId` 关联的多维运行验证证据。

## CLI 入口（`bin.pev-mcp` -> `dist/cli.js`）

```bash
# 推荐在项目根目录通过 @pev/daemon 统一 CLI 启动（经可选 peer 依赖动态加载 @pev/mcp）
pev mcp

# 或直接运行独立 stdio 桥二进制
pev-mcp
```

## 职责、工具清单与安全边界

- **按 `cwd` 多项目发现与实例代次校验**：`discoverRunningDaemon` 从当前目录向上查找 `.pev/daemon.json`，核对 PID 存活并请求 `http://127.0.0.1:<port>/health`（`redirect: "error"`）校验 `pid` 与 `nonce`；Daemon 未运行时返回明确启动提示（`DAEMON_NOT_RUNNING_GUIDANCE`）。
- **凭据与通道严格隔离**：通过独立 `Authorization: Bearer <mcpToken>` 访问 `POST http://127.0.0.1:<port>/mcp`，与浏览器会话 Cookie 通道完全隔离；仅依赖 `@pev/protocol`，零耦合 `@pev/core` / Vite / Overlay。
- **仅暴露 8 个只读 / 事后审查 / 轻量观测工具（`PEV_MCP_TOOLS`，全部声明 `readOnlyHint: true, destructiveHint: false, openWorldHint: false`，零任意写盘或 Shell 执行）**：
  1. `pev_get_selection`：获取当前选区的 `SourceAnchor`、`RuntimeInstance`（仅类型名 `propsShape`，零原始值）与 `EditCapability`；
  2. `pev_get_impact`：查询目标文件的 Oxc 静态 Import 图引用者（与实时 `observedInstances` 独立报告）；
  3. `pev_get_verification`：获取指定 `changeId` 或外部 `verificationId` 的 `VerificationEvidence`（含 8 态验证枚举、6 维 `summaryDimensions`、`VerificationPlan` 缺失项、`fileAttribution`、`deliveryFailure`、`newErrors`、`suspectedLayoutAnomalies` 与 `crossedFullReload`）；
  4. `pev_get_journal`：列出本地 L1 编辑事务日志及提交/撤销状态；
  5. `pev_audit_changes`：执行事后写入审查（标记范围外写入、`package.json`/lockfile 改动、测试删除、`@ts-ignore`/`as any` 及分级 advisory `skill_sync_suggested`；支持传 `changeId` 绑定本次会话基线；明确标注为事后审查而非事前拦截）；
  6. `pev_get_feature_context`：基于 `.agent/skill/feature-map.json` 的确定性只读上下文与不变量路由（含 1-hop 静态 Import 图匹配、`realpath` 防逃逸与配额截断，固定标注 `trustLevel: "repo_advisory"`；无浏览器模式下受 `modes.headlessContext` 门禁控制）；
  7. `pev_begin_external_verify`：外部 Agent 改码前注册内存观测基线、捕获会话级文件基线快照并提前解析关联不变量生成 `VerificationPlan`，返回 `verificationId`（零写盘、零命令执行）；
  8. `pev_ingest_check_report`：受 `modes.contractAndTestEvidence` 门禁控制的只读测试与 OpenAPI 3.x 契约证据摄取（推荐配合 `pev report pack` 传 `{ changeId, evidenceBundleFile }`，也支持 `reportFile` 与旧内联字段；强制校验 `worktreeRoot`、实时磁盘 SHA-256 与 `reportStartTime`/`mtime` 二次防伪，零写盘、零 Shell 执行）。

## 主要导出 API（`src/index.ts`）

- **项目监督进程发现**：`DAEMON_NOT_RUNNING_GUIDANCE`, `discoverRunningDaemon`, `findDaemonJsonPath`, `isProcessAlive`, `parseDaemonRegistration` (`DaemonDiscoveryFailureCode`, `DaemonDiscoveryResult`, `DiscoverDaemonOptions`)
- **MCP 协议与工具定义**：`MCP_PROTOCOL_VERSION` (`2025-03-26`), `PEV_MCP_TOOLS` (`McpJsonSchemaProperty`, `McpToolAnnotations`, `McpToolDefinition`, `McpToolInputSchema`, `PevMcpToolName`)
- **Streamable HTTP 客户端**：`DaemonMcpHttpClient`, `DaemonMcpHttpError`, `isJsonRpcResponse`, `parseSseJsonRpcResponses` (`DaemonMcpHttpClientOptions`, `JsonRpcError`, `JsonRpcId`, `JsonRpcRequest`, `JsonRpcResponse`)
- **Stdio JSON-RPC 2.0 转发桥**：`createStdioMcpBridge` (`StdioMcpBridge`, `StdioMcpBridgeOptions`)

## 测试命令

```bash
pnpm --filter @pev/mcp test
```
