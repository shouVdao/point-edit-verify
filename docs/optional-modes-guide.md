# Point. Edit. Verify. 扩展模式选项说明页（Opt-in Modes & Trade-offs Guide）

> **定位说明**：PEV 默认仅开启轻量的 **Core Mode**。所有扩展模式均以 `PevModesConfig` 作为**面向用户的可选项（默认全部关闭）**，并在 `GET /health` 的 `enabledModes` 中透明展示当前状态。
> - **选项 A（`headlessContext`）** 与 **选项 B（`contractAndTestEvidence`）**：现已具备真实可配置门禁（通过 `PevDaemonOptions.modes` 或 `pev dev --enable-mode <mode>` 开启），关闭时对应能力明确返回 `MODE_DISABLED`。
> - **选项 C（`backendRuntimeObservability`）**：**尚未实现（v0.3+ 规划项）**，在运行期尝试开启将直接抛出 `MODE_NOT_IMPLEMENTED`，绝不静默假装生效。
> - **实验方向（Design Distillation / Reference Skill）**：已纳入 [docs/pev-architecture-v0.3.md](./pev-architecture-v0.3.md) 第 5 节作为 M2-R 小规模试验，当前仅存在试验草稿（`docs/reference-skills/`），**未进入运行时自动路由，也不会自动注入 Agent 上下文**。
>
> 在决定开启任何可选项前，请先阅读下方的**真实优点、缺点、额外维护成本与明确不建议开启的场景**——我们不隐藏接入成本，也不做单向宣传。

---

## 1. 默认模式：Core Mode（开箱即用，默认开启）

- **适用对象**：React 18/19 + Vite 或 Vue 3 + Vite 项目开发者，需要页内指向定位、零 Token 静态快通道局部编辑、冲突安全 L1 撤销、修改级 HMR 验证、Crash Rescue，以及给外部 Coding Agent 提供只读 MCP 上下文（含可选 `.agent/skill/` 路由与外部编辑基线验证）。
- **核心优势**：
  - 仅依赖 `apply: "serve"` Vite 插件，生产构建零残留；
  - 零网络、零大模型凭据、零向量库即可完成确定性编辑与 L1 撤销；
  - 浏览器凭据与 MCP Token 双向隔离，严格 `127.0.0.1` 回环校验。
- **诚实边界**：
  - 不自动改写复杂动态表达式、`cva` 变体、`<style scoped>` 或跨文件业务逻辑；
  - `checks_passed` 仅代表约定运行检查未见新增异常，视觉与业务验收仍需人工确认。

---

## 2. 后期用户可选项（v0.3+ Opt-in Modes，默认关闭）

所有开关定义见 `@pev/protocol` 中的 `PevModesConfig`（`headlessContext` / `contractAndTestEvidence` / `backendRuntimeObservability`）。

### 选项 A：无浏览器静态上下文模式（`modes.headlessContext`，已落地门禁，默认关闭）

> 开启方式：`pev dev --headless --enable-mode headless_context`（纯后端无 Vite）、`pev dev --enable-mode headless_context` 或 `new PevDaemon({ modes: { headlessContext: true } })`。允许在**没有前端项目、不打开浏览器**的情况下，通过只读 MCP `pev_get_feature_context` 查询 `.agent/skill/` 功能上下文与可验证不变量（关闭且无浏览器选区/标签连接时返回 `MODE_DISABLED`）。

| 维度 | 说明 |
| :--- | :--- |
| **✅ 开启后的优点** | 1. 维护纯后端 API 服务或大型全栈 Monorepo 时，无需启动浏览器即可复用同一套 `.agent/skill/` 记忆路由与不变量提醒；<br>2. 纯静态只读，零运行时侵入、几乎零性能开销。 |
| **⚠️ 缺点与额外成本** | 1. 需要团队持续维护 `.agent/skill/*.md` 与最小 `feature-map.json`（长期不更新会退化为过时噪音）；<br>2. 在纯后端代码库里，现代 Coding Agent（Claude Code / Codex / Cursor）本身已具备 `rg`/LSP 检索能力，小型仓库中叠加 PEV 的净提效未必显著。 |
| **🚫 不建议开启的场景** | 代码量很小（如 `< 20` 个源码文件）、单人短期一次性原型，或团队没有意愿维护仓内 Skill 文档的项目。 |

---

### 选项 B：标准测试与契约证据模式（`modes.contractAndTestEvidence`，已落地门禁，默认关闭）

> 开启方式：`pev dev --enable-mode contract_and_test_evidence` 或 `new PevDaemon({ modes: { contractAndTestEvidence: true } })`。启用只读 MCP `pev_ingest_check_report`，消费由只读 CLI `pev report pack` 打包的原子证据包（推荐 2 参数 `{ changeId, evidenceBundleFile }`）或既有 Vitest JSON / 结构化测试报告与 OpenAPI 3.x JSON 契约兼容比对，按当前 `worktreeRoot`、实时磁盘 SHA-256 与 `reportStartTime`/`mtime` 二次防伪严格归属并汇总进 `summaryDimensions.overallVerdict`（关闭时返回 `MODE_DISABLED`；PEV **绝不自造测试执行器，也绝不经 MCP 执行 Shell**）。

| 维度 | 说明 |
| :--- | :--- |
| **✅ 开启后的优点** | 1. 补齐“页面热更新没报错，但后端幂等性测试或接口契约已被破坏”的盲区；<br>2. 直接复用现有测试框架与契约标准，不绑死特定语言或 CI 平台。 |
| **⚠️ 缺点与额外成本** | 1. 需要为关键业务不变量建立到测试 ID/命令的映射并规范测试报告输出位置；<br>2. **未被自动化测试覆盖的不变量仍需人工验证**，不会因为开启此选项就自动证明业务逻辑正确。 |
| **🚫 不建议开启的场景** | 尚无自动化测试套件、无 OpenAPI/Schema 契约的早期探索阶段项目。 |

---

### 选项 C：全栈运行时观测模式（`modes.backendRuntimeObservability`，未实现 · v0.3+ 规划项）

> **当前状态**：尚未实现；尝试开启将直接抛出 `MODE_NOT_IMPLEMENTED`。首轮实测基准（见 [v0.2-to-v0.3-transition.md](./v0.2-to-v0.3-transition.md)）显示当前主要瓶颈在证据打包体验而非后端日志跳转；仅当 v0.3 M2 规模化与多档模型再基准证明净收益大于维护成本后才启动实施。规划通过消费标准 OpenTelemetry（OTel）导出或显式开发期本地中间件，将本地 HTTP 请求、后端异常堆栈、源码版本与当前变更关联起来。

| 维度 | 说明 |
| :--- | :--- |
| **✅ 开启后的优点** | 1. 前端一次交互触发后端 500 时，可直接串联请求路由、后端堆栈与对应源码版本，减少 Agent 反复翻终端日志；<br>2. 能识别“后端进程未重启导致拿着旧版本代码结果做验证”的伪证据问题。 |
| **⚠️ 缺点与额外成本** | 1. **开发期接入复杂度明显上升**：需要配置 OTel 导出或本地后端中间件，并明确配置请求体/认证头/数据库参数的脱敏规则；<br>2. **Worktree 并行隔离限制**：Git Worktree 只能隔离源码目录，**无法自动隔离数据库、Redis、本地端口与消息队列**，多 Agent 并行修改仍需开发者自备隔离运行环境；<br>3. 增加本地常驻内存、端口管理与排障成本。 |
| **🚫 不建议开启的场景** | 纯前端项目、仅需轻量样式/文案快改的团队、对后端启动链路零侵入有严格要求的团队，或本地缺少隔离运行环境的并行开发场景。 |

---

## 3. 开启前的自我评估清单（防负 ROI）

准备开启任何 Opt-in 选项前，建议用 3 个问题做快速核对：

1. **维护成本核算**：团队维护 `.agent/skill/`、测试映射与本地观测配置的时间，是否显著低于它替 Agent 省下的探索与返工时间？
2. **是否已有现成更轻方案**：如果只是纯前端微调或小仓库调试，**保持默认 Core Mode 通常是最优解**。
3. **是否遵守安全与脱敏前提**：若未来开启选项 C，必须确认本地后端日志与请求追踪已剔除真实密钥、Cookie、Session 与用户 PII 数据。
