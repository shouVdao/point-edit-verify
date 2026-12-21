# Point. Edit. Verify.

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)

**指向元素，编辑真实源码，验证修改结果。**

Point. Edit. Verify. 是一个本地优先、寄生于现有 Dev Server 的真实源码可视化编辑与验证层：开发者留在原有浏览器与 IDE 中，点选页面真实渲染元素，以**可解释、可验证、可撤销的局部编辑事务**修改确定性源码；超出安全边界或开放式需求时，再通过可选集成层无缝移交外部 Coding Agent。为保持包名、CLI、路径与代码标识符简洁一致，技术命名统一采用缩写 **PEV**。

完整架构、发布说明与接入文档见：[CHANGELOG.md](./CHANGELOG.md)、[docs/installation-and-release-v0.2.0.md](./docs/installation-and-release-v0.2.0.md)（外部项目 GitHub Release 安装与发布指南）、[docs/pev-architecture-v0.1.md](./docs/pev-architecture-v0.1.md)、[docs/pev-architecture-v0.2.md](./docs/pev-architecture-v0.2.md)、[docs/pev-architecture-v0.3.md](./docs/pev-architecture-v0.3.md)（v0.3 演进架构：VerificationPlan、性能与设计蒸馏方向）、[docs/v0.3-task-checklist-and-model-routing.md](./docs/v0.3-task-checklist-and-model-routing.md)（v0.3 任务清单与模型分级投放）、[docs/v0.2-to-v0.3-transition.md](./docs/v0.2-to-v0.3-transition.md)（v0.2 → v0.3 承上启下与真实对照基准报告）、实现基线审计 [docs/implementation-baseline-audit.md](./docs/implementation-baseline-audit.md) 与用户可选项说明页 [docs/optional-modes-guide.md](./docs/optional-modes-guide.md)。

## 四层职责隔离红线

> **Daemon 管理进程，Core Engine 管理编辑事务，Overlay 负责交互，Optional Agent Integration 负责开放式需求扩展。四者职责隔离，互不渗透。**

- **Daemon（`@pev/daemon`）**：唯一生命周期负责人（`pev dev`；纯后端无浏览器场景支持 `pev dev --headless --enable-mode headless_context`），严格绑定 `127.0.0.1`，默认拉起并托管唯一一个本项目 Vite 子进程，负责 `.pev/daemon.json` 锁文件、双通道安全鉴权、可选模式门禁与路由编排。
- **Core Engine（`@pev/core` + `@pev/protocol`）**：纯逻辑编辑事务引擎（`locator` / `planner` / `patcher` / `verifier` / `journal`），通过端口注入解耦文件系统与解析器，**零依赖**浏览器 DOM、Vite、Overlay、Daemon、MCP 或外部 Agent；不依赖网络与大模型凭据即可完成定位、局部无损写回、运行证据差分与 L1 冲突安全撤销。
- **Overlay（`@pev/overlay` + `@pev/vite`）**：通过同源 Vite 中间件提供独立 `/__pev/boot.js`（不经过业务模块图，业务编译报错时仍可加载）与版本化虚拟模块 `/__pev/hmr-bridge.js`，在 Shadow DOM 与 Popover Top-Layer 中承载选区、能力提示、近似预览、审阅抽屉与 Crash Rescue。
- **Optional Agent Integration（`@pev/mcp` + `@pev/agent-runner`）**：处于 Core 之外的可选扩展层；v0.1 默认采用 Pull 模式（`pev mcp` stdio 转发桥 + Streamable HTTP），并保留受隔离决策门保护的 `AgentBackend` 抽象。

## Monorepo 工作区结构

| 路径 | 包名 | 状态（v0.2.0） | 职责说明 |
|---|---|---|---|
| [packages/protocol](./packages/protocol/README.md) | `@pev/protocol` | 已实现 | 零依赖核心契约（`SourceAnchor` / `RuntimeInstance` / `EditCapability` / `EditPlan` / `VerificationEvidence` / Ports / 权限与隔离类型） |
| [packages/core](./packages/core/README.md) | `@pev/core` | 已实现 | 纯逻辑编辑事务引擎（UTF-16 锚点校验与唯一重定位、能力分析、`EditPlan`、`MagicString` 写回、Oxc 语法校验与 Import 图、按 `changeId` 验证、L1/L2/L3 与事后写入审查） |
| [packages/vite](./packages/vite/README.md) | `@pev/vite` | 已实现 | 同源 `/__pev` 中间件、`apply: 'serve'` 原生元素插桩、`/__pev/hmr-bridge.js` 虚拟模块、回环连接校验 |
| [packages/overlay](./packages/overlay/README.md) | `@pev/overlay` | 已实现 | 独立 `dist/boot.js` 引导脚本、Shadow DOM 交互壳、近似预览、运行态基线观察器、Popover Top-Layer Crash Rescue 顶栏 |
| [packages/daemon](./packages/daemon/README.md) | `@pev/daemon` | v0.2 + v0.3 M1 已实现 | `pev` CLI（`dev` / `health` / `mcp` / `report pack`）、Vite 子进程监督、`.pev/daemon.json`（`0600`）锁文件、双通道安全服务、会话级基线快照与只读证据包摄取 |
| [packages/adapters/react](./packages/adapters/react/README.md) | `@pev/adapter-react` | 已实现 | React 18/19 原生 JSX 元素插桩、DevTools/Fiber 运行时归属链（无 `_debugSource` 依赖）、静态 Tailwind / inline `style` / 文本快通道 |
| [packages/adapters/vue](./packages/adapters/vue/README.md) | `@pev/adapter-vue` | v0.2 已实现 | Vue 3 `<template>` 原生元素插桩（零多余属性警告）、运行时归属链、唯一重定位、基础静态快通道（`class`/`style`/纯文本）与 `@vue/compiler-sfc` 写后校验 |
| [packages/integrations/mcp](./packages/integrations/mcp/README.md) | `@pev/mcp` | v0.2 已实现 | `pev-mcp` 无状态 stdio 转发桥与 Streamable HTTP 客户端，使用独立 `mcpToken` 暴露 8 个只读 / 事后审查 / 轻量观测工具 |
| [packages/integrations/agent-runner](./packages/integrations/agent-runner/README.md) | `@pev/agent-runner` | 已实现 | 默认 `PullOnlyAgentBackend`、受决策门保护的 L3 `WorktreeIsolatedAgentBackend`、CLI 凭据参数检测与三层权限表述校验 |
| `examples/react-vite-tw` | `@pev/example-react-vite-tw` | 已实现 | React 19 + Vite + Tailwind v4 端到端探针示例（Portal/Fragment、共享 `.map()`、CJK/Emoji/CRLF、动态降级边界、生产构建零残留扫描测试与分位数微基准） |
| `examples/vue-vite-probe` | `@pev/example-vue-vite-probe` | v0.2 已实现 | Vue 3 + Vite 8 + `@vitejs/plugin-vue` 真实 Chromium 端到端探针（多根 / `inheritAttrs: false` 零警告、Overlay 点选改码、HMR `checks_passed`、L1 撤销、动态降级与生产构建零残留扫描） |
| `examples/fullstack-checkout-probe` | `@pev/example-fullstack-checkout-probe` | v0.2 + v0.3 M1 已实现 | 最小全栈垂直切片样例（React `PayButton` + Vite 8/Tailwind v4 真实点选入口 → Node API → OpenAPI 3.0.3 → 数据模型 → 幂等性集成测试 → 原子证据包摄取与真实 Chromium 多会话稳定性 E2E） |

## 在外部项目中安装（GitHub Release `v0.2.0`）

`v0.2.0` 通过 GitHub Release 分发全部 9 份 `@pev/*` 预构建 `.tgz` 压缩包、`SHA256SUMS.txt` 与依赖覆盖片段（暂不推送公开 npm）。外部独立项目的完整下载校验、pnpm 10/11 / npm 9+ 安装、`vite.config.ts` 接入与 MCP 配置步骤见：[docs/installation-and-release-v0.2.0.md](./docs/installation-and-release-v0.2.0.md)。

在本仓库本地生成并验收外部项目独立安装产物：

```bash
pnpm build
pnpm release:pack     # 打包全部 9 个 @pev/* .tgz 并审计零 workspace:* / 零开发文件残留
pnpm release:verify   # 在临时目录模拟外部项目独立安装并验通 CLI / vite build / MCP / Vite dev
```

## 快速开始

> 环境要求：Node.js `>= 22.13.0`（Node 22 LTS+）、pnpm `11.x`（`pnpm@11.28.5`；Windows PowerShell 5.1 下若受执行策略限制请使用 `pnpm.cmd`）。

### 1. 安装、构建、类型检查与全量测试

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

### 2. 在示例项目中启动 `pev dev`

`pev dev` 是唯一生命周期入口：先在 `127.0.0.1` 启动监督进程 Daemon 并写入 `.pev/daemon.json`，默认再拉起唯一一个本项目 Vite 子进程（纯后端/无浏览器场景可传 `pev dev --headless --enable-mode headless_context --enable-mode contract_and_test_evidence` 跳过 Vite）。

```bash
# 方式 A：从工作区根目录启动示例项目（执行 pev dev）
pnpm --filter @pev/example-react-vite-tw pev

# 方式 B：进入示例目录执行，并可指定 Vite 端口或检查健康状态
cd examples/react-vite-tw
pnpm exec pev dev --port 5173
# 另开终端检查监督进程状态与 PID/nonce 一致性：
pnpm exec pev health
```

随后在浏览器打开 Vite 输出的本地地址（默认 `http://127.0.0.1:5173`），按 `Alt+Shift+P` 或点击右下角标有 **Point. Edit. Verify.** 的悬浮按钮进入点选模式。

### 3. 连接外部 Coding Agent（`pev mcp`）

在 `pev dev` 运行期间，外部 BYO Coding Agent（Claude Code / Codex / Cursor 等）可通过默认 Pull 模式按需拉取选区上下文与运行态证据：

```bash
# Stdio 转发桥（在目标项目根目录或传入 --root，自动发现 .pev/daemon.json）
pnpm --filter @pev/example-react-vite-tw exec pev mcp
# 或直接使用 @pev/mcp 独立二进制：
pnpm --filter @pev/example-react-vite-tw exec pev-mcp
```

也可直接通过 Streamable HTTP 访问 `POST http://127.0.0.1:<port>/mcp`（从 `.pev/daemon.json` 读取端口与独立 `mcpToken`，携带 `Authorization: Bearer <mcpToken>`）。v0.2 暴露 8 个只读 / 事后审查 / 轻量观测工具（零任意写盘或命令执行）：

- `pev_get_selection`（选区 `SourceAnchor` / 类型化 `RuntimeInstance` / `EditCapability` / 仅元信息 `featureContext`）
- `pev_get_impact`（Oxc 静态 Import 图引用，与实时 `observedInstances` 分开报告）
- `pev_get_verification`（按 `changeId` 或外部 `verificationId` 查询 8 态运行差分证据、精确 `fileAttribution` 与 6 维 `summaryDimensions`）
- `pev_get_journal`（查询本地 L1 编辑事务日志）
- `pev_audit_changes`（事后写入审查，含分级 advisory `skill_sync_suggested`，可附加 `changeId` 写入多维摘要；仅用于审阅提示，非事前拦截）
- `pev_get_feature_context`（基于 `.agent/skill/feature-map.json` 的只读确定性上下文与不变量路由；无浏览器模式下受 `modes.headlessContext` 开关门禁控制）
- `pev_begin_external_verify`（外部 Agent 改码前建立内存观测基线并捕获**会话级文件基线快照**，返回 `verificationId`，确保单 Daemon 多轮变更的 OpenAPI diff 与 `write_audit` 互不串扰；零写盘、零命令执行）
- `pev_ingest_check_report`（受 `modes.contractAndTestEvidence` 门禁控制的只读测试与 OpenAPI 契约证据摄取；推荐通过 `pev report pack` 原子打包后仅传 `{ changeId, evidenceBundleFile }`，也支持 `reportFile` 与旧内联字段向后兼容；强校验 `worktreeRoot`、实时磁盘 SHA-256 及 `reportStartTime` vs 磁盘 `mtime` 二次防伪，`evidenceBundleFile`/`reportFile` 严格 `realpath` 限制在项目根内且零写盘、零 Shell 执行）

使用只读 CLI 打包原子测试证据包（不经 MCP 执行测试命令）：

```bash
# 方式 1：先产出 Vitest JSON，再只读打包
npx vitest run --reporter=json --outputFile=.pev/reports/vitest.json
pnpm exec pev report pack --root . --report-file .pev/reports/vitest.json --files server/checkout-service.ts,contracts/checkout.openapi.json --contract-file contracts/checkout.openapi.json --out .pev/reports/bundle.json

# 方式 2：管道流原子绑定（启动瞬间采样 preRunFileHashes，检测测试期间并发改码）
npx vitest run --reporter=json | pnpm exec pev report pack --root . --stdin --files server/checkout-service.ts --out .pev/reports/bundle.json
```

### 4. 运行分位数性能基准（Benchmark）

基于 `examples/react-vite-tw/src/` 真实夹具运行插桩、计划、写盘、撤销与静态引用图微基准（输出机器信息、夹具规模与 `p50` / `p95` / `p99` 延迟）：

```bash
pnpm --filter @pev/example-react-vite-tw bench
```

## v0.2 诚实范围与边界声明

| 维度 | v0.2 已实现边界 | 明确非目标 / 诚实限制 |
|---|---|---|
| **React 18/19 + Vite 静态闭环** | 完整支持 `Point → Plan → Apply → Verify → L1 Undo`：仅对原生 HTML 标签插桩 `data-pev-loc`，React 18/19 归属链不依赖已移除的 `_debugSource`；支持静态唯一 Tailwind 类字面量、可证明静态数组 `.join(" ")`、显式白名单 `allowedClassHelpers` 静态 `clsx`/`twMerge`、静态 inline `style` 与静态 JSX 文本（含 JSX 转义）；共享源码（`observedInstances > 1`）强制二次确认。 | 动态表达式、`cva` 变体、未知自定义 `cn()` 推断、CSS Modules / SCSS / UnoCSS、跨文件重构、Next.js (Turbopack) / RSC 均不自动写盘，诚实降级并建议经 `pev mcp` 移交 Agent。 |
| **Vue 3 + Vite 静态快通道** | 原生 `<template>` HTML 元素插桩（绝不污染自定义组件，零多根 / `inheritAttrs: false` 警告）、运行时 `ownerChain` 与 `propsShape` 采样、`VueAstLocator` 唯一指纹重定位、基础静态快通道（静态 `class` / `style` / 纯文本写回）与 `@vue/compiler-sfc` 写后编译校验。 | 动态 `:class`/`:style`、Mustache `{{ ... }}` 混合文本、`<style scoped>` 与复杂指令不自动写盘，诚实降级移交外部 Agent。 |
| **Tailwind 响应式纪律与近似预览** | 修改带响应式前缀（`sm:` / `md:` / `lg:` / `xl:` / `2xl:`）的 Tailwind 类时，强制用户显式选择 `ResponsiveIntent`（`base` / `active_breakpoint` / `add_breakpoint_override`），绝不凭视口宽度猜测；拖拽调参期间仅在浏览器端预览（零磁盘写入），松手提交单次事务。 | 拖拽中若新 Tailwind 工具类尚未被 JIT 编译，前端仅做近似内联样式预览并显式标注 `近似预览 (Approximate Preview)`，最终视觉效果以写盘并经 Vite/Tailwind 编译后的真实渲染为准。 |
| **8 态运行验证、精确 HMR 归属与 6 维汇总** | 按 `changeId` 捕获改前基线并做差分验证；覆盖全部 8 个运行证据状态（`no_browser_connected`、`multiple_tabs`、`waiting_for_runtime`、`hmr_timeout`、`applied_unverified`、`regression_detected`、`checks_passed`、`inconclusive`）；基于 `projectRoot` 的精确相对路径 `fileAttribution` 校验与终端观测跨 Tab TTL 保留；6 维 `summaryDimensions` + `overallVerdict` + `blockingReasons`（接入只读 Vitest JSON、OpenAPI 3.x 兼容比对、不变量关联与 `write_audit`）；独立 `/__pev/boot.js` 挂载 Popover Top-Layer Crash Rescue 顶栏。 | **`checks_passed` 仅表示约定运行检查未发现新增异常，绝不等同于视觉效果或产品需求已通过**，视觉验收仍须人工确认（`manualReviewRequired: true`）；Crash Rescue 仅覆盖业务代码报错但 Vite 与 Daemon 仍存活的场景；`modes.backendRuntimeObservability` 尚未实现（尝试开启抛出 `MODE_NOT_IMPLEMENTED`），演进门禁见 [docs/v0.2-to-v0.3-transition.md](./docs/v0.2-to-v0.3-transition.md)。 |
| **L1 / L2 / L3 分级回滚诚实模型** | **L1（v0.1 核心）**：Point. Edit. Verify. 快通道写盘记录改前全文与改后 `afterHash`，仅在当前磁盘哈希仍等于 `afterHash` 时允许精确恢复前像，否则报 `CONCURRENT_MODIFICATION_CONFLICT` 保留现场；**L2（非隔离 Agent）**：`L2WorkspaceSnapshotManager` 提供快照差分与备份恢复；**L3（隔离实验）**：`GitWorktreeIsolator` / `WorktreeIsolatedAgentBackend` 将 Agent 写入隔离到独立 Git Worktree。 | 针对同一可写目录中的 `A → B → C → D` 双作者并发问题：L2 恢复前强制附带 `L2SnapshotWarning`，明示可能撤销期间用户的 IDE 修改，绝不宣称“安全归因单文件回滚”；L3 默认关闭（需显式通过 `isolationGatePassed` 决策门），且合并回主分支前始终要求人工审阅与解冲突（`mergeRequiresReview: true`）。 |
| **三层权限诚实区分** | 严格区分三类安全表述并由 `validatePermissionClaim` 校验：**`write_audit`**（事后检测：范围外写入、`package.json`/lockfile 改动、测试删除、`@ts-ignore`/`as any` 标红）、**`backend_constraint`**（后端约束）、**`workspace_isolation`**（工作区/OS 隔离）。 | `write_audit` 仅用于辅助审阅，**严禁冒充事前拦截**；`backend_constraint` 仅在目标 CLI 版本通过负向测试验证后方可标称事前拦截；`workspace_isolation` 下的产出最终仍须人工审阅后合并。 |
| **纵深本地安全** | Daemon 严格绑定 `127.0.0.1`；Vite 中间件与 Daemon 均校验底层 TCP `socket.remoteAddress`（完全忽略 `X-Forwarded-*`）与回环 `Host`/`Origin`，防御 `vite --host` 局域网暴露与 DNS Rebinding；浏览器经受保护引导获取 `HttpOnly; SameSite=Strict; Path=/__pev` Cookie 与私有内存 `X-PEV-CSRF`（Token 绝不进 URL/`window`/`localStorage`）；`.pev/daemon.json`（`0600`，加入 `.git/info/exclude`）保存独立 `mcpToken`，与浏览器会话通道双向隔离；`propsShape` 仅上报 key/类型名；Vite 插件硬编码 `apply: 'serve'`（经生产构建零残留扫描测试验证）；全部路径经 `normalizeAndContainPath` 限制在项目根内，子进程一律 `execFile(..., { shell: false })` 并拒绝命令行凭据参数。 | v0.1 定位单机本地开发安全边界，不提供企业多租户审计或无外网 Docker 沙箱执行器（推迟至 v0.2+）。 |

## 许可证

本项目以 **GNU Affero General Public License v3.0**（SPDX：`AGPL-3.0-only`）开源，完整条款见 [LICENSE](./LICENSE)。

AGPL-3.0 是强著佐权许可证，除软件分发场景外，也对通过网络向用户提供修改版本的情形规定了对应源代码提供义务；具体权利义务以 [LICENSE](./LICENSE) 为准。
