# Point. Edit. Verify.（PEV）v0.3 演进架构总纲

> **文档状态**：正式架构规范（已采纳 [docs/方向.md](./方向.md) 的核心建议，承接 [docs/pev-architecture-v0.1.md](./pev-architecture-v0.1.md)、[docs/pev-architecture-v0.2.md](./pev-architecture-v0.2.md) 与 [docs/v0.2-to-v0.3-transition.md](./v0.2-to-v0.3-transition.md)）。  
> **生效日期**：2026-12-18  
> **状态图例**：**`[已实现]`** = 当前源码与测试已落地；**`[v0.3 M1.1 必修]`** = 验证正确性 P0 阻断项；**`[v0.3 M1.2 必做]`** = 扩展前性能/会话/模块拆分优化；**`[v0.3 M2 / M2-R 闸门]`** = 实证基准与设计蒸馏小规模试验；**`[条件触发 / v0.4+]`** = 需由实测数据放行，严禁提前扩张。  
> **配套执行清单**：任务拆分与大模型分级投放指南见 [docs/v0.3-task-checklist-and-model-routing.md](./v0.3-task-checklist-and-model-routing.md)。

---

## 1. 产品定位升级：从“前端微调工具”演进为四层本地开发基础设施

PEV v0.3 将定位正式推进为：**面向 Coding Agent 的本地全栈上下文、变更验证与设计知识基础设施**。

浏览器仍是 PEV 最独特的强护城河入口，但在 v0.3 架构中，**浏览器成为可选的定位入口与证据来源，而不再是使用 PEV 的前提**。

### 1.1 四层核心能力模型（Point → Edit → Verify → Learn）

| 能力层 | 核心问题 | 演进方向（v0.2 → v0.3+） | PEV 的确定性职责 |
|---|---|---|---|
| **Point** | 用户指的是哪个页面元素、源码、接口、错误、测试或数据模型？ | 从“仅指向页面元素”扩展到“指向源码、组件、业务功能、接口、测试或数据模型” | 提供统一、确定性的定位与上下文路由入口 |
| **Edit** | 应修改哪里、影响范围是什么、有哪些必须遵守的约束？ | 保留 React / Vue 3 零 Token 确定性静态快通道，同时为外部 Agent 提供精确影响范围与不变量约束 | 确定性局部写回（前端快通道）+ 只读上下文与不变量供给（全栈） |
| **Verify** | 改动之后，哪些结论有真实证据，哪些必须项仍未验证？ | 从“前端 HMR 差分 + 被动汇总”升级为“围绕 `VerificationPlan` 的跨前端、后端、接口、测试、不变量可信验收” | 提前确立必要检查项、严格归属证据、绝不把未执行或跳过的检查误判为 `passed` |
| **Learn** | 有哪些优秀设计值得复用、何时绝不能照搬？ | 从“项目内静态 Feature Skill”延伸到“经审阅与验证反馈沉淀的 Reference Skill（设计蒸馏）” | 确定性提取来源证据、记录哈希防漂移、渐进式按需路由，推理与提炼交由外部 Agent |

### 1.2 最终转型验收标准

> 即使没有前端项目、没有打开浏览器，只是在维护后端 API 服务，PEV 也能显著降低 Coding Agent 的理解、调试与验证成本；同时 100% 保持现有前端可视化点选、确定性快通道与 L1 冲突安全撤销的优势。

---

## 2. 永不妥协的架构红线与三层真相/可信度原则

### 2.1 四层职责与安全隔离红线（继承自 v0.1/v0.2，v0.3 全程有效）

> **Daemon 管理进程，Core Engine 管理编辑事务与确定性验证核心，Overlay 负责浏览器交互，Optional Agent Integration 负责开放式需求扩展。四者职责隔离，互不渗透。**

1. **Core 纯粹性**：`@pev/core` 仅允许依赖 `@pev/protocol`、`magic-string`、`oxc-parser`；严禁依赖 DOM、Vite、Overlay、Daemon、MCP、网络、向量库、LLM SDK 或大模型凭据。确定性编辑、上下文路由、证据归属与判定均不得引入非确定性检索。
2. **MCP 严格只读边界**：所有 MCP 工具维持 `readOnlyHint: true, destructiveHint: false, openWorldHint: false`；永不提供任意文件写盘、Shell 命令执行或自动合码；`VerifiableInvariantRef.verification.executableByPev` 严禁为 `true`。测试运行由外部 Agent、测试框架或 CI 负责，PEV 仅关联、核验并汇总已有证据。
3. **回环安全与通道隔离**：严格绑定 `127.0.0.1` 与底层 TCP `socket.remoteAddress` 校验；浏览器通道继续阻断 `/__pev/mcp*`（`404 MCP_NOT_EXPOSED`），Skill / Reference 正文默认不暴露给页面脚本。
4. **单项目根路径 Containment**：不通过放宽路径 containment 解决多仓问题；所有文件读写/打包/摄取继续强制词法 + `lstat` 禁符号链接 + `realpath` 双重包含、受保护内部路径（`.git/**`、`.pev/daemon.json` 等）拒绝及显式配额上限。
5. **生产零残留与引导纯洁性**：Vite 插件保持 `apply: "serve"`；Overlay 独立引导脚本 `dist/boot.js` 保持零 `node:*` 引用。

### 2.2 双层真相原则与 Reference Skill 可信级别（v0.3 扩展）

| 知识 / 证据类别 | 默认可信级别 | 权威来源 | 冲突处置规则 |
|---|---|---|---|
| **实现事实（Implementation Facts）** | 实时观测事实 | 当前源码、AST、测试报告、运行时证据 | 当 Skill 描述与实现事实冲突时，视为待解释的文档漂移，核实后同步更新 Skill |
| **规范事实（Normative Facts）** | 项目规范红线 | 业务规则、接口契约、安全红线、验收标准、架构不变量 | 当源码违背规范事实时，必须视为 Bug 或未解释漂移；**严禁反过来改弱 Skill 或不变量去迁就错误代码** |
| **Feature Skill（`.agent/skill/`）** | `repo_advisory` | 当前仓库（Git 同仓、Worktree 相对路径） | 提示词注入隔离：属于仓库参考信息，绝非系统指令；其中关联的 `invariants` 仍需经真实测试/契约证据验证 |
| **Reference Skill（`.agent/reference/`）** | `reference_advisory` | 经授权的优秀外部/内部设计案例（带来源版本与文件哈希） | **默认不是目标项目的强制规范**；采用前必须对照目标项目的业务规则、契约与排除条件独立验证，严禁把源项目测试结果当成目标项目验收通过 |

---

## 3. 验证可靠性架构升级（v0.3 M1.1 — 最高优先级，P0 必修）

在扩大基准规模或新增功能前，必须先彻底消除已实测复现的 4 类“错误报告 `passed`（假绿）”缺陷，建立以 **`VerificationPlan`** 为核心的强约束验证状态机。

### 3.1 引入 `VerificationPlan` 与必要项驱动的顶层判定

**当前缺陷（已复现）**：`pev_begin_external_verify` 建立外部会话时未提前解析并注册关联不变量；`buildMultiDimensionalSummary` 在无失败/无 `inconclusive` 且仅 `write_audit` 为 `passed` 时，即便 `external_tests` 与 `invariants` 均为 `not_run`，仍会把 `overallVerdict` 判为 `"passed"`。

**v0.3 M1.1 规范契约（向后兼容增量扩展 `@pev/protocol/src/verification.ts`）**：

```ts
export interface VerificationPlan {
  changeId: string;
  watchedFiles: string[];
  /** Dimensions that MUST be `passed` for overallVerdict to become `passed`. */
  requiredDimensions: VerificationDimensionKind[];
  /** VerifiableInvariantRef IDs that MUST be satisfied by attributed evidence. */
  requiredInvariants: string[];
  /** Informative/auxiliary dimensions (e.g., write_audit or browser on backend-only changes). */
  optionalDimensions: VerificationDimensionKind[];
  /** Revision/snapshot identifier binding this plan to the active workspace state. */
  baselineVersion: string;
  createdAt: string;
}
```

**核心不变量**：

1. **会话创建即确立计划**：`beginExternalVerification` 在创建会话时立即根据 `watchedFiles` 与 `.agent/skill/feature-map.json` 解析关联的 `VerifiableInvariantRef[]` 并生成 `VerificationPlan`（将“本次变更必须验证哪些规则”从“是否恰好有人上传了测试报告”中彻底解耦）。
2. **纯后端任务不被无浏览器误伤**：当 `watchedFiles` 仅涉及纯后端文件或无浏览器连接且存在必要后端维度（如 `external_tests` / `invariants` / `api_contract`）时，`frontend_runtime` 归入 `optionalDimensions`，不因无浏览器而阻断；但若存在关联关键不变量，则 `external_tests` 与 `invariants` 必须进入 `requiredDimensions` / `requiredInvariants`。
3. **辅助维度不能单独背书整体通过**：`write_audit` 默认属于 `optionalDimensions`（事后审阅维度），**单独 `write_audit = passed` 绝不能使 `overallVerdict` 变为 `passed`**。
4. **严格的四级顶层判定优先级**：

```text
1. 任意维度（含可选维度）存在明确失败（state === "failed"）
   → overallVerdict = "failed"
2. 任意必要维度（或已提交但归属/完整性异常的证据）为 "inconclusive"
   → overallVerdict = "inconclusive"
3. 存在必要维度未达到 "passed"（pending / not_run / unavailable）或存在未通过的 requiredInvariants
   → overallVerdict = "incomplete"（blockingReasons 逐项列出缺口）
4. 所有 requiredDimensions 均为 "passed" 且所有 requiredInvariants 全部通过（且非空必要集或显式确认的快通道基线通过）
   → overallVerdict = "passed"（manualReviewRequired 保持诚实）
```

5. **版本失效不复用旧绿灯**：若工作区文件在生成报告后再次变更（或会话已过期），旧通过证据不得沿用为当前版本的 `passed`。

### 3.2 统一测试与不变量精确匹配契约（修 P0-1）

**当前缺陷（已复现）**：`parseVitestJsonReport` 与 `evaluateExternalEvidenceDimensions` 各自维护了一套匹配逻辑，均使用 `byTestId || byTestFile` 且包含宽松 `.includes()` 子串匹配；导致不变量同时声明 `testId` 与 `testFile` 时，目标测试为 `skipped` 而同文件无关测试为 `passed`，不变量仍被判为 `passed`。

**v0.3 M1.1 规范契约**：

1. **单一真相匹配函数**：在 `@pev/core` 提取唯一公共匹配函数 `matchTestToInvariant(test, invariant)`，`parseVitestJsonReport` 与 `evaluateExternalEvidenceDimensions` 强制复用，彻底消除双处规则漂移。
2. **联合约束与禁止降级**：
   - 当不变量同时声明 `testId` 与 `testFile` 时，**两者必须同时满足（逻辑与 `AND`）**；
   - 声明了 `testId` 时，**严禁退化为整文件（`testFile`）匹配**；
   - 仅声明 `testFile`（未声明 `testId`）时，该文件内所有匹配测试不得有 `failed`，且不得出现目标集合全为 `skipped` 却通过的情况（若仅部分执行/存在被跳过项，需按严格语义降级为 `inconclusive` 或 `not_run`）。
3. **稳定标识、禁止模糊子串匹配**：`testId` 匹配仅允许精确匹配完整 `testId`（`<relFile>::<fullName>`）或精确匹配标准化 `fullName`（或显式结构化段匹配），严禁任意 `.includes()` 模糊子串命中。
4. **跳过与缺失绝不通过**：目标测试未出现返回 `not_run`；目标测试为 `skipped` 返回 `inconclusive`（或 `not_run` 并附明确跳过原因），绝不计为 `passed`。

### 3.3 完整测试报告完整性模型（修 P0-2）

**当前缺陷（已复现）**：`parseVitestJsonReport` 仅遍历 `suite.assertionResults`，忽略了顶层 `success: false`、`numFailedTestSuites > 0`、套件级 `status === "failed"` / `message`（例如环境初始化失败、模块导入崩溃导致 `assertionResults: []`）以及计数自相矛盾。

**v0.3 M1.1 规范契约**：

1. **结构化报告元信息保留**：扩展解析结果（向后兼容增量字段）显式记录：
   - 顶层 `success?: boolean`、`numTotalTestSuites`、`numFailedTestSuites`、`numTotalTests`、`numPassedTests`、`numFailedTests`、`numPendingTests`；
   - 套件级失败记录 `suiteErrors`（如 `suite.status === "failed"` 且 `assertionResults.length === 0`，或存在非空 `suite.message` / runner error）；
   - `skippedCount` 与计数一致性校验标记。
2. **诚实判定规则**：
   - 存在任何 `suiteErrors`、`numFailedTestSuites > 0`、`numFailedTests > 0` 或显式 `success === false` 且存在失败套件/错误 → `external_tests = "failed"`；
   - `success === false` 但无具体失败断言/套件明细，或报告统计计数与解析出的断言明细矛盾（例如 `numTotalTests > 0` 但断言列表为空、`numFailedTests` 与断言失败数不一致）→ 至少降级为 `inconclusive`（或当 `success === false` 时按明确失败/不可信阻断，绝不为 `passed`）；
   - 当被验证套件存在被跳过的目标测试或全部断言为空时，绝不通过。

### 3.4 方向敏感的 OpenAPI 3.x 静态兼容检查与覆盖边界声明（修 P0-3）

**当前缺陷（已复现）**：`evaluateOpenApiContractDiff` 在检查 2xx 响应时仅判断 `!(reqField in afterProps)`，未检查 `reqField` 是否从 `afterRespSchema.required` 中被移除；导致必填响应字段改为可选时误报 `passed`。

**v0.3 M1.1 规范契约**：

1. **按请求/响应方向分别判定兼容性（逆变 / 协变）**：
   - **Request（参数与请求体）**：新增必填参数/必填字段 = **Breaking**；已有字段类型不兼容变化 / 范围收窄 / 删除可选值 = **Breaking**；已有必填字段放宽为可选 = 兼容。
   - **Response（2xx 响应体）**：删除响应状态码 / 删除响应属性 = **Breaking**；**已有必填响应字段改为可选（从 `required` 移除）或变为 `nullable: true` = Breaking**；字段类型不兼容变化 = **Breaking**；新增可选响应字段 = 兼容。
2. **显式声明未覆盖边界（禁止把“未检查”报成“已通过”）**：
   - 对暂未深度递归比较的嵌套对象（超出支持深度）、数组 `items` 复杂变更、枚举 `enum` 增删、`oneOf` / `anyOf` / `allOf` / `discriminator`、`additionalProperties` 变化，必须在 `ContractCheckResult` 中新增可选诊断字段（如 `uncheckedAreas?: string[]` / `coverageStatus?: "full" | "partial"`）；
   - 若修改正好触及未支持的组合 Schema / 复杂结构变化，**严禁**宣称“完全兼容 passed”，应诚实返回 `inconclusive`（或在 `api_contract` 维度标明未覆盖范围并阻止静默放行）。
3. **语义对齐原则**：优先与成熟 OpenAPI breaking-change 规则集（如 `oasdiff` 兼容性矩阵）对齐测试用例，严格控制自研代码边界，不造重型 OpenAPI 引擎。

---

## 4. 性能、会话生命周期与模块化架构（v0.3 M1.2）

在启动中等规模仓库基准（M2）前，消除固定常数开销、事件循环阻塞与大文件维护成本。

### 4.1 外部验证会话接入真实浏览器闭环

**M1.2-6 之前的缺口**：`beginExternalVerification` 构造的 `RuntimeBaseline` 使用占位值 `viewport: { width: 0, height: 0 }`、`existingFingerprints: []`，且 Overlay 未自动感知外部 `verificationId`。

**v0.3 M1.2 目标闭环**：

```mermaid
sequenceDiagram
    participant Agent as 外部 Coding Agent
    participant Daemon as PevDaemon (127.0.0.1)
    participant Overlay as Browser Overlay (同源 /__pev)
    participant Vite as Vite HMR Bridge

    Agent->>Daemon: pev_begin_external_verify(watchedFiles)
    Daemon->>Daemon: 生成 VerificationPlan + 共享增量文件基线
    Note over Daemon,Overlay: 通过既有心跳响应或轻量状态通道下发待观测会话
    Overlay->>Daemon: 心跳轮询 / 接收 pendingExternalSessions
    Overlay->>Overlay: 采集真实 viewport + existingFingerprints，装配 RuntimeObserver
    Overlay->>Daemon: POST /__pev/api/verification/baseline (Cookie + CSRF)
    Daemon->>Daemon: 将该会话浏览器基线标记为 ready
    Agent->>Vite: 修改源码触发 Vite HMR
    Vite->>Overlay: after_update / error / full_reload 事件
    Overlay->>Daemon: 自动上报带 appliedFiles 的 RuntimeObservation
    Agent->>Daemon: pev_get_verification(verificationId)
    Daemon-->>Agent: 完整多维验证结论（真实浏览器证据 + 外部测试/契约/不变量）
```

**关键设计边界**：
- 复用既有同源 Cookie + CSRF 通道，**不开放新端口，不把 MCP 通道暴露给浏览器**；
- 保持纯后端/无浏览器兼容：无连接标签时会话直接进入无浏览器路径，不等待不存在的 Overlay；
- 验收必须通过真实浏览器自动化（如 Playwright）跑通，测试代码不得替浏览器伪造 `POST /__pev/api/verify/observe`。

**M1.2-6 落地状态（2026-12-18）**：

- **协议与安全握手**：`TabHeartbeatResponse` 增量携带可选的 `pendingExternalSessions`（仅 `verificationId` / `watchedFiles` / `tabId` / `baselineStatus` / `createdAt` / `expiresAt`，无 token、Cookie/CSRF 或 Skill 正文），只下发给严格绑定的当前 tab；多标签未绑定仍为 `multiple_tabs` 且不投递。`RuntimeBaseline` 经既有 Cookie+CSRF `POST /__pev/api/verify/baseline` 回传；Daemon 不再预置 `viewport {0,0}` 占位基线，HTTP 入口要求正数 viewport，观测入口在真实基线就绪前返回 409 `BASELINE_NOT_READY`。绑定/过期错误分别以 409 `TAB_UNBOUND` / `TAB_MISMATCH` / `SESSION_EXPIRED` 明确拒绝；`expectedFiles` 权威锁定为 Daemon `watchedFiles`，基线指纹清洗去重封顶 512 条且 write-once（重复上传幂等返回原值，不能把新错误洗成 pre-existing）。
- **Overlay 自动观测**：新增 `packages/overlay/src/external-session-observer.ts`，按心跳下发的绑定会话采集真实 `innerWidth/innerHeight` 与当前诊断指纹，先成功上传基线再上报 observation；不劫持 fast-path `activeChangeId`，也不启动 fast-path 5s `hmr_timeout`。`before_update` / `compile_error` 在记录新错误前保存 pre-update 快照，配合有界短期缓冲（16 条 / 30s）重放“会话创建后、下一次心跳前”到达的 HMR；后续轮次过滤已解决 compile_error 与上一轮非基线错误。HMR 后异步运行时错误经 30ms 防抖补报。
- **整页刷新与 HMR 重载**：`before_full_reload` 在非敏感 `sessionStorage` 标记中保存 tabId、旧 document/pageGeneration、pre-reload viewport/fingerprints、reload files 与已跟踪外部会话；HMR 重载期间 `pagehide` 不 DELETE 标签，新文档恢复同 tabId、`pageGeneration + 1`，按 pre-reload 快照先上传基线再上报 `crossedFullReload: true`（归因 `full_reload`）。未发现会话即发生 reload 时按 `createdAt` 与 `reloadFiles` 竞态匹配，30s 后丢弃过期上下文。
- **真实浏览器验收**：`examples/fullstack-checkout-probe/test/real-browser-external-verification.test.ts` 用 `playwright-core` 驱动真实 Chromium（系统 Chrome/Edge/Chromium，`PEV_BROWSER_EXECUTABLE` 可指定）与真实 Vite 8 HMR 验证：真实 viewport/pre-existing fingerprints、首次编辑转 `checks_passed`、渲染错误转 `regression_detected`、同会话恢复、跨 `before_full_reload` 整页重载；请求由浏览器 Overlay 自己发出，测试不直接调用 `reportObservation`。`real-browser-external-verification-race.test.ts` 用 Playwright 暂扣心跳响应，确定性地复现真实 HMR 早于会话发现到达的竞态，并断言先上传 pre-update 基线后上报新错误（不洗白）。
- **诚实边界**：真实浏览器验收仅覆盖 Chromium 兼容内核（不宣称 Firefox/WebKit）；头部/无在线目标标签的会话保持 `not_applicable` 而不等待不存在 Overlay；HMR 抢跑事件缓冲是内存态且有界（16 条 / 30s），整页刷新恢复依赖 Vite `before_full_reload` 发出的非敏感 marker，不承诺任意进程崩溃后恢复。`M1.2-7` 规模微基准仍未执行。

### 4.2 共享/增量异步工作区基线与全局内存预算

**当前瓶颈**：每次 `pev_begin_external_verify` 调用 `captureWorkspaceBaselineSync` 同步扫描整个工作区（单会话 32 MiB 上限，64 会话理论叠加 2 GiB），阻塞 Node.js 事件循环并重复读取未变更文件。

**v0.3 M1.2 目标设计**：
1. **共享内容寻址快照缓存（WorkspaceBaselineStore）**：
   - 维护工作区级的不可变文件元信息与内容缓存（按 `path -> { mtimeMs, size, sha256, content }` 共享只读引用）；
   - 新会话优先增量复用未变动文件（核对 `stat` 的 `size`/`mtimeMs`），仅异步读取变更文件或按需采样 `watchedFiles` 与契约文件，避免同步阻塞 MCP 与心跳；
   - 会话对象仅持有快照版本索引/不可变引用集合，不再深拷贝重复文件内容。
2. **全局内存预算与未覆盖透明化**：
   - 设置**全局总内存预算**（如默认 64 MiB，可配置）+ LRU 回收旧非活跃快照；
   - 超出配额、过大文件或跳过目录必须记录在会话元信息 `uncoveredFiles` / `baselineCoverage` 中，**绝不把“未采集”误当成“未修改”**。

> **M1.2-7 原始实测（2026-12-18，当时仅测量未改代码）**：`maxTotalBytes` 只约束去重后的 `retainedBytes` 内容字节，不含快照/`uncoveredMap` 诊断元数据与 V8 对象开销。10000×64：retained 恒 ≤64 MiB、覆盖诚实（1,808 uncovered）、max lag 13.60 ms，但 GC 后堆净增 128.63 MiB、RSS 峰值最高 331.54 MiB；未 `pinned` 的活跃外部会话快照会被 LRU 淘汰（active=1 / evicted=63），且并发提交使预算边界的 uncovered 路径集合不确定。
>
> **v0.3 follow-up 修复（2026-12-19，见 [后续修复交接](./v0.3-followup-fixes-handoff.md)）**：
> 1. **F3/F4 已修**：`beginExternalVerificationForDaemon` 以 `pinned:true` 捕获活跃会话基线，TTL 过期/容量淘汰/`daemon.stop()` 经 `VerificationSessionStore.dispose()/disposeAll()` 释放 pin；后续会话不再淘汰活跃基线。预算不足时诚实报 `budget_exceeded`（不静默丢活跃基线）。跨 watch 集合新增文件不再触发旧快照淘汰与 8,189 blob 重读（10000 档 watch 探针：每步复用 8,192、读盘 0、evicted=0）。
> 2. **F6 已修（口径明确为双上限，不是进程总内存 ≤64 MiB）**：`maxTotalBytes`（默认 64 MiB）只约束去重内容 `retainedBytes`；新增 `maxMetadataBytes`（默认 64 MiB，Daemon 选项 `baselineMetadataBudgetBytes`）约束 snapshot/path/blob 元数据估算 `metadataEstimatedBytes`（每 tracked path 56 B，pathIndex 160 B，blob 128 B）与在途捕获元数据预留。`accountedBytes = retainedBytes + metadataEstimatedBytes`；`baselineCoverage` 增加 `metadataEstimatedBytes/accountedMemoryBytes/globalMetadataBudgetBytes/diskReadAttempts`（可选字段）。未 pin 快照淘汰时不再为每条路径写 `{path,reason,sizeBytes}` 对象，改为紧凑数字编码；未覆盖诊断仍逐路径透明。**V8 堆/RSS 由基准实测报告，不承诺硬实时内存围栏。** 修复后全量复跑 10000×64（n=3）：retained 64 MiB、metadata estimate 36.43 MiB、accounted 100.43 MiB ≤128 MiB 双上限；active=64/evicted=0；GC 后堆净增 p50 89.38 MiB（原 128.63）、抽样堆峰 max 166.64 MiB（原 218.31）、RSS 峰 max 268.84 MiB（原 331.54）；覆盖仍为 8,192 captured / 1,808 uncovered（覆盖不因双预算而增大）。
> 3. **F7/F8 已修**：内容/预算提交按 priorityFiles 原顺序 + 排序 discovered 路径确定执行（I/O 仍并发），同一输入与任意 `ioConcurrency` 的 `budget_exceeded` 路径集合一致。`totalDiskReads` 仅计成功提交的读盘文件；新增 `totalDiskReadAttempts` 与 `coverage.diskReadAttempts` 统计真实 `readFile` 尝试（10000×64：committed reads 8,192，attempts 123,904）。`capturedBytes` 仍是逻辑引用字节，`globalRetainedBytes` 仍是 store 全局内容字节。
> 4. **F5 仍在（残余性能瓶颈；经 Gemini Web 只读复核后已做小幅优化）**：warm 会话仍对每个候选文件执行 `lstat + realpath`（安全不变量，不跳过）；全量复跑 10000×64 warm p50 1,218.96 ms、cold 1,379.08 ms（88.4%），10k 多会话仍主要是元数据遍历成本。后续只读复核采纳了有界并发目录扫描、有界 ready-buffer 有序提交+背压、cache-hit 未变元数据复用与 bounded coverage decode（未跳过 realpath、未改安全边界），全量 n=3 warm 1,218.96→1,200.43 ms（约 −1.5%）、batch 78,397→77,072 ms（约 −1.7%），F5 **仍未关闭**（详见 [F5 只读分析记录](./v0.3-f5-gemini-readonly-review.md)）。**10k 文件多会话不作全面生产承诺；≤1000 文件当前达标；60–120 文件 M2 不受预算饱和影响。M2/M2-R 闸门仍 INCONCLUSIVE，M3/V04-1 未触发。**
>
> 上述边界不得被改写成“总内存已满足 64 MiB”或据此弱化覆盖透明性；未覆盖/淘汰仍一律按 `inconclusive` 降级。

### 4.3 集中式 `VerificationSessionStore` 生命周期管理

**当前缺口**：单次外部会话状态分散在 `externalVerifySessions`、`observations`、`ChangeVerifier` 内部多个 `Map` 以及 `hmrTimers` 中，TTL 淘汰容易遗漏关联资源，且缺乏文件变更后的证据版本失效机制。

**v0.3 M1.2 目标设计**：
- 引入 `VerificationSessionStore` 统一持有每个 `verificationId` / `changeId` 的完整生命周期记录：`session`、`plan`、`baselineRef`、`observation`、`externalEvidence`、`invariants`、`writeAudit`、`hmrTimer`、`baselineVersion`；
- 提供原子 `create / get / update / invalidateOnDrift / pruneExpired / disposeAll` 操作，淘汰时一次性释放所有关联句柄与定时器；
- 区分历史证据记录与当前代码版本有效证据：再次检测到文件变更时自动标记先前证据为 `superseded`，绝不复用旧通过态。

### 4.4 `ContextRouter` 分层按需接口

**当前瓶颈**：摄取报告时循环为每个文件调用 `resolveFeatureContext`，即使 `includeContent: false` 仍逐个读取命中 Skill 正文、计算 SHA-256 并解析标题。

**v0.3 M1.2 目标分层**：

```text
loadValidatedFeatureMap(projectRoot)          // 单次请求加载校验一次（缓存须含 mtime/realpath 失效与 worktree 隔离）
        ↓
resolveFeatureMetadata(files / route / ...)   // 纯内存批量匹配规则，零 Skill 文件正文 I/O
resolveFeatureInvariants(files)               // 专供 VerificationPlan 与报告摄取使用，零 Skill 读取
        ↓
resolveFeatureContent(skillPaths, quotas)     // 仅在 includeContent: true 且按需加载时读取正文与哈希
```

保留现有 `resolveFeatureContext` 与 `resolveSelectionFeatureSummary` 公共导出签名 100% 向后兼容。

### 4.5 核心大模块、测试同步拆分与 Agent 上下文预算（不破公共导出）

为降低人类与 Coding Agent（尤其轻量模型）的检索、理解与修改成本，按职责拆解过载实现模块**并同步按职责拆分对应大型测试文件**（全部通过原入口 barrel re-export 保持公共 API 零破坏，共享夹具收口到 `test/*/fixtures/`，跨模块 E2E 测试独立保留）：

| 原模块 | 拆分前规模 | 拆分后职责边界与状态 |
|---|---:|---|
| `packages/core/src/verifier/external-evidence.ts` | ~1784 行 | **`[M1.2-1 已拆]`** `invariant-matcher.ts` / `vitest-parser.ts` / `evidence-bundle.ts` / `openapi-diff.ts` / `evidence-dimensions.ts`（`evidence-bundle.ts` 与 `openapi-diff.ts` 的二次细拆列为 `M1.2-2.5C` 按需触发） |
| `packages/core/src/verifier/baseline-verifier.ts` | ~808 行 | **`[M1.2-1 已拆]`** `verification-plan.ts` / `hmr-attribution.ts` / `summary-verdict.ts` / `change-verifier.ts` |
| `packages/daemon/src/context-router.ts` | ~1003 行 | **`[M1.2-1 / M1.2-2 已拆]`** `feature-map-validator.ts` / `feature-matcher.ts` / `skill-content-loader.ts` / `context-router.ts`（外观） |
| `packages/daemon/src/daemon.ts` | ~2047 行 | **`[M1.2-2.5B 已提取]`** `tab-registry.ts` / `edit-coordinator.ts` / `evidence-ingestion.ts` / `audit-coordinator.ts`（降至 ~1278 行）；**`[M1.2-3 / M1.2-4 已提取]`** `verification-session-store.ts` / `workspace-baseline-store.ts`（`daemon.ts` 降至 ~943 行，零同步文件扫描）；**`[M1.2-5 已拆]`** `daemon-options.ts`（选项默认值与模式校验）/ `daemon-runtime.ts`（服务组装根）/ `boot-script-loader.ts` / `external-verification-coordinator.ts` / `feature-context-query.ts` / `hmr-observation-timeout.ts` / `workspace-scan.ts`（`daemon.ts` 降至 ~553 行，仅保留生命周期与 facade 委托，原公共导出 100% 兼容） |
| `packages/overlay/src/overlay-app.ts` | ~2348 行 | **`[M1.2-5 已拆]`** `overlay-state.ts`（状态与纯派生 helpers）/ `overlay-session-sync.ts`（bootstrap、心跳、HMR 超时与事件）/ `overlay-renderer.ts` + `overlay-styles.ts`（Shadow DOM 绘制）/ `overlay-drawer-sections.ts` + `overlay-editors-section.ts`（抽屉分区）/ `overlay-edit-transactions.ts`（EditPlan+Apply 与 L1 Undo）/ `overlay-app.ts`（交互协调壳，~459 行）；全部为纯浏览器模块，`dist/boot.js` 零 `node:*` |
| 4 份大型核心/Daemon 测试（原合计 ~6322 行） | 1257–2282 行 | **`[M1.2-2.5A 已拆]`** `packages/core/test/verifier/*.test.ts`（10 文件 + `openapi-fixtures.ts`）、`packages/daemon/test/evidence/*.test.ts`（4 文件 + `m1-checkout-harness.ts`）、`packages/daemon/test/context/*.test.ts`（4 文件 + `context-router-harness.ts`），断言数与用例清单 100% 等价 |

**Agent 友好的软性维护预算**（用于触发拆分评审，不作为机械 CI 硬阻断，也禁止为了凑行数制造碎片文件）：普通实现文件 150–400 行（>600 触发评审）、复杂核心 300–600 行（>900 触发评审）、测试文件 200–500 行（>800 触发评审）、单函数 20–80 行（>150 触发评审）、单份 L2 Skill 500–1000 Token（>1500 触发评审）、单次机械任务源码 1000–2000 行（>3000 触发评审）。配套的 10 条 Agent 上下文经济性原则已同步写入 [AGENTS.md](../AGENTS.md)。

---

## 5. Design Distillation（设计蒸馏）与 Reference Skill 架构（M2-R → v0.4+）

### 5.1 知识体系三分法与目录隔离

为避免项目规范与外部参考设计混淆，采用显式目录分离（第一阶段仅以文档与试验草稿形式验证，**不提前改写核心运行时协议与 `feature-map.json` Schema v1**）：

```text
.agent/
├── skill/                 # Feature Skill：当前项目功能知识与规范不变量（已实现，Schema v1 冻结）
│   ├── feature-map.json
│   └── *.md
├── reference/             # Reference Skill：授权来源的优秀设计参考（v0.4+ 正式接入；M2-R 期先放 docs/reference-skills/ 试验）
│   ├── reference-map.json # 后续可选索引（渐进式加载摘要层）
│   ├── frontend/
│   ├── backend/
│   └── fullstack/
└── experience/            # Experience Skill：历史排障与返工经验（后续可选）
```

### 5.2 PEV 与外部 Agent 的确定性分工

```mermaid
flowchart LR
    POINT["Point: 入口组件/接口/测试/源码"] --> COLLECT["PEV 确定性收集与哈希存证"]
    COLLECT --> AGENT["外部 Coding Agent 推理提炼"]
    AGENT --> DRAFT["Reference Skill 草稿 (draft)"]
    DRAFT --> REVIEW["独立人工/跨会话审阅 (reviewed)"]
    REVIEW --> ROUTE["三层渐进式按需路由 (v0.4+)"]
    ROUTE --> TARGET["目标项目开发与反例判断"]
    TARGET --> VERIFY["PEV 目标项目独立验证 (VerificationPlan)"]
```

- **PEV（确定性部分）**：定位入口、收集关联源码/契约/测试、记录来源版本与 SHA-256 前缀、检测来源漂移、按需提供渐进式候选摘要、在目标项目中核验实际测试证据。
- **外部 Coding Agent（推理部分）**：理解设计意图、提炼可迁移原则、分析代价与替代方案、构造相似但不适用的反例、编写精简草稿、在新需求中判断适用性。

### 5.3 Reference Skill 五大强制区分信息

每份 Reference Skill（前期以 Markdown frontmatter 承载，样例见 [docs/reference-skills/checkout-retry.md](./reference-skills/checkout-retry.md) 与模板 [docs/reference-skills/distill-guide.md](./reference-skills/distill-guide.md)）必须清晰区分：

1. **来源与版本**：项目/提交/快照标识、许可信息、关键文件 SHA-256 前缀（防无源经验与静默漂移）；
2. **适用前提**：该设计成立的必要业务/架构假设；
3. **排除条件与反例**：至少一个看似相似但照搬会出错的反例；
4. **取舍与替代方案**：引入的复杂度代价与更轻量的替代选择；
5. **已验证与待验证声明**：严格区分“原项目已测”“直接观察”“分析推断”与“目标项目待验证”，绝不将原项目测试结果计入目标项目通过。

### 5.4 三层渐进式加载与防 Token 膨胀纪律

为避免上下文注入反噬净收益（详见 M1 实测基准），未来接入自动路由时必须遵守三层按需加载：

1. **Layer 1 候选摘要层**：仅返回 `id`、标题、适用问题、排除条件与预计 Token 体量（每次最多推荐 1–3 份），**不返回正文**；
2. **Layer 2 精简正文层**：Agent 确认适用后显式拉取单份精简正文（目标 500–1000 Token）；
3. **Layer 3 原始证据层**：仅需核对实现细节时按需读取来源链接。

**默认加载策略**：
- 普通 Bug 修复 → 仅路由 Feature Skill，**不自动推荐** Reference Skill；
- 新功能设计、跨层重构、API 契约设计、复杂交互设计 → 推荐 1–3 份候选摘要；
- 状态流转固定为 `draft → reviewed → adopted → deprecated`；采纳为目标项目规范必须由维护者显式转写为 Feature Skill 并绑定目标项目测试，**严禁自动将 Reference Skill 升格为强制规范**。

---

## 6. 分阶段演进路线与硬闸门（v0.3 M1.1 → v0.4+）

| 阶段 | 核心目标 | 关键交付 | 退出硬闸门 |
|---|---|---|---|
| **v0.3 M1.1** | 验证结论 100% 可信（最高优先级） | 修复 4 个已复现 P0 假绿 Bug；引入 `VerificationPlan` 与四级顶层判定；统一 `matchTestToInvariant`；补齐 Vitest 套件/runner 错误与方向敏感 OpenAPI 检查及负向回归测试 | 4 个复现场景全部由独立负向测试拦截；全仓 `build`/`typecheck`/`test`/`memory:check`/`memory:sync` 全绿 |
| **v0.3 M1.2** | 扩展规模前降低固定成本、上下文成本与耦合 | `M1.2-1`/`M1.2-2` 第一批拆分与分层 `ContextRouter`；**`M1.2-2.5` Agent 上下文成本治理**（大型测试拆分 + Daemon 独立职责预提取 + 软性规模预算）；`M1.2-3`/`M1.2-4` `VerificationSessionStore` 与共享异步 `WorkspaceBaselineStore`；`M1.2-5` 剩余拆分；`M1.2-6` 真实浏览器闭环（已落地，真实 Chromium + Vite HMR E2E，含心跳/HMR/整页重载竞态）；`M1.2-7` 100/1000/10000 文件微基准（已执行，见 [报告](./v0.3-m1.2-7-scale-benchmark.md) 与 [交接](./v0.3-m1.2-7-handoff.md)；follow-up 已修 F3/F4/F6/F7/F8，见 [修复交接](./v0.3-followup-fixes-handoff.md)） | 真实浏览器自动观测 E2E 通过（零人工伪造观测）；公共导出 100% 兼容（baselineCoverage 仅新增可选字段）；1000 文件级创建外部会话不阻塞（M1.2-7：1000×64 单会话 p50 133.8ms / max lag 14.64ms / retained 7.81MiB PASS）；follow-up：活跃会话基线 pin + 内容/元数据双预算 + 确定性提交 + 读盘尝试统计（全量 n=3：active=64/evicted=0、retained64MiB+metadata36.43MiB、GC 后堆净增 p50 89.38MiB）；F5 warm 全量 `lstat+realpath` 元数据遍历仍是残余瓶颈，10k 多会话不作全面生产承诺 |
| **v0.3 M2** | 用规模化数据决定后续投入 | [M2-1 规范](./v0.3-m2-benchmark-spec.md)已批准；M2-2 S0 101 文件 + harness P0 标定完成（22/22 calibration allOk，但无 LLM 矩阵；见 [2A](./v0.3-m2-2a-handoff.md)/[2B](./v0.3-m2-2b-handoff.md)）；[M2-3 运行记录](./v0.3-m2-3-run-record.md) 仅 P0；[M2-4 闸门](./v0.3-m2-4-gate-report.md) 判 **INCONCLUSIVE**；[M2-5 试验](./v0.3-m2-5-symbol-routing.md) 静态正向信号（4.5× 压缩、recall@10 0.93）但 worker pilot=not_run、噪声 0.51，仅建议继续受限探索 | 在中等规模仓或快模型上：Arm B 首次定位准确率 > Arm A、误报通过率 <= Arm A、T2–T5 工具调用与总耗时不显著劣于 Arm A、扣除 Skill 维护成本后净收益为正；Symbol-level 路由按实测 Token/定位率决定是否立项。**M2 正式 2×2 未执行，硬闸门 INCONCLUSIVE；不放行 M3/V04** |
| **v0.3 M2-R** | 小规模实证设计蒸馏价值（可与 M2 并行） | [M2-R-1/R2](./v0.3-m2-r-handoff.md)：R1–R10 共 10 份 `reviewed` Reference Skill + 证据包 + 独立盲审与原审者复核，全部 `reference_advisory`、未自动注入/未改 Schema v1；M2-R-3 三臂试验**未执行**（[协议与裁决](./v0.3-m2-r-3-protocol-and-gate.md)，NOT_EXECUTED） | 证明 Reference Skill 能降低跨层遗漏率与边界遗漏，且不会显著拉高误迁移率或 Token 净成本：**无实证数据，闸门 INCONCLUSIVE，V04-1 未触发** |
| **v0.3 M3** | 条件触发：受限本地后端运行时观测（Opt-in C） | **仅当 M2 数据证明**“终端日志与堆栈回溯是主要瓶颈”时启动：只读消费本地脱敏 OTel / JSONL 流，强绑定 `serviceBuildHash` / `worktreeRoot` | 默认关闭零开销；旧进程版本事件不串扰；敏感头/PII 脱敏负向测试 100% 通过 |
| **v0.4+** | 跨项目设计知识复用平台化（数据放行） | `.agent/reference/reference-map.json`、渐进式 MCP/CLI 路由、来源哈希漂移检测、Experience Skill、更多框架扩展 | 以 M2 与 M2-R 正向 ROI 数据为前置条件 |

### 6.1 明确暂缓项（在 M1.1 / M1.2 / M2 完成前严禁抢占资源）

- **Unified Anchor 全类型体系重构**：继续复用现有 `SourceAnchor`、相对文件路径与测试标识；
- **Feature Map 2.0 完整跨层知识图谱重构**：保持 `version: 1` 零破坏兼容；
- **后端运行时观测（Opt-in C）与全语言 APM**：继续保持 `MODE_NOT_IMPLEMENTED` 诚实拒启，等待 M2 实证闸门；
- **多 Agent 编排平台 / 向量数据库 / 内置 LLM 摘要服务 / 自动循环改码直至合码**：永久位于 PEV 核心边界之外。
