# `@pev/agent-runner`

Point. Edit. Verify. 的**可选 `AgentBackend` 集成与权限诚实性边界层**（位于 `@pev/core` 之外，绝不反向侵入 Core 依赖），实现默认的 Pull-only 后端、受隔离决策门保护的 L3 Git Worktree 后端，以及三层权限表述校验器。

## 职责与安全边界

- **v0.1 默认 Pull-only 策略**：`PullOnlyAgentBackend` 实现 `AgentBackend` 接口并声明 `supportsSpawn: false`，拒绝拉起外部子进程，引导开发者通过 `pev mcp` 接入现有 Coding Agent 会话。
- **L3 独立 Git Worktree 隔离（受决策门控制）**：
  - `WorktreeIsolatedAgentBackend` 要求显式传入 `isolationGatePassed: true` 才会解锁 Spawn（否则拒绝执行并提示回退 Pull 模式）；
  - 每次运行在独立 Git Worktree 中执行，确保主工作区不被 Agent 直接写入（通过 `inspectRun` 返回 `L3WorktreeResult`，固定标记 `mergeRequiresReview: true`，合并回主分支前仍需人工审阅与解冲突）；
  - 所有 `git` 与外部 CLI 调用严格使用 `execFile(..., { shell: false })` 参数数组；运行前由 `detectCredentialInArgv` 扫描参数列表，拒绝任何包含 API Key、Bearer Token 或凭据标志的 CLI 参数。
- **三层权限表述诚实性校验（`validatePermissionClaim`）**：
  - `write_audit`（事后检测）：严禁宣称 `enforcesBeforeExecution: true`；
  - `backend_constraint`（后端约束）：仅当 `verifiedByNegativeTest: true`（经对应 CLI 版本负向测试验证）时才允许宣称事前拦截；
  - `workspace_isolation`（工作区隔离）：校验通过的同时附带 `WORKSPACE_ISOLATION_REVIEW_NOTE`，提示最终差异仍需人工审阅后合并。
- **依赖范围**：仅依赖 `@pev/protocol` 与 `@pev/core`；不依赖 Vite、Overlay、Daemon 或 MCP。

## 主要导出 API（`src/index.ts`）

- **三层权限诚实性校验**：`WORKSPACE_ISOLATION_REVIEW_NOTE`, `validatePermissionClaim` (`PermissionClaim`, `PermissionClaimValidationResult`)
- **Pull-only 默认后端**：`PULL_ONLY_SUMMARY`, `PullOnlyAgentBackend`
- **L3 Worktree 隔离后端与凭据参数检测**：`WorktreeIsolatedAgentBackend`, `detectCredentialInArgv` (`CredentialDetectionResult`, `WorktreeBackendOptions`)

## 测试命令

```bash
pnpm --filter @pev/agent-runner test
```
