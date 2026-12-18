# `@pev/protocol`

Point. Edit. Verify. 的**零依赖核心契约层**（types-only ESM 包），定义跨框架定位、确定性编辑事务、修改级运行验证、可注入端口边界与外部 Agent 集成的全部共享协议类型。

## 职责与架构边界

- **零运行时依赖**：`package.json` 不含任何 `dependencies`，不依赖 Node.js 运行时、浏览器 DOM、Vite、Overlay、Daemon、MCP 或 Agent 实现。
- **三层定位模型**：严格拆分源码锚点（`SourceAnchor`）、运行时 DOM 实例（`RuntimeInstance`）与可编辑能力（`EditCapability`），并将当前页观察到的实装实例数（`observedInstances`）与静态引用文件数（`staticReferrers`）独立报告。
- **可验证事务与分级回滚模型**：定义 UTF-16 字符下标（`Utf16Range`）、局部替换计划（`EditPlan`）、L1 事务日志（`TransactionJournalEntry`）、L2 快照警告（`L2SnapshotWarning`）与 L3 Worktree 隔离结果（`L3WorktreeResult`）。
- **诚实的运行态与权限契约**：明确定义验证状态枚举（`VerificationStatus`，区分 `checks_passed` 与人工视觉确认）及三层权限边界（`PermissionLayer`：`write_audit` / `backend_constraint` / `workspace_isolation`）。

## 导出契约（`src/index.ts`）

| 模块 | 关键导出类型 |
|---|---|
| `anchor.ts` | `AnchorConfidence`, `Utf16Range`, `SourceAnchor`, `ComponentFrame`, `RectSnapshot`, `RuntimeInstance`, `EditOperationKind`, `EditScopeKind`, `EditCapability` |
| `plan.ts` | `ResponsiveIntent`, `ReplaceClassTokenRequest`, `ReplaceStylePropertyRequest`, `ReplaceTextRequest`, `EditOperationPayload`, `PlanEditInput`, `EditPlan`, `PlanFailureCode`, `PlanResult`, `JournalEntryStatus`, `TransactionJournalEntry`, `ApplyErrorCode`, `ApplyPlanResult`, `UndoErrorCode`, `UndoResult` |
| `verification.ts` | `VerificationStatus`, `RuntimeDiagnosticKind`, `RuntimeEvent`, `ViewportSnapshot`, `RuntimeBaseline`, `RuntimeObservation`, `VerificationEvidence` |
| `ports.ts` | `FileSystemPort`, `SyntaxValidationResult`, `SyntaxValidatorPort`, `LocatedNodeCandidate`, `ResolvedSubTarget`, `UnresolvedSubTarget`, `AstNodeLocatorPort`, `DaemonRegistration`, `AgentCapabilities`, `AgentRequest`, `AgentRun`, `AgentBackend` |
| `session.ts` | `PevLocPayload`, `SelectionSnapshot`, `StaticImpactReport`, `HmrBridgeEventKind`, `HmrBridgeEvent`, `TabRegistration`, `DaemonHealthResponse`, `SessionBootstrapResponse`, `PermissionLayer`, `WriteAuditFindingKind`, `WriteAuditFinding`, `WriteAuditReport`, `L2SnapshotWarning`, `L3WorktreeResult` |

## 验证命令

```bash
pnpm --filter @pev/protocol typecheck
pnpm --filter @pev/protocol build
pnpm --filter @pev/protocol test
```
