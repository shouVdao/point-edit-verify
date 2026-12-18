# `@pev/core`

Point. Edit. Verify. 的**纯逻辑编辑事务引擎**（Core Engine），负责锚点校验与唯一重定位、能力评估与 `EditPlan` 生成、UTF-16 `MagicString` 无损局部写盘、L1 冲突安全撤销日志、L2/L3 隔离辅助、事后写入审查、Oxc 静态 Import 图与按 `changeId` 建基线的运行态差分验证。

## 职责与依赖边界

- **严格分层隔离**：仅依赖 `@pev/protocol`、`magic-string`、`oxc-parser`；**零依赖**浏览器 DOM、Vite、Overlay、Daemon、MCP 或外部 Agent Runner。
- **端口注入**：通过 `FileSystemPort`、`AstNodeLocatorPort`、`SyntaxValidatorPort` 解耦真实磁盘与框架解析器，全部核心事务逻辑均可纯内存确定性单测。
- **局部事务保障**：写前二次核对文件 SHA-256 哈希与 `expectedText`，先落盘 L1 前像日志（`pending`），再通过 `MagicString` 局部替换并经 `OxcSyntaxValidator` 校验写后语法合法性，最后更新为 `committed` 并记录 `afterHash`；L1 撤销仅在当前磁盘哈希等于 `afterHash` 时执行，否则返回 `CONCURRENT_MODIFICATION_CONFLICT` 保留现场。
- **双入口导出**：
  - `@pev/core`：完整核心引擎（Node 端 / Daemon / 适配器 / 单测使用）；
  - `@pev/core/loc`：无 Node 依赖的浏览器与 Node 通用 `data-pev-loc` 编解码子路径。

## 主要导出 API（`src/index.ts`）

- **工具与路径白名单**：`sha256`, `utf8ByteOffsetToUtf16Index`, `escapeJsxText`, `PathEscapeError`, `normalizeAndContainPath`
- **定位校验与重定位**：`verifyOrRelocateAnchor` (`AnchorVerificationResult`)
- **能力分析、计划与静态引用图**：`evaluateEditCapability` (`EvaluateCapabilityInput`), `createEditPlan` (`EditPlannerDeps`), `StaticImportGraph`
- **事务写盘与语法校验**：`EditTransactionEngine` (`TransactionEngineDeps`), `OxcSyntaxValidator`
- **分级日志、快照、隔离与写入审查**：
  - L1：`InMemoryJournalStore`, `FileJournalStore` (`JournalStore`)
  - L2：`L2WorkspaceSnapshotManager` (`L2SnapshotDiff`, `L2RestoreResult`)
  - L3：`GitWorktreeIsolator` (`CreateWorktreeOptions`, `CreatedWorktree`)
  - 事后审查：`auditWorkspaceChanges` (`AuditWorkspaceChangesInput`)
- **修改级验证器**：`ChangeVerifier` (`EvaluateVerificationInput`)
- **文件系统端口实现**：`InMemoryFileSystemPort`, `NodeFileSystemPort`
- **`data-pev-loc` 编解码（亦见 `@pev/core/loc`）**：`PEV_LOC_ATTR`, `PEV_LOC_PREFIX`, `encodePevLoc`, `decodePevLoc`, `pevLocToAnchor`, `anchorToPevLoc`

## 测试命令

```bash
pnpm --filter @pev/core test
```
