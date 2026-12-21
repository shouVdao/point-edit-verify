# `@pev/daemon`

Point. Edit. Verify. 的**项目监督进程与 `pev` CLI**，作为唯一生命周期负责人，管理严格回环的本地 HTTP 服务、唯一 Vite 开发子进程、`.pev/daemon.json`（`0600`）锁文件、双通道安全鉴权、会话级基线快照与只读证据摄取，并编排 `@pev/core` 与框架适配器完成定位、计划、事务写盘、L1 撤销与修改级运行验证。

## CLI 入口（`bin.pev` -> `dist/cli.js`）

```bash
pev dev [--root <dir>] [--port <vitePort>] [--daemon-port <port>] [--host <host>] [--headless] [--enable-mode <mode>]
pev health [--root <dir>]
pev mcp [--root <dir>]
pev report pack [--root <dir>] [--report-file <vitest.json> | --stdin] [--files <p1,p2,...>] [--contract-file <openapi.json>] [--out <.pev/reports/bundle.json>]
```

- `pev dev`：先在 `127.0.0.1` 启动 Daemon 并写入 `.pev/daemon.json`（`0600` 且自动加入 `.git/info/exclude`），默认拉起唯一一个本项目 Vite 子进程；传入 `--host` 仅转发给 Vite 子进程，Daemon 与 `/__pev` 路由始终保持严格回环；纯后端/无浏览器场景可传 `--headless`（或 `--no-vite`）跳过 Vite。
- `--enable-mode <mode>`：按需开启默认关闭的可选模式（`headless_context`、`contract_and_test_evidence`）；`backend_runtime_observability` 尚未实现，尝试开启直接抛出 `MODE_NOT_IMPLEMENTED`。
- `pev health`：从 `--root`（默认 `cwd`）向上发现 `.pev/daemon.json`，核对 PID 存活与 `GET /health` 的 PID/nonce 代次，并输出 `enabledModes`。
- `pev mcp`：动态加载可选 peer 依赖 `@pev/mcp` 启动无状态 `stdio` 转发桥（未安装时打印 `pev-mcp` 与 Streamable HTTP 接入指引）。
- `pev report pack`：纯只读确定性证据打包 CLI（零 Shell、零测试命令执行），将 `worktreeRoot`、实时文件 SHA-256、文件 `mtime`、起止时间与 Vitest JSON 绑定为带 `bundleDigest` 的原子证据包，供 `pev_ingest_check_report({ changeId, evidenceBundleFile })` 摄取。

## HTTP 路由白名单与安全边界

Daemon 严格绑定 `127.0.0.1` 并校验底层 TCP `socket.remoteAddress`，**不暴露**通用文件读写或任意命令执行接口：

| 通道 | 鉴权与隔离 | 路由 |
|---|---|---|
| 公共回环端点 | 仅回环连接（零敏感字段） | `GET /health`, `GET /boot.js` |
| 浏览器会话通道 | `HttpOnly; SameSite=Strict; Path=/__pev` Cookie + `X-PEV-CSRF` + Origin + `X-PEV-Proxy-Secret` + 阻断 `Sec-Fetch-Site: cross-site`；**拒绝** Bearer Token | `POST /api/session/bootstrap`, `POST /api/tabs/heartbeat`, `DELETE /api/tabs/:tabId`, `GET\|POST /api/selection`, `POST /api/plan`, `POST /api/apply`, `POST /api/undo`, `GET /api/journal`, `POST /api/verify/baseline`, `POST /api/verify/observe`, `GET /api/verify/:changeId`, `GET /api/impact` |
| 独立 MCP Streamable HTTP | `Authorization: Bearer <mcpToken>`（恒定时间比对）；**拒绝**浏览器 Cookie | `POST /mcp`（暴露 8 个只读 / 事后审查 / 轻量观测工具：`pev_get_selection`, `pev_get_impact`, `pev_get_verification`, `pev_get_journal`, `pev_audit_changes`, `pev_get_feature_context`, `pev_begin_external_verify`, `pev_ingest_check_report`） |

## 依赖边界

- 核心依赖：`@pev/protocol`、`@pev/core`、`@pev/adapter-react`、`@pev/adapter-vue`、`@pev/overlay`；核心事务与判定逻辑保留在 `@pev/core`。
- 可选 peer 依赖：`@pev/mcp`（供 `pev mcp` 动态加载，不写进核心硬依赖）、`vite`（`>=6.0.0 <9.0.0`，无浏览器 `--headless` 模式下无需安装）。

## 主要导出 API（`src/index.ts`）

- **监督进程与 Vite 子进程托管**：`PevDaemon` (`PevDaemonOptions`), `loadDefaultOverlayBootScript`, `ViteProcessSupervisor` (`ViteProcessSupervisorOptions`, `ViteSupervisorStatus`), `parseViteListeningPort`, `resolveViteBinPath`, `DaemonStoppedError`, `BaselineCaptureAbortedError`
- **会话存储、共享基线与证据打包**：`VerificationSessionStore`, `WorkspaceBaselineStore`, `BaselineMetadataBudgetError`, `packEvidenceBundleFromDisk`
- **工程记忆路由（`.agent/skill`）**：`ContextRouter` / `loadValidatedFeatureMap` / `resolveFeatureMetadata` / `resolveFeatureInvariants` / `resolveFeatureContent` / `resolveFeatureContext` / `resolveSelectionFeatureSummary`
- **HTTP 服务与锁文件**：`createDaemonHttpServer`, `acquireDaemonLockfile`, `readDaemonLockfile`, `releaseDaemonLockfile`, `ensureGitInfoExclude`, `computeProjectId`, `isProcessAlive`
- **本地安全与 MCP 处理器**：`BrowserSessionStore`, `validateOriginHeader`, `timingSafeEqualString`, `MCP_PROTOCOL_VERSION`, `PEV_DAEMON_MCP_TOOLS`, `handleMcpJsonRpcPayload`
- **CLI**：`parseCliArgs`, `runCli`, `isDirectCliInvocation`

## 测试命令

```bash
pnpm --filter @pev/daemon test
```
