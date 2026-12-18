# Point. Edit. Verify.（本地真实源码可视化编辑与上下文验证层）
## 开源 v0.2 演进架构总纲

| 项目 | 内容 |
|---|---|
| 文档版本 | v0.2（修订版；承接 `docs/pev-architecture-v0.1.md`，明确区分已实现能力、v0.2 规划目标与 v0.3+ 用户可选项） |
| 项目名称 | **Point. Edit. Verify.**（技术缩写 **PEV**；指向元素，编辑真实源码，验证修改结果） |
| 日期 | 2026-12-17 |
| 默认记忆目录 | **`.agent/skill/`**（与代码同仓的 Git 原生三层公共记忆区，默认路由清单 `.agent/skill/feature-map.json`） |
| 状态图例 | **`[已实现]`** = 当前源码与测试已落地；**`[v0.2 规划中]`** = 本文档施工目标（尚未合入代码）；**`[v0.3+ 用户可选项]`** = 后期面向用户的 Opt-in 扩展，默认关闭 |
| 目标团队与工期 | 1–2 人，6 周分阶段交付可验证、可回滚的 v0.2 |

> **继承自 v0.1 且永不妥协的架构红线**：
> **Daemon 管理进程，Core Engine 管理编辑事务，Overlay 负责交互，Optional Agent Integration 负责开放式需求扩展。四者职责隔离，互不渗透。**
> 核心定位、编辑、验证与撤销闭环持续保持**零网络、零大模型凭据、零向量库、零外部 Agent 依赖**；MCP 永不暴露任意文件写盘或 Shell 命令执行接口；`checks_passed` 绝不等同于视觉或业务验收通过。

> **双层真相原则（v0.2 新增约束）**：
> - **实现事实**（文件路径、符号结构、运行行为与测试结果）以真实源码、测试和运行时证据为准；Skill 与实现事实冲突时，应核实并更新过时的 Skill。
> - **规范事实**（架构红线、安全边界、业务不变量、接口契约与验收标准）高于单次代码实现；若源码违背规范，应将其视为待修 Bug 或未解释的漂移，**严禁反过来自动改弱 Skill 或业务规则去迁就错误代码**。

---

## 1. v0.2 战略定位：守住前端硬壁垒，补强上下文路由与可信证据

v0.1 已落地四层隔离架构、React 18/19 静态快通道、Vue 3 原生元素定位实验、按 `changeId` 基线差分、L1/L2/L3 诚实回滚以及 5 个只读/事后 MCP 工具（`[已实现]`）。

进入 v0.2，多 Agent 软件工程实践已收敛为**“确定性工具 + 仓内结构化记忆（Feature Skill）+ 可验证不变量 + 证据归属”**。PEV v0.2 坚持**“守住前端独有护城河、克制扩张边界、用实测数据决定是否向全栈延伸”**的务实策略：

1. **简单改动零 Token 当场解决**：保住并补齐 React 与 Vue 3 的**基础静态快通道**（静态 `class` / `style` / 静态文本 + L1 冲突安全撤销），**不再无限追逐复杂组件语法**（如 `cva`、复杂条件表达式、各种 CSS 预处理器），超出边界一律诚实降级移交外部 Agent。
2. **围绕业务功能组织上下文与可验证不变量**：点选页面元素（或通过无浏览器只读查询）时，PEV 可组合 **`SourceAnchor.file`**、**`RuntimeInstance.ownerChain`**、**`TabRegistration.url`** 与 **Oxc 静态 Import 图**，确定性路由 `.agent/skill/*.md` 中的设计决策与**关联到既有测试的可验证不变量**。
3. **以“证据归属 + 多维汇总”提升验证可信度**：彻底杜绝“无关 HMR 误判通过”，并将“前端运行时、编译/静态检查、外部测试结果、变更范围与分级 Memory-Sync”按维度呈现，明确区分“已验证”“未运行”与“需人工确认”。
4. **全栈/后端重型观测不强绑进默认核心**：将“无浏览器纯后端模式 / 标准测试与契约证据 / 后端运行时与 OpenTelemetry 接入”明确规划为 **v0.3+ 面向用户的可选项（Opt-in Modes）**，并在**选项说明页**如实告知其优缺点与额外维护成本（见第 9 节）。

### 1.1 明确的非目标（防架构膨胀红线）

| 外部生态方向 | 为什么**不放进** PEV 核心 | PEV 的协作姿态 |
|---|---|---|
| **多 Agent 角色编排 / 蜂群工作台**（BMAD、MetaGPT、Ruflo、Paradev、Nimbalyst 等） | 直接违反四层职责隔离，破坏“零切换现有 IDE/终端”的轻量定位 | PEV 保持标准 Pull MCP 与 CLI 契约，作为被外部编排器调用的上下文与验证供给层 |
| **向量库 / 知识图谱平台 / LLM 自动摘要**（Graphiti、Cognee、Mem0 等） | 将非确定性检索与模型凭据拉入核心，且易与 Git 分支/Worktree 脱节 | 仅支持与代码同仓的纯文本 `.agent/skill/`、确定性路由表与静态/观测来源标注 |
| **测试执行器 / 浏览器 E2E 引擎 / 自动合码** | 外部 Agent 与既有工具（Vitest / Pytest / Playwright / CI）已擅长执行，PEV 不重复造轮子 | PEV 只负责范围关联、证据归属、差分与汇总；保留 L3 `mergeRequiresReview: true` 人工卡点 |

---

## 2. 现状盘点、v0.2 范围切分与范围决策门

### 2.1 三阶段能力边界矩阵（清晰区分已交付 / v0.2 目标 / v0.3+ 可选项）

| 维度 | **`[v0.1/v0.2 已实现]` 当前代码基线** | **`[v0.2 持续打磨 / 实测验证]`** | **`[v0.3+ 用户可选项]`（默认关闭，见第 9 节与 [optional-modes-guide.md](optional-modes-guide.md)）** |
|---|---|---|---|
| **前端快通道** | React 18/19 静态 Tailwind（含显式白名单 `allowedClassHelpers` 静态 `clsx`/`twMerge`）/ inline `style` / 文本 + L1 撤销；**Vue 3 `<template>` 基础静态快通道**（静态 `class` / `style` / 纯文本 + `@vue/compiler-sfc` 写后校验 + 零警告纪律） | 基于真实项目持续打磨边界夹具；**停止继续扩张复杂动态语法**（`cva`/复杂条件/SCSS 仍交外部 Agent） | Svelte 5、Next.js (Turbopack)/RSC、`<style scoped>` / CSS Modules 写回（暂不纳入核心） |
| **运行时验证与证据归属** | 8 态 `VerificationStatus` + `appliedFiles` ↔ `expectedFiles` HMR 文件归属校验 + **多维验证汇总 `summaryDimensions`** + 轻量外部编辑观测会话 **`pev_begin_external_verify`** + Top-Layer Crash Rescue | 扩展更多真实浏览器并发噪声与整页刷新夹具 | 后端 HTTP 请求 / 后端异常 / OpenAPI 契约比对 / OpenTelemetry Trace 消费（Opt-in C） |
| **`.agent/skill` 公共记忆区与功能索引** | 本仓已落地 `AGENTS.md` + 7 份 `.agent/skill/*.md` + `feature-map.json` + 分级 `check-memory-sync.mjs`；Daemon 已落地 **`ContextRouter`**（词法 + `realpath` 双重 containment、配额截断、Worktree 相对路径）+ 只读 MCP **`pev_get_feature_context`** + Overlay 仅元信息卡片 | 扩充跨文件静态提取，进一步降低手工维护映射成本 | 无浏览器纯后端 CLI/MCP 只读模式（Opt-in A）、跨仓只读聚合、前端→API→Controller→Model 跨层边提取 |
| **`Memory-Sync` 与事后审查** | `auditWorkspaceChanges` 与 `pev_audit_changes` 已支持 4 类硬审阅项 + **分级 advisory `skill_sync_suggested`**（`invariant` vs `advisory`，坚守 `write_audit` 诚实定位） | 结合更多真实 diff 优化低噪音规则 | 结合 CI 证据的 PR 级跨层变更验收报告（Opt-in B） |
| **MCP 工具集合** | **8 个工具已同步落地**（`@pev/mcp` + `mcp-handler.ts`，单测锁死深度一致）：`pev_get_selection`, `pev_get_impact`, `pev_get_verification`, `pev_get_journal`, `pev_audit_changes`, `pev_get_feature_context`, `pev_begin_external_verify`, `pev_ingest_check_report`（零写盘、零命令执行） | v0.3 M1 补齐只读原子证据打包与会话级基线（详见 [v0.2-to-v0.3-transition.md](v0.2-to-v0.3-transition.md)） | 后端运行时观测（Opt-in C，待 M2 再基准门禁触发） |
| **隔离与协作** | L1 前像日志、L2 快照警告、L3 `WorktreeIsolatedAgentBackend`（`isolationGatePassed` + `mergeRequiresReview: true`）+ Git Worktree 相对 `.agent/skill/` 实测探针 | 完善多工作区与 Gate 4 对照基准实测 | Worktree 外部运行环境隔离指引（DB/Redis/端口由用户外部环境负责，选项说明页明示限制） |

### 2.2 v0.2 范围决策门（防失控红线）

1. **Gate 1（第 2 周末 — Vue 3 SFC 写回保真门）**：Vue 3 `<template>` 偏移映射到完整 `.vue` 文件 UTF-16 下标必须 100% 通过 CJK、Emoji、CRLF/LF、多 `<script>`/`<style>` 块与嵌套插值夹具测试，目标外字节零变化且写后 SFC 编译校验通过。
2. **Gate 2（第 4 周末 — `.agent/skill` 零侵入与安全负向门）**：确认 `@pev/core` 零新增外部依赖、零模型/网络调用；`pev_get_feature_context` 必须 100% 通过路径穿越、符号链接逃逸（`realpath` 越界）、超大/超量截断与 Git Worktree 相对路径负向测试。
3. **Gate 3（第 5 周末 — 外部编辑验证与证据归属门）**：外部 Agent 验证会话必须在“无关文件并发 HMR”“旧版本产物/缓存干扰”“整页刷新”“多标签未绑定”四种噪声场景下诚实返回 `waiting_for_runtime` / `inconclusive` / `multiple_tabs` / `crossedFullReload: true`，严禁误报 `checks_passed`。
4. **Gate 4（第 6 周末 — 对照基准 ROI 门）**：在最小全栈示例上完成第 8 节对照实验，验证开启 PEV 相对裸 Coding Agent 在定位准确率、错误验收率与**含人工维护成本在内的净效率**上显著为正，作为后续开放 v0.3+ Opt-in 全栈模式的量化依据。

---

## 3. 系统总体架构与 `.agent/skill` 上下文路由拓扑

`.agent/skill/` 路由与分级 `Memory-Sync` 严格落在 **Core 之外的可选上下文解析 / Daemon 编排 / 事后审计** 路径中，绝不反向污染 `EditTransactionEngine` 的确定性事务核心：

```mermaid
flowchart TB
    subgraph Browser["浏览器 (可选前端入口, 同源 Vite Origin)"]
        UI["Shadow DOM Overlay (选区 / React+Vue 能力提示 / 命中 Skill 与不变量元信息)"]
        BOOT["/__pev/boot.js (独立引导 + Top-Layer Crash Rescue)"]
        HMR["/__pev/hmr-bridge.js (Vite 6/7/8 HMR 虚拟模块)"]
    end

    subgraph Vite["宿主 Vite Dev Server (唯一子进程, apply: serve)"]
        EP["同源 /__pev 中间件 (回环 TCP 校验 / 阻断 /__pev/mcp*)"]
        INST["原生 HTML 元素插桩 (React JSX + Vue3 template)"]
    end

    subgraph Daemon["项目监督进程 Daemon (127.0.0.1)"]
        AUTH["双通道安全守卫 (Cookie+CSRF vs 独立 Bearer mcpToken)"]

        subgraph Core["@pev/core (纯逻辑确定性引擎, 零网络/零LLM/零DOM)"]
            TX["locator + planner + patcher + L1 journal"]
            VERIFY["ChangeVerifier (8 态兼容 + HMR 文件归属 + 多维证据汇总)"]
            AUDIT["auditWorkspaceChanges (write_audit 含分级 skill_sync_suggested)"]
            GRAPH["Oxc StaticImportGraph"]
        end

        CTX["ContextRouter (v0.2 规划: file / ownerChain / route / 1-hop import + 不变量映射)"]
        AUTH --> TX
        AUTH --> VERIFY
        AUTH --> AUDIT
        AUTH --> CTX
        CTX -. "只读查询静态依赖 (static_analysis)" .-> GRAPH
    end

    subgraph RepoMem["仓库内三层公共记忆区 (Git 同仓 / Worktree 相对路径)"]
        L1["L1: AGENTS.md (全局地图 + 双层真相原则)"]
        MAP[".agent/skill/feature-map.json (规则 / 分级路径 / 可验证不变量 / 边来源)"]
        SKILLS["L2: .agent/skill/*.md (Why / Invariants / Gotchas / 回归命令)"]
        SRC["L3: 项目真实源码与测试套件"]
    end

    subgraph Optional["可选外部集成层 (@pev/mcp + @pev/agent-runner)"]
        MCP["pev mcp (stdio 桥 + Streamable HTTP, 零写盘/零命令执行)"]
        AGENT["外部 BYO Coding Agent (Claude Code / Codex / Cursor)"]
    end

    UI --> EP
    BOOT --> EP
    HMR --> EP
    EP --> AUTH
    INST -. "data-pev-loc" .-> UI
    CTX -. "realpath 安全只读" .-> MAP
    CTX -. "限额安全只读" .-> SKILLS
    TX --> SRC
    MCP --> AUTH
    AGENT <--> MCP
```

---

## 4. 三层公共记忆区（`.agent/skill`）与 Feature Map 2.0 轻量标准

### 4.1 三层分工与防腐化纪律

| 层级 | 默认位置 | 加载时机 | 核心内容与双层真相规则 |
|---|---|---|---|
| **L1 全局索引层** | 仓库根目录 `AGENTS.md` | 每次会话常驻（极简篇幅） | 架构红线、目录地图、门禁命令、`.agent/skill/` 路由表、双层真相原则 |
| **L2 功能 Skill 层** | **`.agent/skill/<feature>.md`** + **`.agent/skill/feature-map.json`** | 点选元素或命中改动路径时**按需加载 1–3 份** | 聚焦代码里看不出的 **Why & Invariants**、**Gotchas**、**回归命令**；单份建议 `< 800 Token` |
| **L3 源码与验证层** | 真实源码、AST、测试套件、运行证据 | 实时读取（不抄入 Skill） | **实现事实**以源码与运行证据为准；**规范事实**（业务不变量/安全红线）违背时判为 Bug 或漂移，绝不反向改弱规范 |

### 4.2 Feature Map 2.0 轻量原则（防手工维护破产）

为避免开发者陷入“替 Agent 手工维护全部文件清单”的负 ROI 陷阱，`.agent/skill/feature-map.json` 遵循三项约束：

1. **人工只写机器推导不出来的最小集合**：功能 ID、核心 `invariantFiles`（契约/安全/核心不变量路径）、可验证 `invariants`（关联既有测试 ID 或命令）与隐性设计决策 Skill。
2. **自动提取优先于全量手写**：常规组件引用、导入依赖、测试关联优先由静态分析（如 Oxc Import 图）推导；**每条关联显式标注来源**（`declared` | `static_analysis` | `runtime_observed` | `heuristic`），严禁把启发式推断伪装成真实调用。
3. **分级去噪的 `Memory-Sync`**：区分高信号 `invariantFiles`（契约、安全、状态机、不变量核心文件 -> `INVARIANT_SYNC_CHECK`）与低噪音 `files`（样式、局部辅助文件、单测 -> `LOW_NOISE_HINT`），避免调个边距就逼人改写后端 Skill 的形式主义。

```json
{
  "$schema": "https://pev.dev/schemas/feature-map-v2.json",
  "version": 1,
  "skillDir": ".agent/skill",
  "rules": [
    {
      "id": "checkout-payment",
      "source": "declared",
      "description": "订单支付与库存扣减核心边界",
      "invariantFiles": [
        "src/features/checkout/payment-contract.ts",
        "src/services/payment/"
      ],
      "files": [
        "src/features/checkout/"
      ],
      "components": ["PayButton", "CheckoutForm"],
      "routes": ["/checkout", "/orders/refund"],
      "invariants": [
        {
          "id": "inventory-deduct-once",
          "description": "同一订单仅允许成功扣减一次库存",
          "severity": "critical",
          "verification": {
            "type": "test_command",
            "command": "pnpm test -- tests/payment/idempotency.test.ts"
          }
        }
      ],
      "skills": [
        ".agent/skill/checkout-ui.md",
        ".agent/skill/payment-webhook.md"
      ]
    }
  ]
}
```

**兼容 Git Worktree 与多仓边界**：
- 所有路径严格采用项目根相对 POSIX 路径，始终基于当前激活会话的 `projectRoot`（含独立 Git Worktree 根）解析；
- PEV 核心坚持单项目根路径 containment，前后端分仓不放宽 `normalizeAndContainPath`（多仓只读聚合留给外部聚合 MCP 或 v0.3+ 可选项）。

---

## 5. `@pev/protocol` v0.2 增量契约（`[v0.2 已实现]`）

所有增量契约向后兼容 v0.1 类型，保持 `@pev/protocol` 零运行时依赖：

### 5.1 运行时证据归属与多维验证汇总（`packages/protocol/src/verification.ts`）

- **`[已实现]` 8 态 `VerificationStatus` 与 `RuntimeObservation.appliedFiles`**：
  - 当前 `VerificationStatus` 精确包含 8 个状态：`no_browser_connected`、`multiple_tabs`、`waiting_for_runtime`、`hmr_timeout`、`applied_unverified`、`regression_detected`、`checks_passed`、`inconclusive`；
  - `RuntimeObservation.appliedFiles?: string[]` 已落地，Overlay 与 `ChangeVerifier` 均会将其与 `RuntimeBaseline.expectedFiles` 做路径归一化重叠校验，无关文件的 HMR 不会再误报 `checks_passed`。
- **`[v0.2 已实现]` 多维证据汇总结构（`summaryDimensions`，解决单一枚举混杂环境/生命周期/结论的问题）**：

```ts
export type DimensionCheckState =
  | "passed"
  | "failed"
  | "pending"
  | "not_run"
  | "unavailable"
  | "inconclusive";

export type VerificationOrigin = "pev_fast_path" | "external_agent";

export interface VerificationDimensionResult {
  dimension:
    | "static_compile"
    | "frontend_runtime"
    | "external_tests"
    | "invariants"
    | "write_audit";
  state: DimensionCheckState;
  /** File hashes / revision / tabId proving this result belongs to the active change. */
  evidenceVersion?: string;
  summary: string;
}

export interface MultiDimensionalVerificationSummary {
  changeId: string;
  origin: VerificationOrigin;
  /** Legacy v0.1 8-state frontend runtime status preserved for backward compatibility. */
  legacyStatus: VerificationStatus;
  dimensions: VerificationDimensionResult[];
  /** Unautomated invariants are always reported honestly as requiring manual review. */
  manualReviewRequired: boolean;
  evaluatedAt: string;
}
```

### 5.2 上下文路由与可验证不变量契约（`packages/protocol/src/context.ts`，`[v0.2 已实现]`）

```ts
export type RelationSource =
  | "declared"
  | "static_analysis"
  | "runtime_observed"
  | "heuristic";

export type FeatureMatchReason =
  | "file"
  | "owner_chain"
  | "route"
  | "import_graph_1hop";

export interface VerifiableInvariantRef {
  id: string;
  description: string;
  severity: "warning" | "critical";
  verification?: {
    type: "test_command" | "test_id" | "manual";
    command?: string;
    testId?: string;
  };
}

export interface FeatureRouteRule {
  id: string;
  source?: RelationSource;
  description?: string;
  /** High-signal contract/security/invariant files -> INVARIANT_SYNC_CHECK. */
  invariantFiles?: string[];
  /** Standard feature files -> LOW_NOISE_HINT. */
  files?: string[];
  components?: string[];
  routes?: string[];
  invariants?: VerifiableInvariantRef[];
  /** Project-relative POSIX paths inside skillDir (must end with ".md"). */
  skills: string[];
}

export interface MatchedFeatureSkill {
  path: string;
  ruleIds: string[];
  matchedBy: FeatureMatchReason[];
  source: RelationSource;
  fileHash: string;
  content?: string;
  truncated?: boolean;
  byteLength: number;
}

export interface FeatureContextResult {
  skillDir: string;
  sourceFile?: string;
  route?: string;
  /** Advisory repo memory; normative invariants still require verification against tests/rules. */
  trustLevel: "repo_advisory";
  truthHierarchyNotice: string;
  skills: MatchedFeatureSkill[];
  invariants: VerifiableInvariantRef[];
  omittedCount: number;
}
```

### 5.3 `Memory-Sync` 事后审计与 MCP 工具清单（`[v0.2 已实现]`）

- **`WriteAuditFindingKind` 增量（`[v0.2 已实现]`）**：已新增 `"skill_sync_suggested"`，并附加分级 `syncTier: "invariant" | "advisory"` 与 `suggestedSkills`，严格属于 `permissionLayer: "write_audit"`（仅辅助审阅，绝不冒充事前拦截，默认不影响安全审计 `passed` 硬结果）。
- **MCP 工具清单与交付状态（`packages/integrations/mcp/src/tools.ts` 与 `packages/daemon/src/mcp-handler.ts` 保持同步）**：

| 工具名 | 交付状态 | 性质 | 职责与安全边界 |
|---|---|---|---|
| `pev_get_selection` | `[已实现]` | 只读 | 获取当前选区 `SourceAnchor` / `RuntimeInstance` / `EditCapability`（含仅元信息 `featureContext`） |
| `pev_get_impact` | `[已实现]` | 只读 | 获取 Oxc 静态引用图（与 `observedInstances` 分开报告） |
| `pev_get_verification` | `[v0.2 已实现]` | 只读 | 按 `changeId` / `verificationId` 查询 8 态运行证据与多维汇总 `summaryDimensions` |
| `pev_get_journal` | `[已实现]` | 只读 | 查询本地 L1 事务日志 |
| `pev_audit_changes` | `[v0.2 已实现]` | 事后审查 | 范围外写入、manifest/lockfile、测试删减、类型逃逸及分级 `skill_sync_suggested` |
| `pev_get_feature_context` | `[v0.2 已实现]` | 只读 | 按当前选区或显式 `file`/`route`/`components` 路由 `.agent/skill/` 与关联 `invariants`；`realpath` 防逃逸，单文件 `<= 16 KiB`、单次最多 `5` 份、总量 `<= 48 KiB` |
| `pev_begin_external_verify` | `[v0.2 已实现]` | 轻量观测会话 | 记录外部 Agent 关注文件集与页面改前基线，返回 `verificationId`；**零写盘、零命令执行**，内存 TTL 10 分钟、上限 64 条 |
| `pev_ingest_check_report` | `[v0.2 已实现]` | 只读证据摄取（Opt-in B） | 消费 Vitest JSON / 结构化测试结果与 OpenAPI 3.x 兼容比对，强制核对 `worktreeRoot` 与实时磁盘 SHA-256；受 `modes.contractAndTestEvidence` 门禁控制，**零写盘、零 Shell 执行** |

---

## 6. Vue 3 基础静态快通道架构（`@pev/adapter-vue`，`[v0.2 已实现]`）

1. **严格限定基础静态子集（不无限制扩张语法）**：
   - `replace_class_token`：仅限静态 `class="..."` 属性字面量（与动态 `:class` 共存时仅在静态 token 唯一且不触及动态表达式时允许，否则诚实降级）；
   - `replace_style_property`：仅限静态 `style="..."` 内联属性字面量（不触碰 `:style` 与 `<style scoped>`）；
   - `replace_text`：仅限不含 Mustache `{{ ... }}` 的纯静态文本节点（转义 `< > &` 并防止意外拼出 `{{`）。
2. **SFC 全局 UTF-16 坐标映射**：`<template>` AST 偏移必须严格加上 `descriptor.template.loc.start.offset`，核对 `sfcSource.slice(start, end) === expectedText` 后交由 `@pev/core` `MagicString` 局部替换。
3. **写后 SFC 语法校验（`createVueSyntaxValidator`）**：实现 `SyntaxValidatorPort`，写盘前对完整 `.vue` 源码跑 `@vue/compiler-sfc` `parse` + `compileTemplate`，零解析错误才允许提交。
4. **零警告纪律与事务复用**：继续仅插桩原生 HTML 标签（零多根/`inheritAttrs: false` 警告），完全复用 `observedInstances > 1` 二次确认、`ResponsiveIntent` 与 L1 撤销。

---

## 7. v0.2 纵深安全增量约束（必选负向测试）

除完整继承 v0.1 安全防线外，v0.2 新增 4 项强制安全闸门：

1. **符号链接逃逸防御（词法 + `realpath` 双重 containment）**：读取 `feature-map.json` 与任何 Skill 文件前必须验证 `realpath` 严格位于 `realpath(projectRoot)` 与 `realpath(skillDir)` 之内。
2. **上下文响应配额上限**：`pev_get_feature_context` 硬性限制返回份数（`<= 5`）、单文件字节（`<= 16 KiB`）、总字节（`<= 48 KiB`），超限截断并报告 `truncated` / `omittedCount`。
3. **提示词注入隔离卫生**：MCP 返回固定标注 `trustLevel: "repo_advisory"` 与双层真相提示，防止仓库内恶意文本伪装成系统指令绕过安全边界。
4. **浏览器通道最小暴露**：Vite 中间件继续阻断 `/__pev/mcp*`（`404 MCP_NOT_EXPOSED`）；Overlay 仅展示命中 Skill 的路径/标题/不变量 ID 元信息，默认不把 Skill 正文暴露给页面脚本。

---

## 8. 对照基准任务与维护成本核对（Gate 4 量化依据）

为避免“功能看着很全、实际维护映射比省下的探索时间更贵”，v0.2 建立对照基准：在同一个小型全栈示例（`React + Vite + Fastify + OpenAPI + Vitest`）上，使用相同模型与 Coding Agent 配置，对比**关闭 PEV** 与 **开启 PEV** 的实测表现：

- **对照任务集**：
  1. 定向修改组件样式/文案（验证前端快通道零 Token 优势是否保持）；
  2. 修改共享 `.map()` 列表项并故意触发并发保存无关文件（验证 HMR `expectedFiles` 归属与共享源码确认）；
  3. 跨层小改动：给订单新增字段并贯通前端、接口类型与回归测试；
  4. 修复违反业务不变量的 Bug（如重复扣库存，验证“浏览器正常但幂等测试失败”不会被误判为通过）。
- **必须同时度量的 2 组指标**：
  - **效率与质量指标**：首次定位正确率、任务一次通过率、输入 Token、工具调用次数、**错误验收通过率**（不应报通过却报通过）；
  - **总拥有成本指标（关键）**：**开发者首次配置 PEV + 持续维护 `.agent/skill/` 与 `feature-map.json` 的人工时间**。只有当收益显著大于维护成本时，才进入 v0.3+ 扩大全栈覆盖。

---

## 9. v0.3+ 面向用户的全栈扩展可选项（Opt-in Modes）与选项说明页规范

> **配套面向用户文档**：完整优缺点说明页已沉淀于 [docs/optional-modes-guide.md](optional-modes-guide.md)。

> **产品原则**：将“无浏览器纯后端模式、跨层契约/测试汇总、后端运行时/OpenTelemetry 观测”作为**后期面向用户的可选项（默认全部关闭）**，不强加给只想用轻量前端编辑层的用户，并在 CLI/文档/配置向导中提供透明的**选项说明页**，如实告知每一项的优缺点、维护成本与不建议开启的场景。

### 9.1 渐进式模式分层（默认只启用 Core Mode）

| 模式（配置开关草案） | 默认状态 | 依赖前提 | 核心能力 |
|---|---|---|---|
| **Core Mode（默认）** | **默认开启** | Vite + React / Vue 3 | 页内指向定位、静态快通道局部编辑、L1 撤销、8 态+HMR 归属验证、Crash Rescue、基础只读 MCP |
| **Opt-in A：无浏览器静态上下文模式**（`modes.headlessContext`） | 默认关闭（v0.3+） | 存在 `.agent/skill/` 与 `feature-map.json` | 无需打开浏览器或前端工程，纯后端/全栈仓库也可通过只读 CLI / MCP 查询功能上下文、不变量与影响范围 |
| **Opt-in B：标准测试与契约证据模式**（`modes.contractAndTestEvidence`） | 默认关闭（v0.3+） | 项目已有 OpenAPI / Vitest / Pytest JSON 报告 | 将既有测试报告、OpenAPI 契约差异与业务不变量按当前变更哈希归属汇总为多维验收视图（PEV 不自造测试执行器） |
| **Opt-in C：全栈运行时观测模式**（`modes.backendRuntimeObservability`） | 默认关闭（v0.3+） | 宿主后端支持标准 OpenTelemetry 导出或显式开发期中间件 | 关联本地 HTTP 请求、后端异常堆栈、源码版本与前端操作，提供跨前后端故障定位证据 |

### 9.2 面向用户的「选项说明页」诚实披露模板（后期随配置界面 / `pev init` / 文档同步交付）

在用户开启任何 Opt-in 模式前，说明页**必须**按统一卡片诚实展示优缺点与劝退条件，禁止单向营销：

| 可选项 | ✅ 开启后的优点 | ⚠️ 缺点与额外成本 | 🚫 明确不建议开启的场景 |
|---|---|---|---|
| **Opt-in A：无浏览器静态上下文模式** | 1. 维护纯后端 API 或大型 Monorepo 时，无需起浏览器即可复用 `.agent/skill/` 路由与不变量提醒；<br>2. 零运行时侵入、无性能损耗。 | 1. 需要团队维护 `.agent/skill/` 与最小 `feature-map.json`（若长期不维护会退化为过时噪音）；<br>2. 在纯后端场景下，现代 Coding Agent 本身已具备 `rg`/LSP 检索能力，小型项目收益可能不明显。 | 单人短期原型、代码量极小（< 20 文件）或团队不愿维护仓内 Skill 文档的项目。 |
| **Opt-in B：标准测试与契约证据模式** | 1. 解决“页面热更新没报错，但核心业务不变量/接口契约已破坏”的盲区；<br>2. 直接复用现有 Vitest/Pytest/OpenAPI 报告，不绑死框架。 | 1. 需要规范测试报告输出路径与不变量关联映射；<br>2. **没有可执行测试覆盖的不变量仍需人工验证**，不会自动证明业务逻辑正确。 | 尚无自动化测试套件或接口无契约约束的早期探索项目。 |
| **Opt-in C：全栈运行时观测模式** | 1. 一次前端点击报错可直接串联 HTTP 请求、后端异常与对应源码版本，减少 Agent 反复翻终端日志；<br>2. 能识别“旧版本后端进程未重启”导致的伪证据。 | 1. **接入复杂度显著上升**：需要在本地开发后端接入 OTel/中间件并做敏感字段脱敏配置；<br>2. **Worktree 并行限制**：Git Worktree 只能隔离源码，**不能自动隔离数据库、Redis、端口与消息队列**，多 Agent 并行仍需用户自备隔离运行环境；<br>3. 增加本地内存与进程维护负担。 | 纯前端项目、仅需轻量样式/文案微调、对开发期零侵入有严格要求、或无法改造本地后端启动链路的团队。 |

---

## 10. 6 周分阶段实施计划与开工前技术探针

### 10.1 6 周交付路线

| 周次 | 核心交付 | 退出标准与必跑验证 |
|---|---|---|
| **第 1 周** | 工程记忆底座落地（`[已实现]`：`AGENTS.md` + `.agent/skill/` + 分级 `feature-map.json` + `check-memory-sync.mjs` + HMR `expectedFiles` 归属修复）+ `@pev/protocol` v0.2 增量类型（`[v0.2 规划中]`） | `pnpm memory:check`、`pnpm build`、`pnpm typecheck`、`pnpm test` 全绿；v0.1 全部契约零破坏 |
| **第 2 周** | `@pev/adapter-vue` 基础静态快通道（静态 `class` / `style` / 纯文本）+ `createVueSyntaxValidator` + Vue 示例探针 | **通过 Gate 1**：Vue 3 `Point → Plan → Apply → Verify → L1 Undo` 闭环全绿；CJK/Emoji/CRLF 与多 `<script>`/`<style>` 块零错位、零运行时警告 |
| **第 3 周** | React 显式白名单静态 `clsx`/`twMerge`（控制语法扩张边界）；Overlay 审阅抽屉适配多框架与 Skill/不变量元信息展示 | 未入白名单 `cn()` / `cva` 仍诚实降级；`dist/boot.js` 零 `node:` 引用；生产零残留扫描全绿 |
| **第 4 周** | Daemon `ContextRouter` + `pev_get_feature_context`（MCP 只读）+ `write_audit` 分级 `skill_sync_suggested` | **通过 Gate 2**：路径穿越、符号链接逃逸、超限截断、Worktree 动态路径负向测试全部通过；`@pev/core` 零新增外部依赖 |
| **第 5 周** | `pev_begin_external_verify` + 外部 Agent 多维证据汇总与变更归属验证闭环 | **通过 Gate 3**：无关 HMR 噪声、旧版本证据、多标签、整页刷新均返回诚实状态；不吞编译错误、不误报 `checks_passed` |
| **第 6 周** | L3 Worktree 相对路径联调、第 8 节对照基准实验（含人工维护成本核对）、安全负向总回归与 v0.2 发布；基于实测数据锁定 v0.3+ Opt-in 模式排期与选项说明页 | **通过 Gate 4**：全工作区干净构建与测试全绿；`pnpm memory:sync --strict` 通过 |

### 10.2 开工前必须跑通的 3 个技术探针

1. **Vue 3 SFC 偏移与 `<script setup>` 隔离探针**：在包含 CRLF、CJK、Emoji、`<script setup lang="ts">`、`<style scoped>`、多根节点与 `v-for` 的 `.vue` 夹具上验证 `MagicString` 替换后目标外字节 0 变化，且写后 `@vue/compiler-sfc` 编译通过。
2. **`.agent/skill` 符号链接 + Git Worktree 探针**：在真实 `git worktree add` 隔离目录中构造指向仓库外文件的符号链接，验证 `ContextRouter` 与 `check-memory-sync.mjs` 均正确拒绝越界读取，同时正常解析 Worktree 内的相对 Skill 路径与不变量清单。
3. **外部 Agent 改码与并发 HMR 噪声归属探针**：模拟外部进程修改目标组件同时 IDE 保存无关文件，验证 `pev_begin_external_verify` → `pev_get_verification` 能严格过滤无关 HMR、准确区分 `regression_detected`、`checks_passed` 与 `inconclusive`。
