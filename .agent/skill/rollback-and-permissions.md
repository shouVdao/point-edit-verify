# Feature Skill: L1/L2/L3 分级回滚模型与三层权限诚实边界

- **覆盖路径**: `packages/core/src/journal/`, `packages/integrations/agent-runner/`, `packages/protocol/src/session.ts`, `packages/protocol/src/ports.ts`
- **关联 Skill**: `anchor-utf16-patcher.md`, `mcp-and-audit.md`, `security-loopback-auth.md`

## 1. 核心设计决策与约束（Why & Invariants）

- **双作者并发反例（为什么无隔离目录绝不可承诺自动单文件回滚）**：
  - 在同一可写目录中发生 `T0: A → T1: Agent 改 B → T2: 用户在 IDE 改 C → T3: Agent 改 D` 时，即使最终磁盘哈希等于 `D`，也无法发现用户在 T2 的改动；盲目回滚到 `A` 会直接丢失用户代码。
- **按隔离强度分级承诺（严禁越级承诺）**：
  - **L1（PEV 快通道核心）**：事务日志记录 `beforeContent` 与 `afterHash`；仅当当前磁盘 SHA-256 仍等于 `afterHash` 时才允许精确恢复前像，否则返回 `CONCURRENT_MODIFICATION_CONFLICT` 保留现场。处于 `unknown` 状态的损坏/半写入日志禁止自动重放或自动撤销。
  - **L2（非隔离外部 Agent）**：`L2WorkspaceSnapshotManager` 仅提供工作区快照差分与备份恢复；恢复前**必须**附带 `L2SnapshotWarning` 明示可能撤销期间用户修改，严禁宣称“安全归因单文件回滚”。
  - **L3（独立 Git Worktree 隔离）**：`WorktreeIsolatedAgentBackend` 默认关闭，必须显式传入 `isolationGatePassed: true` 才解锁 Spawn；`inspectRun` 返回的 `L3WorktreeResult` 固定标明 `mergeRequiresReview: true`，合并回主分支前始终需人工审阅与解冲突。
- **三层权限表述诚实性校验（`validatePermissionClaim`）**：
  - `write_audit`（事后检测）：**严禁**宣称 `enforcesBeforeExecution: true`；在 v0.3 M1.2-4 下，若共享会话基线因全局预算/单文件上限/LRU 淘汰未能覆盖部分审计文件，`WriteAuditReport.uncoveredBaselineFiles` 必须显式披露未覆盖路径，且 `write_audit` 维度降级为 `inconclusive`（绝不把“未采集”报成“未修改”）；
  - `backend_constraint`（后端约束）：仅在 `verifiedByNegativeTest: true`（目标 CLI 版本经负向测试验证）时方可标称事前拦截；
  - `workspace_isolation`（工作区/OS 隔离）：校验通过时必须附带 `WORKSPACE_ISOLATION_REVIEW_NOTE`，提示最终产出仍须人工审阅后合并。
- **浏览器心跳协议扩展不改变回滚/权限语义（v0.3 M1.2-6）**：`packages/protocol/src/session.ts` 的 `TabHeartbeatResponse` 仅增量增加可选 `pendingExternalSessions` 元数据，供同源 Overlay 自动完成外部会话基线握手；它不携带凭据、不授予写权限，也不改变 L1/L2/L3 分级回滚或 `write_audit` 事后边界。浏览器观测 `checks_passed` 绝不等于回滚承诺或最终人工签核。

## 2. 常见踩坑记录（Gotchas）

- `WorktreeIsolatedAgentBackend` 与 `GitWorktreeIsolator` 调用 `git` 或外部 CLI 时一律强制 `execFile(..., { shell: false })`，并在运行前经 `detectCredentialInArgv` 扫描参数，拒绝通过命令行参数传递 API Key / Bearer Token。
- 在非隔离工作区测试中修改 L2/L3 行为时，务必用 `dual-author-isolation-probe.test.ts` 验证 `A→B→C→D` 反例，绝不可为了“让自动回滚跑通”而放宽哈希或隔离检查。
- Git Worktree 中的路径解析必须以当前 Worktree 根为基准，禁止拼接主仓库绝对路径。
- 如需扩展心跳响应，维持“只增可选字段”的兼容策略，不把 MCP token、Cookie、CSRF 或 Skill 正文塞入响应；回滚/权限判断仍必须来自各自证据维度，不得借用 `pendingExternalSessions` 或浏览器上报替代权限校验。
- [2026-12] 在 Windows 下全量并行运行 `pnpm -r test` 时，`packages/integrations/agent-runner/test/agent-runner.test.ts` 的 Git Worktree 子进程用例曾因 4 次串行 `git config` 与合并两条 cancel 用例导致偶发超过 5000ms；现已改为单次写入 `.git/config`、拆分 `cancel(runId)` 与 `AbortSignal` 独立用例，并将默认 `pnpm test` 分组为 `test:unit` + 限并发 `test:integration`（`--workspace-concurrency=2`），同时保留 `test:parallel-stress`（`pnpm -r test`）作为全并行压力回归，未调大 Vitest 默认超时。

## 3. 验收与回归验证命令

- 双作者并发反例与 L3 隔离探针：`pnpm --filter @pev/core test -- test/dual-author-isolation-probe.test.ts`
- L1 文件日志与撤销冲突：`pnpm --filter @pev/core test -- test/node-fs-and-journal.test.ts`
- L2 快照与事后写入审查：`pnpm --filter @pev/core test -- test/workspace-snapshot-and-audit.test.ts`
- AgentBackend 决策门、凭据检测与权限校验：`pnpm --filter @pev/agent-runner test`
