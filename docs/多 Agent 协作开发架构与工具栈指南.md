# 多 Agent 协作开发架构与工具栈指南

> **文档定位**：面向中小型项目与存量代码库维护的多 Agent 软件工程实践架构参考。
> **核心理念**：确定性编排 + 结构化记忆契约（Feature Skill）+ 视觉与运行时工具闭环。
> **关键词**：`Multi-Agent` `SOP` `Memory Bank` `Feature Skill` `Onlook` `MCP`

---

## 1. 架构演进：把“人类岗位”重构为“AI 协作节点”

直接按人类公司的组织架构（如 7 个岗位依次串行）搭建多 Agent 工作流，在实战中极易踩中四个工程深坑：
1. **传话筒效应**：串行环节过长，上下文信息衰减与幻觉层层放大。
2. **工具过度拟人化**：将简单的检索/脚本能力包装成独立对话角色，导致 Token 消耗与延迟指数级上升。
3. **“客套式”验收失效**：纯靠大模型“肉眼读代码”容易放行隐患，缺乏编译与测试的确定性验证。
4. **存量维护极难**：从 0 到 1 生成 Demo 容易，但后续维护需要精准定位存量代码、防止回归 Bug，不能靠简单加一个“维护 Agent”解决。

### 1.1 角色精简与重构对照表

| 传统人类岗位设想 | 实战痛点 | 推荐的实用 AI 协作节点形态 |
| :--- | :--- | :--- |
| **项目查询师** | 独立成角色太重，易产出泛泛的调研报告 | **前置工具节点**：规划阶段直接触发联网/GitHub 检索，输出竞品优缺点与可复用开源库清单 |
| **方案设计师 + 首席架构师** | LLM 语境下职责高度重叠，拆分易产生口径冲突 | **规划与架构节点**：强制产出结构化契约（PRD、数据库 Schema、OpenAPI 接口文档、目录结构） |
| **项目主管（排期/分派）** | 自然语言管人效率低、易陷入死循环 | **确定性编排器（状态机 / DAG）**：用代码控制任务流转，拆解可并行/有依赖的子任务单 |
| **前后端工程师** | 缺乏统一契约时极易对不上字段 | **隔离的 Coding Agent（配沙盒环境）**：基于同一份 OpenAPI/类型定义并行编码，自带终端、Linter 与编译器权限 |
| **项目主管验收** | 纯大模型审代码存在盲区 | **自动化测试门禁 + Review Agent**：先跑单测/构建/E2E 测试，全绿后再由 Review Agent 审规范；不通过则自动打回 |
| **后续维护** | 常驻对话形态无法跟进长期演进 | **事件触发式工作流**：接入 Issue 或报错日志，触发“复现测试 → 定位修复 → 回归测试 → 提 PR”闭环 |

### 1.2 落地的 3 条工程铁律

1. **产物交接替代聊天交接**：禁止多 Agent 群聊式沟通。节点间只传递严格格式化的文件（Markdown 规范、JSON 任务单、TypeScript 类型声明、Git Diff），下一节点按需读取最小必要上下文。
2. **宏观写死，微观自治**：主流程用状态机/DAG 写死（调研 → 架构 → 编码 → 测试 → 合并），仅在微观编码与修 Bug 环节允许 Agent 在限定重试次数（如 3–5 次）内自主循环修复，超限即抛出给人工。
3. **保留两个核心人工卡点（Human-in-the-Loop）**：在 **架构与接口契约确认后** 和 **最终代码合并前** 引入人工审批，以极低的人工成本避免大规模无效返工。

---

## 2. 长期维护核心：防腐化的三层公共记忆区（Feature Skill）

后续维护的最大难点在于**上下文断层**，而单纯靠“开发摘要”又会面临三大风险：**记忆腐化（代码改了但摘要没更新）**、**记错重点（记了一堆代码里已有的 What，丢了设计意图 Why）**、以及**跨模块排障时的路由难题**。

### 2.1 公共记忆区三层架构

| 层级 | 存放内容 | 加载时机 | 核心定位 |
| :--- | :--- | :--- | :--- |
| **L1 全局索引层** | 技术栈、目录规范、核心链路图、**所有 Feature Skill 的简短目录表** | 每次任务**常驻加载**（极简篇幅） | 项目“地图”，负责指导 Agent 去哪找代码及按需加载哪几份 Skill |
| **L2 功能 Skill 层** | 单个模块的**业务边界、设计决策（Why）、绝对禁忌、踩坑记录（Gotchas）、回归命令** | 根据报错或需求**按需加载 1–3 份** | 还原代码里看不出的隐性上下文，防止改出回归 Bug |
| **L3 代码真相层** | 真实源码、AST 符号依赖图、Git 提交历史 | **不存记忆区**，通过工具实时读取 | 最终真相源，具体实现细节一律以当前代码为准 |

### 2.2 标准 Feature Skill 模板（`.ai/skills/<feature>.md`）

开发 Agent 完工时，强制按高密度模板沉淀记忆（控制在几百 Token 内）：

```markdown
# Feature Skill: 订单超时自动取消
- **覆盖路径**: `src/orders/timeout/`, `src/workers/cancel_job.py`
- **关联 Skill**: `inventory-lock.md`（释放库存）, `payment-webhook.md`（并发回调）

## 1. 核心设计决策与约束（Why & Invariants）
- **为什么不用定时扫表**：订单量大时锁表严重，改用 Redis 延迟队列触发，兜底任务每 10 分钟扫一次补偿。
- **绝对禁忌**：取消订单前必须先查支付网关最终态，不能只信本地 `status=PENDING`（防止支付回调延迟导致已付款订单被误删）。

## 2. 常见踩坑记录（Gotchas）
- [2026-04] 遇到过库存重复回滚：原因是对同一订单触发了两次取消事件，现已通过 `cancel_idempotency_key` 幂等锁解决，修改状态机时勿破坏此校验。

## 3. 验收与回归验证命令
- 单元测试：`pytest tests/orders/test_timeout.py`
- 必测边界：模拟“取消任务触发瞬间收到支付成功回调”的并发用例。
```

### 2.3 防止记忆腐化的 3 项硬机制

* **与代码同仓（Git 原生管理）**：Skill 文件直接存放在仓库 `.ai/skills/` 目录下，随 Git 分支切换、合并与回滚天然同步，杜绝外部向量库与代码版本脱节。
* **PR 合并前强制 `Memory-Sync` 门禁**：测试通过、准备合并前，由轻量级节点读取本次 `git diff` 与对应 Skill，自动检查是否推翻旧约束、是否需要追加新踩的坑，同步更新后才允许合并。
* **代码优先级高于记忆**：在维护 Agent 的系统提示词中写死规则——当 Skill 描述与实时源码冲突时，一律以源码为准，并在任务结束时顺手修正该 Skill。

---

## 3. 交互升级：Onlook 与 Feature Skill 的自动联动

新版 Onlook 采用 **Local-First + 自带底层 Agent（Claude Code / Codex）+ MCP** 架构，在本地用独立 `git worktree` 运行项目。基于此链路，可按成本分三档实现“画布点选功能入口 → 自动加载对应 Skill”：

| 结合方案 | 实现原理 | 跨前后端能力 | 改造成本 | 适用阶段 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 路径作用域规则** | 利用 Claude Code 的 `.claude/rules/`（配置 `paths:`）或子目录 `CLAUDE.md`，触达组件路径即懒加载 | 弱（单目录触发） | **零代码** | 快速验证体感 |
| **B. 路由表 + Hook / MCP（推荐）** | 维护 `.ai/feature-map.json`（或组件打 `data-feature` 属性），用 `UserPromptSubmit` Hook 或本地 MCP 强制注入 | **强**（点前端按钮可同时拉起后端 Skill） | **低**（几十行脚本或轻量 MCP） | 正式日常维护 |
| **C. Fork Onlook 定制 UI** | 基于 Apache 2.0 源码改造，画布选中元素时侧边栏直接可视化展示并勾选命中的 Skill | **极强** | **高**（需维护分支） | 团队专用平台 |

### 路由映射表示例（`.ai/feature-map.json`）

```json
{
  "src/features/checkout/PayButton.tsx": [
    ".ai/skills/checkout-ui.md",
    ".ai/skills/payment-webhook.md",
    ".ai/skills/inventory-lock.md"
  ],
  "/orders/refund": [
    ".ai/skills/refund-flow.md"
  ]
}
```

### 落地避坑要点
1. **兼容 Git Worktree 动态路径**：Onlook 会为任务创建独立的 `git worktree`，Hook 脚本或 MCP 必须基于当前会话的工作目录变量（如 `$CLAUDE_PROJECT_DIR`）读取 `.ai/skills/`，严禁写死原仓库绝对路径。
2. **前后端分仓（Multi-repo）处理**：Monorepo 下按路径映射非常丝滑；若前后端分仓，建议将公共记忆区封装为统一的本地 MCP 服务，供 Onlook 里的前端 Agent 跨仓联查后端 Skill。

---

## 4. 开源生态盘点与选型参考

无需从零造轮子，当前开源生态已覆盖上述架构的各个环节：

### 4.1 多角色 SOP 与记忆工作流框架
* **BMAD-METHOD**：最贴合“全岗位分工 + Skill 交接”设想，内置 Analyst、PM、Architect、PO/SM、Dev、QA 角色 Skill，支持存量项目维护与确定性自动化循环（`BMad Loop`）。
* **GitHub Spec Kit**：GitHub 官方开源的规格驱动（SDD）工具包，收敛为“项目宪法 → 需求规格 → 设计 → 任务拆解”，自带 Bug 修复与需求评估扩展，偏严谨工程落地。
* **MetaGPT**：经典“AI 软件公司”框架（`Code = SOP(Team)`），适合从 0 到 1 原型生成与架构参考。
* **skill-memory-bank**：将 Memory Bank 做成 `spec → work → verify → done` 的 Skill 流水线，调研/Review/验收节点自动更新记忆，支持按角色分配不同档次模型。
* **claude-code-spec-workflow**：以常驻 Steering Documents 为共享记忆底座，明确区分新功能线与 Bug 维护线。
* **Ruflo（原 claude-flow）**：偏重型的多 Agent 蜂群编排平台，集成自适应记忆层、向量 RAG 与多 Agent 协同控制台。

### 4.2 底层记忆基础设施（自研编排时可复用）
* **Graphiti**：带时间维度的知识图谱记忆库，原生擅长区分旧决策与最新事实，从底层缓解记忆过期。
* **Cognee**：将代码、文档与对话转为“向量 + 图谱”混合记忆，擅长跨模块依赖检索。
* **Mem0 / OpenMemory**：开箱即用的跨会话、跨工具（如 Claude Code 与 Codex 之间）记忆迁移层。

### 4.3 视觉“指哪改哪”（Onlook 的轻量平替/互补）
* **Agentation**：在本地运行网页上直接点选元素打批注，自动打包 CSS 选择器、源码路径与 React 组件树；支持 **MCP 双向实时问答** 与 **Layout Mode 拖拽示意排版**。
* **React Grab**：开发模式下快捷键点选元素，直接通过 React Fiber 树提取精确文件路径、行号与调用栈，大幅消灭前端 `grep` 找组件的耗时。
* **Stagewise**：一条命令即可向任意本地 Web 页面注入前端 Agent 工具栏，不绑死 React。

### 4.4 语义检索、实时文档与自动验收（MCP 生态）
* **Serena MCP**：提供 IDE 级别的**符号级（Symbol-level）语义检索与精准编辑**，补齐 L3 代码定位短板。
* **Context7 MCP**：按需实时拉取对应版本的最新官方文档与代码示例，消灭模型写过期 API 的问题。
* **Beads**：面向 Coding Agent 的长周期持久记忆系统（CLI + MCP）。
* **Playwright MCP / Chrome DevTools MCP**：官方浏览器调试与 E2E 自动化 MCP，让 Agent 具备“改代码 → 实机验证 → 读报错自修”的闭环能力。

### 4.5 多 Agent 并行工作台（Git Worktree 隔离）
* **Nimbalyst**：将可视化规划（原型草图、Excalidraw、数据模型）、会话看板、Git Worktree 并行隔离与 Diff 追踪整合为一体。
* **Conductor / Paradev（原 Superset）/ Orca / Emdash**：主打极速并行调度，每个任务自动开独立 Worktree 跑 CLI Agent，统一查看 Diff、CI 与合并 PR。
* **Vibe Kanban**：开源任务看板形态（待办 → Agent 执行 → 人工验收），适合卡片式节奏管理。

---

## 5. 黄金精简工具栈与渐进式落地路线

为避免工具过多导致上下文污染，实战推荐采用 **4 件套黄金组合**：
1. **视觉指路**：`Agentation`（或 `Onlook`）
2. **语义与文档**：`Serena MCP` + `Context7 MCP`
3. **自动验收**：`Playwright MCP`（或 `Chrome DevTools MCP`）
4. **并行调度**：`Paradev` / `Orca` / `Nimbalyst` 任选其一

### 三步渐进落地计划
* **Phase 1（跑通底座）**：先在真实小需求中试用 `BMAD-METHOD` 或 `GitHub Spec Kit`，走完“规划 → 编码 → 修 Bug”闭环，裁剪冗余模板，定型自己的 `.ai/skills/` 格式。
* **Phase 2（挂载工具栈）**：接入上述 4 件套黄金组合，实现“点选界面 → 精准改码 → 浏览器自动验证”的顺滑单兵体验。
* **Phase 3（固化记忆闭环）**：引入 `.ai/feature-map.json` + `UserPromptSubmit` Hook（自动注入跨前后端 Skill）以及 PR 合并前的 `Memory-Sync` 检查，将项目记忆沉淀为长期复利的工程资产。