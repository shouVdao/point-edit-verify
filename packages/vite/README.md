# `@pev/vite`

Point. Edit. Verify. 的**同源 Vite 开发期集成层**，负责在宿主 Vite Dev Server 原 Origin 上挂载受保护的 `/__pev/*` 中间件、注入版本化 HMR 桥虚拟模块，以及在开发期仅对原生 HTML 元素进行 `data-pev-loc` 编译插桩。

## 职责与依赖边界

- **仅开发期生效（零生产残留）**：插件硬编码 `apply: "serve"` 与 `enforce: "pre"`，在 `vite build` / `vite preview` 中完全不执行，确保生产构建产物零 `data-pev-*` 属性与零开发脚本残留。
- **不持有 Daemon 生命周期**：仅向已运行的项目监督进程（`PEV_DAEMON_PORT` / `options.daemonPort`）转发请求，**绝不**反向拉起第二份 Daemon；Daemon 未运行时对 `/__pev/boot.js` 返回无害提示桩，对 `/__pev/api/*` 返回 `503 DAEMON_UNAVAILABLE`。
- **两个脚本严格解耦**：
  - `/__pev/boot.js`：通过前置 Connect 中间件直接从 Daemon 透传，**不经过 Vite 业务模块图**，业务代码编译失败时依然可加载以支持 Crash Rescue；
  - `/__pev/hmr-bridge.js`：作为虚拟模块 `\0virtual:pev/hmr-bridge` 进入 Vite 模块图，以版本容错封装订阅 Vite 6/7/8 HMR 事件并派发 `pev:hmr-event`。
- **回环纵深安全**：
  - 强制校验底层 TCP `socket.remoteAddress` 为回环地址（`127.0.0.1` / `::1` / `::ffff:127.0.0.1`），完全忽略可伪造的 `X-Forwarded-*` / `Forwarded` / `X-Real-IP` 请求头，防御 `vite --host` 局域网暴露；
  - 校验回环 `Host` / `Origin` 防御 DNS Rebinding；
  - 拒绝 `/__pev/boot.js` 携带认证查询参数（`URL_TOKEN_FORBIDDEN`），拒绝 API 路径穿越，并显式拦截 `/__pev/mcp*`（`404 MCP_NOT_EXPOSED`）。
- **依赖范围**：依赖 `@pev/protocol`、`@pev/core`、`@pev/adapter-react`、`@pev/adapter-vue`（peer 依赖 `vite >=6.0.0 <9.0.0`）；不依赖 `@pev/daemon`、`@pev/mcp` 或 `@pev/agent-runner`。

## 主要导出 API（`src/index.ts`）

- **Vite 插件**：`pevVitePlugin` (`PevVitePluginOptions`：支持 `daemonPort`, `proxySecret`, `cspNonce`, `enableReact`, `enableVue`)
- **同源中间件**：`createPevMiddleware` (`PevMiddlewareOptions`), `BOOT_SCRIPT_PUBLIC_PATH` (`/__pev/boot.js`), `API_PUBLIC_PREFIX` (`/__pev/api/`)
- **HMR 桥虚拟模块**：`HMR_BRIDGE_PUBLIC_PATH` (`/__pev/hmr-bridge.js`), `HMR_BRIDGE_VIRTUAL_ID`, `HMR_BRIDGE_EVENT_NAME` (`pev:hmr-event`), `HMR_BRIDGE_READY_EVENT_NAME` (`pev:hmr-bridge-ready`), `generateHmrBridgeCode`
- **回环安全守卫**：`assertLoopbackRequest`, `isLoopbackAddress`, `isLoopbackHostHeader` (`LoopbackCheckResult`, `LoopbackRequestLike`)

## 测试命令

```bash
pnpm --filter @pev/vite test
```
