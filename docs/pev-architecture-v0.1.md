# Point. Edit. Verify.（本地真实源码可视化编辑层）
## 开源 v0.1 统一施工架构总纲

| 项目 | 内容 |
|---|---|
| 文档版本 | v0.1（融合 Spatial DevLayer v0.6 与 Point. Edit. Verify. 架构收敛建议的唯一施工总纲） |
| 项目名称 | **Point. Edit. Verify.**（技术缩写 **PEV**；指向元素，编辑真实源码，验证修改结果） |
| 日期 | 2026-12-17 |
| 首发范围 | **React 18/19 + Vite + Tailwind 静态闭环**；同步交付 **Vue 3 定位实验** 验证框架无关协议 |
| 目标团队与工期 | 1–2 人，6 周交付可验证、可回滚的开源 v0.1 |

> 架构总纲红线：**Daemon 管理进程，Core Engine 管理编辑事务，Overlay 负责交互，Agent 负责开放式需求扩展。四者职责隔离，互不渗透。** 核心定位、编辑、验证与撤销闭环不依赖网络、模型凭据或任何外部 Agent 即可独立运行。

---

## 1. 产品定位与差异化矩阵

Point. Edit. Verify. 是寄生在本地 Dev Server 上的轻量编辑与验证层：开发者留在原有浏览器与 IDE 中，点选真实渲染元素，以**可解释、可验证、可撤销的编辑事务**修改确定性源码；超出安全边界或开放式需求再无缝移交外部 Coding Agent。

| 对比对象 | 核心长板 | 关键缺口 | **Point. Edit. Verify. v0.1 差异化组合** |
|---|---|---|---|
| **Onlook** | 深度 React/Tailwind 视觉设计体验 | 重型独立桌面端、强耦合 React+Tailwind | 同源页内寄生、框架无关定位协议、零切换开发环境 |
| **stagewise** | 框架无关页内点选工具栏 | 偏重上下文转发，缺少确定性写回与编辑事务 | 核心闭环零 Token 确定性局部手改 + `EditPlan` 事务 + 证据化验证 |
| **code-inspector-plugin** | 基于编译插桩的多框架点选跳源码 | 仅跳转到编辑器，不做写回与运行态验证 | 在定位基础上建立能力分析、无损局部写回、L1 撤销与修改级验证 |
| **React Grab** | React Fiber 极简点选复制 | 仅 React、无手改、无运行时自检 | 跨框架定位协议 + 确定性手改 + 按 `changeId` 的运行时基线差分 |
| **Chrome DevTools / Playwright MCP** | 给 Agent 提供浏览器状态 | 缺少源码锚点，全量信息噪音高 | 精准源码锚点 + 按修改建立的基线差分证据 |

---

## 2. v0.1 严格范围边界与范围决策门

### 2.1 v0.1 vs v0.2+ 范围切分

| 模块 | **v0.1 必须交付（6 周）** | **推迟至 v0.2+（或按决策门解锁）** |
|---|---|---|
| **框架与构建器** | **React 18/19 + Vite**（完整编辑与撤销闭环）；**Vue 3 + Vite**（仅定位器与协议夹具） | Vue 3 快通道手改、Svelte 5、Webpack、Next.js (Turbopack Loader)、RSC |
| **注入与通信** | **同 Origin Vite 中间件**（`/__pev/boot.js`、`hmr-bridge.js`、`/api/*`）；托管唯一 Vite 子进程 | 接入已运行 Vite 的独立模式、零配置反向代理 |
| **核心引擎 (`core`)** | 三层定位模型（`SourceAnchor` / `RuntimeInstance` / `EditCapability`）、`EditPlan` 事务、UTF-16 `MagicString` 写回、L1 前像撤销日志、Oxc 内存 Import 图 | 跨文件重构引擎、复杂符号删除图 |
| **快通道支持** | 静态且唯一的 Tailwind 工具类字面量、可证明结构的简单字面量调用、静态 inline `style`、静态文本（拖拽近似预览 + 松手一次提交） | `cva` 变体、未知自定义 `cn()` 推断、CSS Modules / `<style scoped>` / UnoCSS / SCSS |
| **运行时验证** | 按 `changeId` 建基线的差分验证、7 态证据状态机、Top-Layer Crash Rescue 顶栏、多标签/导航/整页刷新识别 | Docker 无外网沙箱执行器 |
| **Agent 集成** | 独立集成层：**`pev mcp` stdio 桥（Pull 默认）+ Streamable HTTP**、选区/影响/反馈只读工具、写入审查（标红提醒） | **Spawn 推送模式 + L3 Worktree 隔离**（须通过第 3 周末双作者并发测试决策门）；`PreToolUse` Hook；`console-ui`；依赖装包工具 |
| **本地安全（必选）** | `127.0.0.1` 回环校验（含 `socket.remoteAddress`）、`HttpOnly; SameSite=Strict` 会话 Cookie、Origin/CSRF 校验、浏览器与 MCP 凭据隔离、路径规范化白名单、`propsShape` 仅采样 key/类型、生产构建 `apply: 'serve'` 零泄漏扫描 | 企业多租户审计 |

### 2.2 范围决策门（防延期红线）

1. **第 2 周末闸门**：若“点选 → 计划 → 写盘 → HMR 生效 → L1 撤销”最小闭环不稳定，优先砍功能补稳定性，绝不延后验证。
2. **第 3 周末隔离闸门**：若计划在 v0.1 带上 Spawn 与自动回滚承诺，L3 独立 Worktree 原型必须在第 3 周末前通过**双作者同时修改同一文件测试**；否则 v0.1 只发 Pull + 人工审阅，绝不带假安全承诺上线。
3. **Vue 边界**：v0.1 只做定位器与协议一致性夹具，不扩散至快通道手改。

---

## 3. 系统总体架构与同 Origin 生命周期拓扑

```mermaid
flowchart TB
    subgraph Browser["浏览器 (仅访问 Vite 原 Origin，无跨端口脚本)"]
        APP["宿主页应用 (原端口，零 OAuth/CORS 影响)"]
        BOOT["/__pev/boot.js (独立引导脚本: Popover Top-Layer Crash Rescue / 重连 / UI)"]
        HMR["/__pev/hmr-bridge.js (进入 Vite 模块图的版本化 HMR 适配层)"]
        UI["Shadow DOM 交互层 (选区 / 能力提示 / 近似预览 / 审阅抽屉)"]
    end

    subgraph Vite["本项目唯一 Vite Dev Server (由监督进程托管)"]
        EP["同源 /__pev 中间件 (受限 API 转发 + 真实回环连接校验)"]
        INST["开发期插桩 (apply: 'serve', 仅标记原生 HTML 元素 data-pev-loc)"]
    end

    subgraph Supervisor["项目监督进程 Daemon (pev dev, 仅监听 127.0.0.1)"]
        AUTH["鉴权与范围守卫 (HttpOnly Cookie / CSRF / 独立 MCP Token / 路径白名单)"]
        CORE["Core Engine (纯逻辑，不依赖浏览器与 Agent)"]
        LOC["locator: SourceAnchor / RuntimeInstance / 重定位"]
        PLAN["planner: EditCapability / EditPlan / Oxc Import 图"]
        PATCH["patcher: 哈希复核 / UTF-16 MagicString / 写后可解析验证"]
        VERIFY["verifier: 按 changeId 建基线差分 / 7 态证据状态机"]
        JOURNAL["journal: L1 前像与后像事务日志 / 冲突检测撤销"]
        AUTH --> CORE
        CORE --> LOC
        CORE --> PLAN
        CORE --> PATCH
        CORE --> VERIFY
        CORE --> JOURNAL
    end

    subgraph Optional["可选扩展集成层 (不进入 Core 依赖)"]
        MCP["pev mcp (极薄 stdio 转发桥 + Streamable HTTP)"]
        RUNNER["AgentBackend 抽象 (默认 Pull; Spawn 按决策门解锁)"]
        AGENT["外部 BYO Coding Agent (Claude Code / Codex / Cursor)"]
    end

    FS[("项目源码、.pev/daemon.json (0600) 与本地事务日志")]

    UI --> EP
    BOOT --> EP
    HMR --> EP
    EP --> AUTH
    INST -. "开发期原生元素定位属性" .-> UI
    MCP --> AUTH
    AGENT <--> MCP
    RUNNER -. "可选" .-> AGENT
    PATCH --> FS
    JOURNAL --> FS
    EP -. "携带 changeId 的运行事件" .-> VERIFY
```

### 3.1 同 Origin 中间件与唯一生命周期负责人

- **两个脚本严格解耦**：
  - `/__pev/boot.js`：由 Vite 同源中间件直接从 Daemon 输出，**不经过业务模块图**；业务代码语法报错导致编译失败时依然可加载，负责挂载 `<html>` 下 `<body>` 的兄弟节点 + **Popover API Top Layer** 呈现 Crash Rescue 顶栏。
  - `/__pev/hmr-bridge.js`：通过 Vite 插件作为虚拟模块进入 Vite 模块图，才能可靠订阅版本相关的 HMR 钩子（集中在适配层并做版本矩阵测试，不把某个内部事件当跨版本永久契约）。
- **边界诚实声明**：Crash Rescue 只覆盖“业务代码报错但 Vite 服务与监督进程仍正常”的场景；若 Vite 进程自身崩溃或宿主启用了阻断内联/脚本的严格 CSP，则由监督进程重启或显式配置 nonce 策略处理，不宣称对任意宿主“零影响”。
- **唯一生命周期负责人**：v0.1 仅设一条主入口 `pev dev`——监督进程先启动，再拉起唯一一个本项目 Vite 子进程；Vite 插件只负责注册中间件与开发期插桩，绝不反向拉起第二份 Daemon。
- **多项目实例注册**：`.pev/daemon.json`（权限 `0600`，加入 `.git/info/exclude`）保存 `projectId`、`pid`、`startedAt`、`nonce`、`port` 与独立 `mcpToken`。`pev mcp` 桥按 `cwd` 查找该文件并校验进程实例代次，多项目并发互不冲突；Daemon 未运行时返回明确引导提示。

### 3.2 纵深本地安全设计（v0.1 必选）

1. **会话凭据与通道隔离**：浏览器经受保护的引导交换获得 **`HttpOnly; SameSite=Strict`** 会话 Cookie，配合严格 Origin 校验与 CSRF 防护；**严禁将 Token 放在脚本 URL 查询串、`window` 或 `localStorage` 中**。浏览器会话与外部 Agent 的 MCP 令牌完全分离。
2. **防御局域网暴露（`vite --host`）**：中间件不仅校验 `Host`/`Origin`，更检查底层 TCP 连接的 `socket.remoteAddress` 为回环地址（`127.0.0.1` / `::1`），且不信任任意 `X-Forwarded-*` 转发头；Daemon 自身严格绑定 `127.0.0.1`。
3. **最小路由与路径白名单**：不暴露“任意文件读写”或“任意命令执行”通用接口；全部路径经规范化校验严格限定在项目根与当前 `EditPlan` 允许范围内；子进程调用一律用 `execFile` 参数数组，且绝不通过命令行参数传递外部 CLI 凭据。
4. **零敏感数据与零生产残留**：`propsShape` 仅上报 key 与类型名；Vite 插件强制设置 `apply: 'serve'`，并在验收中对 `vite build` / `vite preview` 产物做静态扫描确认零 `data-pev-*` 属性与开发脚本残留。

---

## 4. 核心数据模型与编辑事务协议

### 4.1 三层定位与能力模型（`packages/protocol`）

彻底拆分“源码位置”“运行时 DOM 实例”和“能否安全修改”，解决 `.map()` 等共享源码映射到多实例时的语义歧义：

```ts
export type AnchorConfidence = "exact_ast" | "owner_stack" | "sourcemap_line";

/** 1. 源码锚点：只描述源码中的语义节点，不等于最终局部替换范围 */
export interface SourceAnchor {
  sourceId: string;
  framework: "react" | "vue3" | string;
  file: string;                  // 相对项目根目录规范路径（统一正斜杠）
  fileHash: string;              // 定位/插桩时刻完整文件的 SHA-256
  range: [number, number];       // JS UTF-16 code unit 下标 [start, end)，与 MagicString 严格一致
  fingerprint: string;           // 结构化节点指纹，仅在重解析候选集唯一匹配时允许重定位
  confidence: AnchorConfidence;
}

/** 2. 运行时实例：描述浏览器里某个实际渲染出来的节点 */
export interface RuntimeInstance {
  instanceId: string;
  sourceId: string;
  tabId: string;
  documentId: string;
  ownerChain: ComponentFrame[];
  propsShape?: Record<string, string>; // 仅 key -> 类型名，绝不采样原始值
  rect: RectSnapshot;
}

/** 3. 可编辑能力：分开报告可观察页面实例数与静态引用数，先判断安全再计划 */
export interface EditCapability {
  canPlan: boolean;
  operations: Array<"replace_class_token" | "replace_style_property" | "replace_text">;
  scope: "instance" | "shared_source" | "unknown";
  observedInstances: number;     // 当前页实际挂载并映射到该 sourceId 的实例数
  staticReferrers: number | null; // Oxc 静态 Import 图引用文件数（独立报告，不混称）
  reason?: string;
}
```

**核心定位规则**：
- **仅插桩原生 HTML 元素**：React 仅标 JSX 小写原生标签、Vue 3 仅标 `<template>` 原生元素，属性名统一 `data-pev-loc`，彻底避免 Vue 多根/`inheritAttrs: false` 警告刷屏与 React 第三方组件 prop 透传故障；自定义组件层级由运行时 `ownerChain` 还原。
- **内部钩子隔离封装**：React 18/19 定位器封装 DevTools 钩子（如 `bippy`）与 `_debugOwner`/`_debugStack`（不依赖 React 19 已删的 `_debugSource`）；Vue 3 定位器封装内部挂载字段并随版本矩阵维护，低置信度（`owner_stack` / `sourcemap_line`）只供辅助定位或移交 Agent，快通道拒绝自动写盘。
- **共享源码决策表**：
  - 唯一静态节点 + 当前页仅 1 个实例 → 允许生成 `EditPlan`；
  - 同一源码位置对应当前页多个实例（如 `.map()`）→ 明确提示“修改共享源码，将影响当前观察到的 N 个实例”，用户确认后才允许修改共享源码，不自动复制分叉；
  - 外部透传 `className`、动态表达式、低置信度或重定位候选不唯一 → 拒绝快写，说明原因，支持移交 Agent。

### 4.2 `EditPlan` 与可验证编辑事务（`packages/core`）

```text
定位 (SourceAnchor + RuntimeInstance)
  → 能力分析 (EditCapability)
  → 生成 EditPlan (changeId / baseFileHash / 精确局部 range / expectedText / replacement)
  → 写前重读磁盘核对 fileHash 与 expectedText（任何漂移则重生成计划或拒绝）
  → 写入 L1 事务前像日志（改前全文 + plan + 状态 pending）
  → 执行局部 MagicString 替换 + 写后语法可解析性校验
  → 更新日志为 committed（记录 postFileHash 收据）
  → 进入按 changeId 的运行时证据验证 / 随时触发冲突安全 L1 撤销
```

**事务与 Tailwind 边界硬约束**：
1. **局部语法节点替换**：`EditPlan.range` 指向具体 `className` 字面量、样式属性或文本节点（而非整块 JSX）；严禁回退为全局正则或整文件重新打印；修改后必须通过语言解析器校验仍合法（文本编辑正确处理 JSX 转义）。
2. **乐观并发认知**：磁盘读写与 IDE 内存缓冲之间存在窗口，系统通过缩短读写窗、写前二次校验、平台安全写盘并提示 IDE 重读磁盘来降低冲突，不宣称跨编辑器强一致锁；日志写入失败或崩溃后处于 `unknown` 状态时禁止自动重放或自动撤销。
3. **Tailwind 审慎收窄**：
   - v0.1 仅覆盖唯一静态字面量与结构可证明的简单调用；不把任意名为 `cn()` 的自定义函数默认视作 `tailwind-merge`；`cva` 变体、复杂条件表达式、自定义前缀/未入夹具修饰符一律降级拒绝。
   - 响应式断点必须由用户显式选定意图（改基础类 / 改当前断点 / 新增断点覆盖），绝不凭视口猜测。
   - 拖拽中仅在浏览器端做近似预览（若新类尚未被 Tailwind 编译，明确标注近似预览），松手后提交一次事务并以写盘后真实渲染为准。

---

## 5. 修改级运行证据与分级回滚承诺

### 5.1 按 `changeId` 关联的运行证据（不把“0 报错”当功能通过）

每次修改分配独立 `changeId`，绑定该次修改前的 `documentId`、页面代次、受影响文件版本、基线错误与布局摘要；发生整页刷新、导航或无关文件 HMR 时切换新页面代次并明确标注跨刷新。返回值严格使用 7 态证据枚举：

| 状态 | 含义与前端展示口径 |
|---|---|
| `no_browser_connected` / `multiple_tabs` | 无可观察页面或目标标签页不明确；绝不报 0 错误 |
| `waiting_for_runtime` | 已写盘，等待更新送达目标页面 |
| `hmr_timeout` | 截止时间内未收到可靠应用证据；绝不复用改前旧状态 |
| `applied_unverified` | 更新已应用，尚缺足够观察证据 |
| `regression_detected` | 观察到相对本次基线新增的编译/运行时错误或疑似新增布局异常（附证据） |
| `checks_passed` | 约定检查项未发现新增运行时异常（**明确不等同于“视觉/需求已完成”**，视觉仍需人工确认） |
| `inconclusive` | 发生导航竞争、页面不稳定或观测不完整 |

> 溢出与重叠在滚动容器、动画和装饰层中易产生误报，v0.1 将其定性为**“疑似新增布局异常”**并附节点证据，与未捕获错误分栏展示。

### 5.2 按隔离强度分级的回滚模型（消除双作者覆盖漏洞）

同一可写目录中，若出现 **`T0: A → T1: Agent 改 B → T2: 用户在 IDE 改 C → T3: Agent 改 D`**，仅检查最终磁盘哈希等于 `D` 无法发现用户在 T2 的修改，盲目回滚到 `A` 会直接丢失用户代码。因此 Point. Edit. Verify. 严格按隔离强度分级承诺：

| 级别 | 机制 | 诚实承诺边界 |
|---|---|---|
| **L1：快通道前像日志（v0.1 核心）** | Point. Edit. Verify. 自身执行确定性局部写盘并记录改前全文与改后哈希 | 当且仅当当前磁盘内容仍等于本事务记录的后像哈希时允许精确恢复前像；否则报冲突、保留现场 |
| **L2：工作区快照与审阅（非隔离外部 Agent）** | 保存工作区基线与变更差异供审阅 | 可展示差异与提供备份恢复，但**恢复前必须明示可能撤销期间外部修改**，不宣称“安全归因仅回滚违规文件” |
| **L3：独立 Git Worktree 隔离（决策门实验项）** | Agent 仅写入独立 Worktree，主工作区不共享可写目录 | 主工作区用户修改不被该 Agent 覆盖；合并回主分支时仍需审阅与手动解冲突，且需对 IDE 未保存缓冲与绝对路径写入设边界 |

---

## 6. 可选 Agent 集成层（MCP Pull + `AgentBackend`）

Core Engine 对 MCP 与 Agent **零依赖**。外部集成层位于 `packages/integrations/`，通过独立 MCP 令牌访问守护进程：

- **默认 Pull 接入（v0.1 必选）**：`pev mcp`（stdio 转发桥）+ Streamable HTTP 暴露只读上下文与验证证据工具（获取选区 `SourceAnchor`/`RuntimeInstance`/`EditCapability`、查询 Oxc Import 图静态引用、查询按 `changeId` 关联的运行反馈），用户在已有终端/IDE 会话中按需拉取，天然复用其原有上下文与权限。
- **可选 Spawn 抽象（`AgentBackend`）**：定义统一接口 `capabilities()` / `start(request, signal)` / `cancel(runId)`，仅在第 3 周末 L3 Worktree 隔离通过双作者并发测试后才作为 v0.1 自动回滚路径开放。
- **权限表述三层区分**：
  - **写入审查（事后检测）**：对外部 Agent 产生的改动进行范围外写入、`package.json`/lockfile 改动、测试删除与 `@ts-ignore`/`as any` 标红提示，用于辅助审阅而非冒充事前拦截；
  - **后端约束（事前拦截）**：仅当特定 CLI 后端版本通过工具/目录参数实际执行并经负向测试验证时，才对该路径标称拦截；
  - **工作区/OS 隔离**：独立验证其隔离范围，所有模型产出最终仍以待审阅差异交付。

---

## 7. Monorepo 目录骨架、6 周计划与验收探针

### 7.1 逻辑分层目录（`core` 零浏览器/Agent 依赖，可全确定性单测）

```text
pev/
├── docs/
│   └── pev-architecture-v0.1.md
├── packages/
│   ├── protocol/             # SourceAnchor / RuntimeInstance / EditCapability / EditPlan / VerificationEvidence
│   ├── core/                 # 纯逻辑编辑事务引擎（文件系统与解析器通过接口注入）
│   │   ├── locator/          # UTF-16 锚点校验、哈希比对、基于磁盘重解析的唯一重定位
│   │   ├── planner/          # 能力分析、共享源码判定、EditPlan 生成（Tailwind / Inline / Text）
│   │   ├── patcher/          # 写前复核、MagicString 局部替换、写后语法可解析性验证
│   │   ├── verifier/         # 按 changeId 的基线差分与 7 态证据状态机
│   │   └── journal/          # L1 前像/后像事务日志、状态恢复与冲突安全撤销
│   ├── vite/                 # 同源 /__pev 中间件、apply:'serve' 原生元素插桩、HMR 桥模块
│   ├── overlay/              # 独立 /__pev/boot.js、Shadow DOM 交互壳、Popover Top-Layer Crash Rescue
│   ├── adapters/
│   │   ├── react/            # React 18/19 定位器（DevTools 钩子封装）+ Tailwind/Inline/Text 策略
│   │   └── vue/              # v0.1 Vue 3 原生元素定位实验 + 协议一致性夹具
│   ├── daemon/               # pev dev 监督进程、Vite 子进程托管、回环安全、daemon.json 锁文件
│   └── integrations/
│       ├── mcp/              # pev mcp 极薄 stdio 转发桥 + Streamable HTTP 端点
│       └── agent-runner/     # 可选 AgentBackend 接口（按第 3 周隔离决策门决定是否随 v0.1 启用）
└── examples/
    └── react-vite-tw/        # 最小探针与回归验证示例项目
```

### 7.2 修订后的 6 周实施计划

| 周次 | 核心交付 | 退出标准 |
|---|---|---|
| **第 1 周** | `protocol`、`core`（定位/事务/日志骨架）、同源 Vite 中间件原型、React 18/19 原生元素插桩与 UTF-16/哈希夹具 | Portal、Fragment、共享组件、CJK/Emoji、CRLF/LF 定位有测试证据；业务编译失败时引导入口仍可访问；Token 不进 URL |
| **第 2 周** | `EditPlan`、静态 Tailwind/Inline/文案、近似预览、松手写盘、L1 撤销 | 端到端演示最小闭环（点选 → 预览 → 写盘 → HMR 生效 → 撤销），目标外字节零变化 |
| **第 3 周** | 共享实例提示、唯一重定位、表达式降级、并发写入与失败注入 + **隔离探针决策门** | 共享组件不静默单改；陈旧锚点零错写；通过/裁决 L3 Worktree 双作者并发测试 |
| **第 4 周** | 按 `changeId` 基线差分、7 态证据、多标签/导航/整页刷新、Top-Layer Crash Rescue | 原有错误不误报；断连/超时返回真实状态；UI 区分“运行检查”与“人工视觉确认” |
| **第 5 周** | `pev mcp` Pull 桥、选区/影响/反馈工具、Vue 3 定位实验 | 外部 Agent 通过独立凭据读取定位与反馈；Vue 定位夹具全绿且无多余属性警告 |
| **第 6 周** | 兼容矩阵、性能分位数基准（标注机器与夹具）、安全负向测试、生产构建零残留扫描与文档发布 | 干净环境安装可用；恶意网页/非回环/路径逃逸全部拒访；生产包零 Point. Edit. Verify. 痕迹 |

### 7.3 开工前必须跑通的 3 个技术探针

1. **同源引导与 HMR 分离探针**：制造业务编译报错验证 `/__pev/boot.js` 仍存活并可访问；核实整页刷新、多标签页、HTTPS 与受限 CSP 边界。
2. **共享源码与预览一致性探针**：验证 `.map()` 多实例提示、动态表达式降级、响应式类显式选意图与未编译 Tailwind 类的近似预览衔接。
3. **双作者回滚反例探针**：复现 `A→B→C→D` 并发时序，以自动化测试证明无隔离哈希不能做自动单文件撤销，并用同一夹具检验 L3 独立 Worktree 隔离可行性。
