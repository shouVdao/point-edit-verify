# `@pev/overlay`

Point. Edit. Verify. 的**页内浏览器交互壳与独立引导脚本**（构建输出自包含单文件 `dist/boot.js`，由 Daemon 通过同源 `/__pev/boot.js` 提供，不进入宿主页业务模块图）。

## 职责与依赖边界

- **宿主隔离挂载**：将 `<pev-overlay-root>` 与 `<pev-crash-rescue popover="manual">` 挂载在 `document.documentElement`（`<html>`）下作为 `<body>` 的兄弟节点，并封装于 Shadow DOM 中；即使宿主页应用崩溃或清空 `<body>`，Popover Top-Layer Crash Rescue 顶栏仍可触发冲突安全的 L1 撤销。
- **诚实交互与降级提示**：
  - 点选元素时展示 `SourceAnchor`、`observedInstances` 与 `staticReferrers`（分开报告）；共享源码（`observedInstances > 1`）必须显式勾选确认后才允许提交；
  - 拖拽样式滑块期间仅做浏览器端近似预览（零 API 写入），松手时提交单次事务；对尚未被 Tailwind JIT 编译的类显式标注 `APPROXIMATE_PREVIEW_LABEL`；
  - 运行态验证通过时展示 `CHECKS_PASSED_HONESTY_NOTICE`，明确区分“未观察到新增运行错误”与“人工视觉/需求确认”；硬错误与疑似布局异常分栏呈现；不支持快通道的节点提示通过 `pev mcp` 移交外部 Agent。
- **零凭据暴露**：`PevApiClient` 仅请求同源相对路径 `/__pev/api/*`（`credentials: "same-origin"`），服务端发放 `HttpOnly; SameSite=Strict` 会话 Cookie，CSRF Token 严格保存在 ES 私有字段 `#csrfToken` 中，绝不写入 URL、`window` 或 `localStorage`。
- **依赖范围**：依赖 `@pev/protocol`、`@pev/core`（含 `@pev/core/loc`）、`@pev/adapter-react/runtime`、`@pev/adapter-vue/runtime`；不直接读写文件系统，不依赖 Daemon、MCP 或 Agent Runner。

## 主要导出 API（`src/index.ts`）

- **Node 侧引导脚本加载**：`BOOT_SCRIPT_FILENAME` (`boot.js`), `getBootScriptPath`, `readBootScript`
- **主交互壳（`overlay-app.ts`）**：`PevOverlayApp` (`PevOverlayAppOptions`), `CHECKS_PASSED_HONESTY_NOTICE`, `HANDOFF_AGENT_MESSAGE`
- **Top-Layer Crash Rescue（`crash-rescue.ts`）**：`CrashRescueBar` (`CrashRescueBarOptions`, `CrashRescueErrorDetails`, `CrashRescueSeverity`, `ConnectionState`)
- **同源会话 API 客户端（`api-client.ts`）**：`PevApiClient`, `PevApiError`, `PEV_API_BASE_PATH`, `PEV_CSRF_HEADER` (`PevApiClientOptions`, `FetchLike`, `TabHeartbeatRequest`, `TabHeartbeatResponse`, `ReportSelectionRequest`, `ReportSelectionResponse`, `CreatePlanRequest`, `ApplyPlanRequest`, `ApplyPlanEndpointResponse`, `JournalResponse`, `VerifyObservationResponse`, `VerifyStatusResponse`)
- **跨框架元素检查器（`inspector.ts`）**：`PEV_OVERLAY_TAG`, `PEV_CRASH_RESCUE_TAG`, `PEV_UI_ATTR`, `isPevUiElement`, `findInspectableElement`, `inspectDomElement` (`InspectElementContext`, `InspectedElementResult`)
- **近似预览工具（`approx-preview.ts`）**：`APPROXIMATE_PREVIEW_LABEL`, `resolveApproximateTailwindStyles`, `applyTailwindClassPreview`, `applyInlineStylePreview` (`PreviewSessionHandle`)
- **修改级运行态观察器（`runtime-observer.ts`）**：`PEV_HMR_EVENT_NAME`, `PEV_PENDING_RELOAD_STORAGE_KEY`, `computeRuntimeFingerprint`, `detectSuspectedLayoutAnomalies`, `RuntimeObserver` (`PendingReloadMarker`, `RuntimeObserverCallbacks`, `RuntimeObserverOptions`, `CaptureBaselineInput`, `BuildObservationOptions`)

## 测试命令

```bash
pnpm --filter @pev/overlay test
```
