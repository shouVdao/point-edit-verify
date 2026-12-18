# `@pev/daemon`

Point. Edit. Verify. 的**项目监督进程与 `pev` CLI**，作为 v0.1 唯一生命周期负责人，管理本地 HTTP 服务、唯一 Vite 开发子进程、`.pev/daemon.json` 锁文件与双通道安全边界，并编排 `@pev/core` 与框架适配器执行定位、计划、事务写盘、L1 撤销与修改级验证。

## CLI 入口（`bin.pev` -> `dist/cli.js`）

```bash
pev dev [--root <dir>] [--port <vitePort>] [--daemon-port <port>] [--host <host>]
pev health [--root <dir>]
pev mcp [--root <dir>]
```

- `pev dev`：先在 `127.0.0.1` 启动 Daemon 并写入 `.pev/daemon.json`（`0600` 且自动加入 `.git/info/exclude`），随后拉起唯一一个本项目 Vite 子进程；传入 `--host` 仅转发给 Vite 子进程，Daemon 与 `/__pev` 路由始终保持严格回环。
- `pev health`：从 `--root`（默认 `cwd`）向上发现 `.pev/daemon.json`，核对 PID 存活与 `GET /health` 的 PID/nonce 代次。
- `pev mcp`：动态加载 `@pev/mcp` 启动无状态 `stdio` 转发桥（未安装时打印 `pev-mcp` 与 Streamable HTTP 接入指引）。

## HTTP 路由白名单与安全边界

Daemon 严格绑定 `127.0.0.1` 并校验底层 `socket.remoteAddress`，**不暴露**通用文件读写或任意命令执行接口：

| 通道 | 鉴权与隔离 | 路由 |
|---|---|---|
| 公共回环端点 | 仅回环连接（零敏感字段） | `GET /health`, `GET /boot.js` |
| 浏览器会话通道 | `HttpOnly; SameSite=Strict; Path=/__pev` Cookie + `X-PEV-CSRF` + Origin + `X-PEV-Proxy-Secret` + 阻断 `Sec-Fetch-Site: cross-site`；**拒绝** Bearer Token | `POST /api/session/bootstrap`, `POST /api/tabs/heartbeat`, `DELETE /api/tabs/:tabId`, `GET\|POST /api/selection`, `POST /api/plan`, `POST /api/apply`, `POST /api/undo`, `GET /api/journal`, `POST /api/verify/baseline`, `POST /api/verify/observe`, `GET /api/verify/:changeId`, `GET /api/impact` |
| 独立 MCP Streamable HTTP | `Authorization: Bearer <mcpToken>`（恒定时间比对）；**拒绝**浏览器 Cookie | `POST /mcp`（暴露 5 个只读 / 事后审查工具：`pev_get_selection`, `pev_get_impact`, `pev_get_verification`, `pev_get_journal`, `pev_audit_changes`） |

## 依赖边界

- 依赖 `@pev/protocol`、`@pev/core`、`@pev/adapter-react`、`@pev/adapter-vue`、`@pev/overlay`；核心事务逻辑保留在 `@pev/core`，Daemon 仅做进程监督、安全鉴权与路由编排。

## 主要导出 API（`src/index.ts`）

- **监督进程与 Vite 子进程托管**：`PevDaemon` (`PevDaemonOptions`), `loadDefaultOverlayBootScript`, `ViteProcessSupervisor` (`ViteProcessSupervisorOptions`, `ViteSupervisorStatus`), `parseViteListeningPort`, `resolveViteBinPath`
- **HTTP 服务**：`createDaemonHttpServer` (`DaemonServerController`, `ApplyRequestInput`, `PlanRequestInput`, `SelectionRequestInput`, `TabHeartbeatInput`)
- **锁文件管理**：`DAEMON_LOCKFILE_NAME`, `PEV_DIR_NAME`, `DaemonLockfileError`, `acquireDaemonLockfile`, `computeProjectId`, `ensureGitInfoExclude`, `getDaemonLockfilePath`, `getPevDirPath`, `isProcessAlive`, `parseDaemonRegistration`, `readDaemonLockfile`, `releaseDaemonLockfile` (`AcquireLockfileOptions`, `DaemonLockfileErrorCode`)
- **本地安全与会话**：`DAEMON_BIND_HOST`, `PEV_SESSION_COOKIE_NAME`, `PEV_SESSION_COOKIE_PATH`, `PEV_CSRF_HEADER`, `PEV_PROXY_SECRET_HEADER`, `BrowserSessionStore`, `buildAllowedOrigins`, `extractBearerToken`, `formatSessionCookieHeader`, `generateSecretToken`, `getSingleHeader`, `hasBearerAuthorization`, `isLoopbackAddress`, `isLoopbackRequest`, `normalizeOrigin`, `parseCookies`, `timingSafeEqualString`, `validateOriginHeader` (`AllowedOriginsInput`, `BrowserSession`)
- **MCP 处理器**：`MCP_PROTOCOL_VERSION`, `PEV_DAEMON_MCP_TOOLS`, `handleMcpJsonRpcPayload` (`DaemonMcpToolDefinition`, `JsonRpcError`, `JsonRpcId`, `JsonRpcResponse`, `McpAuditRequest`, `McpDaemonContext`, `McpHandleResult`)
- **CLI**：`parseCliArgs`, `runCli` (`ParsedCliCommand`)

## 测试命令

```bash
pnpm --filter @pev/daemon test
```
