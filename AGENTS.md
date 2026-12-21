# Point. Edit. Verify. (PEV) — L1 项目全局索引

> **记忆体系约定**：本仓库采用三层公共记忆区——**L1 本文件（常驻极简地图）**、**L2 `.agent/skill/*.md`（按需加载 1–3 份不变量与踩坑记录）**、**L3 真实源码与测试套件**。
> **双层真相原则**：
> - **实现事实**（路径、符号、当前行为）以真实源码、测试和运行证据为准；Skill 过时时应同步修正 Skill。
> - **规范事实**（架构红线、安全边界、业务不变量、接口契约）高于单次代码实现；若源码违背规范，应将其视为待修 Bug 或未解释的漂移，**严禁反过来改弱 Skill 或规则去迁就错误代码**。
> - **Reference Skill 边界（v0.3 采纳）**：参考设计资料（`docs/reference-skills/` 及未来 `.agent/reference/`）属于 `reference_advisory`，默认不是目标项目的强制规范，采用前须对照项目契约与反例独立验证。

## 1. 四层职责隔离红线

> **Daemon 管理进程，Core Engine 管理编辑事务，Overlay 负责交互，Optional Agent Integration 负责开放式需求扩展。四者职责隔离，互不渗透。**

| 层次 | 包含包 | 允许的内部依赖 | 严禁依赖 |
|---|---|---|---|
| **契约层** | `@pev/protocol` (`packages/protocol`) | 无（types-only，零运行时依赖） | 任何包 / Node / DOM |
| **Core Engine** | `@pev/core` (`packages/core`) | `@pev/protocol`、`magic-string`、`oxc-parser` | DOM、Vite、Overlay、Daemon、MCP、Agent、网络/LLM |
| **框架适配器** | `@pev/adapter-react`, `@pev/adapter-vue` (`packages/adapters/*`) | `@pev/protocol`、`@pev/core`、各自编译器/解析器 | Vite、Overlay、Daemon、MCP、Agent |
| **Overlay / Vite** | `@pev/overlay`, `@pev/vite` (`packages/overlay`, `packages/vite`) | `@pev/protocol`、`@pev/core`（含 `/loc`）、`@pev/adapter-*` | `@pev/daemon`、`@pev/mcp`、`@pev/agent-runner`；`dist/boot.js` 严禁含 `node:` 引用 |
| **Daemon** | `@pev/daemon` (`packages/daemon`) | `@pev/protocol`、`@pev/core`、`@pev/adapter-*`、`@pev/overlay` | 核心事务逻辑不得侵入 Daemon；`@pev/mcp` 仅动态加载 |
| **可选集成层** | `@pev/mcp`, `@pev/agent-runner` (`packages/integrations/*`) | `@pev/mcp` 仅依赖 `@pev/protocol`；`@pev/agent-runner` 仅依赖 `@pev/protocol` + `@pev/core` | 反向被 `@pev/core` 依赖；Vite、Overlay、Daemon |

## 2. 核心架构文档

- v0.1 施工总纲：[docs/pev-architecture-v0.1.md](docs/pev-architecture-v0.1.md)
- v0.2 演进架构：[docs/pev-architecture-v0.2.md](docs/pev-architecture-v0.2.md)
- v0.3 演进架构（Point/Edit/Verify/Learn、VerificationPlan、M1.1/M1.2/M2/M2-R）：[docs/pev-architecture-v0.3.md](docs/pev-architecture-v0.3.md)
- v0.3 后续任务清单与模型分级投放指南：[docs/v0.3-task-checklist-and-model-routing.md](docs/v0.3-task-checklist-and-model-routing.md)
- v0.2 → v0.3 承上启下与实测基准：[docs/v0.2-to-v0.3-transition.md](docs/v0.2-to-v0.3-transition.md)
- 实现基线审计：[docs/implementation-baseline-audit.md](docs/implementation-baseline-audit.md)
- 用户可选项说明页：[docs/optional-modes-guide.md](docs/optional-modes-guide.md)
- 端到端探针示例：`examples/react-vite-tw`（`@pev/example-react-vite-tw`）、`examples/fullstack-checkout-probe`（`@pev/example-fullstack-checkout-probe`）

## 3. L2 功能 Skill 路由目录（`.agent/skill/`）

开始修改代码前，**只按需加载与当前任务相关的 1–3 份 Skill**（也可运行 `pnpm memory:resolve -- <file...>` 或查询 `.agent/skill/feature-map.json` 自动命中）：

| Skill 文件 | 适用场景 / 触发目录 | 核心守卫内容 |
|---|---|---|
| `.agent/skill/layer-boundaries.md` | 改依赖、改导出、`packages/vite`、`packages/overlay`、`packages/daemon`、`package.json` | 四层隔离、零生产残留 `apply: 'serve'`、`boot.js` 零 `node:`、唯一 `pev dev` 生命周期 |
| `.agent/skill/anchor-utf16-patcher.md` | `packages/core/src/locator`, `planner`, `patcher`, `utils` | UTF-16 下标、CRLF/CJK/Emoji、`MagicString` 局部替换、写前哈希复核、Tailwind 响应式纪律 |
| `.agent/skill/security-loopback-auth.md` | `packages/daemon/src/security.ts`, `server.ts`, `lockfile.ts`, `packages/vite/src/security.ts`, `middleware.ts` | `127.0.0.1` 回环、`socket.remoteAddress`、双通道凭据隔离、防伪造 `EditPlan`、路径白名单 |
| `.agent/skill/verifier-7-states.md` | `packages/core/src/verifier`, `packages/overlay/src/runtime-observer.ts`, `crash-rescue.ts`, `packages/vite/src/hmr-bridge.ts` | 按 `changeId` 基线差分、8 态 `VerificationStatus` 语义、HMR `expectedFiles` 归属、Crash Rescue 边界 |
| `.agent/skill/rollback-and-permissions.md` | `packages/core/src/journal`, `packages/integrations/agent-runner` | `A→B→C→D` 双作者反例、L1/L2/L3 分级回滚承诺、三层权限诚实校验 |
| `.agent/skill/framework-adapters.md` | `packages/adapters/react`, `packages/adapters/vue` | 仅插桩原生 HTML 标签、React 19 禁用 `_debugSource`、Vue 3 零警告与 v0.2 演进红线 |
| `.agent/skill/mcp-and-audit.md` | `packages/integrations/mcp`, `packages/daemon/src/mcp-handler.ts`, `packages/core/src/journal/write-audit.ts` | 只读/事后 MCP 工具边界、PID+nonce 发现、`write_audit` 声明与 `.agent/skill` 扩展规范 |

## 4. 必跑门禁与 Memory-Sync 流程

> 环境：Node.js `>= 22.13.0`（Node 22 LTS+）、pnpm `11.x`（`pnpm@11.28.5`；Windows PowerShell 5.1 下如受策略限制请使用 `pnpm.cmd`）。

1. **全量验证门禁**：
   ```bash
   pnpm build
   pnpm typecheck
   pnpm test
   ```
2. **记忆一致性检查（PR 合并前必跑）**：
   ```bash
   pnpm memory:check
   pnpm memory:sync
   ```
   若本次修改推翻旧约束、调整了公共契约或踩到新坑，必须同步更新命中的 `.agent/skill/*.md` 与 `.agent/skill/feature-map.json`。

## 5. Agent 上下文经济性原则与软性规模预算（v0.3 M1.2-2.5 采纳）

1. **先搜后读**：优先搜索符号、函数与测试名称，再按需读取源码；超过 600 行的文件默认按职责和行范围读取，避免重复读取未变更文件。
2. **单次单职责**：单次机械重构只处理一个职责模块或单个测试文件；测试输出默认仅保留失败原因与最终统计。
3. **测试与实现同步拆分**：大型测试文件按职责拆分为独立测试与共享夹具（`test/<domain>/` + `fixtures/`），跨模块端到端测试保留独立覆盖。
4. **文档按章读取与里程碑交接**：架构文档优先读目标章节；每个独立里程碑完成后输出简短交接记录（`docs/v0.3-*-handoff.md`），并建议按独立里程碑建立 Git 检查点。
5. **不省安全检查**：需要全局分析时允许扩大读取范围并说明原因；**严禁**为节省上下文而跳过必要契约、安全或回归门禁。
6. **软性规模预算（触发拆分评审，非机械 CI 阻断）**：普通实现 150–400 行（>600 评审）、复杂核心 300–600 行（>900 评审）、测试文件 200–500 行（>800 评审）、单函数 20–80 行（>150 评审）、单份 L2 Skill 500–1000 Token（>1500 评审）、单次机械任务源码 1000–2000 行（>3000 评审）。
