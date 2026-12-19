# Feature Skill: 按 `changeId` 基线差分、8 态验证证据与 HMR 归属校验

- **覆盖路径**: `packages/core/src/verifier/`（`baseline-verifier.ts` 公共入口 + `verification-plan.ts` / `hmr-attribution.ts` / `summary-verdict.ts` / `change-verifier.ts`；`external-evidence.ts` 公共入口 + `invariant-matcher.ts` / `vitest-parser.ts` / `evidence-bundle.ts` / `openapi-diff.ts` / `evidence-dimensions.ts`）, `packages/daemon/src/verification-session-store.ts`, `packages/daemon/src/hmr-observation-timeout.ts`, `packages/protocol/src/verification.ts`, `packages/overlay/src/runtime-observer.ts`, `packages/overlay/src/external-session-observer.ts`, `packages/overlay/src/crash-rescue.ts`, `packages/overlay/src/overlay-app.ts` + `overlay-state.ts` / `overlay-session-sync.ts` / `overlay-renderer.ts` / `overlay-styles.ts` / `overlay-drawer-sections.ts` / `overlay-editors-section.ts` / `overlay-edit-transactions.ts`, `packages/vite/src/hmr-bridge.ts`
- **关联 Skill**: `layer-boundaries.md`, `rollback-and-permissions.md`

## 1. 核心设计决策与约束（Why & Invariants）

- **按 `changeId` 建立改前基线差分**：每次修改分配独立 `changeId`，绑定改前 `documentId`、页面代次（`pageGeneration`）、`expectedFiles` 与基线诊断指纹集合（`existingFingerprints`），绝不把改前已存在的历史报错误报为本次回归，也不在超时后复用改前旧状态。
- **8 态 `VerificationStatus` 严格枚举（历史文档将前两态合并表格简称“7 态”，实际代码为 8 个显式状态）**：
  - 观测环境维度：`no_browser_connected` / `multiple_tabs`（无连接或多标签未绑定目标时，**绝不报 0 错误**）；
  - 等待生命周期维度：`waiting_for_runtime`（已写盘等待确认）/ `hmr_timeout`（截止时间内未确认）；
  - 结论维度：`applied_unverified`（无基线）/ `regression_detected`（相对基线新增硬错误或疑似布局异常）/ `checks_passed`（约定检查未见新增异常，**绝不等同于视觉效果或产品需求已通过**）/ `inconclusive`（导航竞争、目标标签断连或观测不完整）。
- **HMR `expectedFiles` 精确根路径归属与终端观测持久化红线（时间在后 ≠ 因果归属，TTL 过期 ≠ 丢失已确认观测）**：
  - `RuntimeObservation.appliedFiles` 携带 Vite HMR 报告的更新文件；`evaluateHmrFileAttribution` 与 `RuntimeObserver.matchesActiveExpectedFiles` 均须采用**基于项目根目录的精确路径比对**，**严禁**对不同目录的同名文件做盲目 `.endsWith("/" + expected)` 后缀匹配；
  - `/@fs/<abs>` 绝对路径仅在已知 `projectRoot` 且解析后严格落于 `projectRoot` 内时允许匹配，缺少 `projectRoot` 时降为 `inconclusive`（`fileAttribution: "unprovable_absolute_path"`）；
  - `baseline.expectedFiles` 为空时不得视为匹配，必须降为 `inconclusive`（`fileAttribution: "no_expected_files"`）；外部 Agent 验证（`origin: "external_agent"`）缺少 `appliedFiles` 时必须降为 `inconclusive`（`fileAttribution: "unverified_missing_files"`）；
  - 若 `!crossedFullReload` 且 `appliedFiles` 与 `expectedFiles` 无精确匹配，**严禁**判定 `checks_passed` 或归因无关错误，必须保持 `waiting_for_runtime` 且 Daemon 不得提前取消 HMR 超时定时器；
  - **终端观测持久化红线**：`ChangeVerifier.evaluateCore` 仅在 `connectedTabIds.length === 0 && !(baseline && input.observation)` 时返回 `no_browser_connected`；一旦某 `changeId` 已同时捕获基线与浏览器观测（`checks_passed` 或 `regression_detected`），后续标签心跳超过 30s TTL 或关闭标签时，**绝不可覆盖或丢失已确认的浏览器证据**。
- **多维证据汇总与只读测试/契约摄取（`summaryDimensions` + `external-evidence.ts`）**：
  - `ChangeVerifier.evaluate` 输出 6 维 `MultiDimensionalVerificationSummary`（`static_compile` / `frontend_runtime` / `external_tests` / `api_contract` / `invariants` / `write_audit`）与明确 `overallVerdict`（`passed` / `failed` / `incomplete` / `inconclusive`）及 `blockingReasons`；
  - **绿色浏览器绝不掩盖失败测试/契约/不变量**：当 `frontend_runtime: "passed"` 但关键测试或 OpenAPI 契约失败时，`overallVerdict` 必须为 `"failed"`；
  - `ingestExternalCheckReport` 强制核对 `worktreeRoot` 与实时磁盘 SHA-256（`fileHashes`），并执行 `reportStartTimeMs` / `startedAt` / `fileMtimesMs` 对比实时磁盘 `mtimeMs` 的二次防伪校验；改码后重算新哈希拼旧 `vitestJson`、篡改磁盘 `mtime` 或时间戳自相矛盾一律降级为 `stale_report_timestamp`（`inconclusive`），过期报告（`stale_file_hash`）、错 Worktree（`worktree_mismatch`）或畸形/摘要不匹配包（`malformed`）一律降级为 `inconclusive`，绝不计入通过；`invariants` 维度严格只消费**最新一份**经实时核验的测试报告，绝不回退旧报告或残留历史失败。
  - **原子证据打包（v0.3 M1）**：`packEvidenceBundle` / `parseEvidenceBundle`（`@pev/core`）与 `pev report pack`（`@pev/daemon`）严格只读且零 Shell 执行，原子绑定 `worktreeRoot`、`fileHashes`、`fileMtimesMs`、`startedAt`、`reportedAt`、`reportStartTimeMs`、`vitestJson` 与规范 SHA-256 `bundleDigest`；在 `--stdin` 管道模式下于测试启动瞬间采样 `preRunFileHashes`，拦截运行中改码（`MID_RUN_FILE_MODIFIED`）。
  - **v0.3 M1.1 已落地并回归锁死的 4 条防假绿红线（见 docs/pev-architecture-v0.3.md 第 3 节）**：
    1. **`VerificationPlan` 前置注册**：外部验证会话创建时立即注册关联 `requiredDimensions` / `requiredInvariants`，顶层判定严格遵循 `failed > inconclusive > incomplete > passed`，**单独 `write_audit = passed` 绝不可导致整体 `passed`**，且纯后端变更不因无浏览器而被误阻断；
    2. **统一 `matchTestToInvariant`**：同时声明 `testId` 与 `testFile` 时必须逻辑与（`AND`），声明 `testId` 禁止退化整文件匹配且禁止 `.includes()` 模糊子串匹配，目标测试 `skipped` 或缺失绝不可判 `passed`；
    3. **完整 Vitest 报告完整性**：必须检查 `success === false`、`numFailedTestSuites > 0`、空断言套件初始化失败、runner errors 及统计与断言明细矛盾；
    4. **方向敏感 OpenAPI 兼容检查**：响应必填字段改为可选必须判 Breaking；对暂不支持的嵌套/数组/枚举/组合 Schema 须显式声明未覆盖边界，绝不把“未检查”报为 `passed`。
  - **v0.3 M1.2-1 纯拆分已完成**：两个原入口只做 barrel re-export，公共导出签名保持不变；函数实现分别迁入上述职责子模块，改动时不要再把大段逻辑塞回原入口，也不要改变公共导入路径。
  - **v0.3 M1.2-3 集中式会话存储与漂移失效已落地**：`VerificationSessionStore`（`packages/daemon/src/verification-session-store.ts`）统一收敛每个 `verificationId`/`changeId` 的 `session`、`plan`、`baselineRef`、`observation`、`observedFileHashes`、`externalEvidence`、`invariants`、`writeAudit`、`hmrTimer`、`baselineVersion` 与漂移历史，提供原子 `create / get / update / invalidateOnDrift / pruneExpired / dispose / disposeAll`。TTL 过期或容量淘汰时一次性取消定时器、释放 `baselineRef` 并调用 `ChangeVerifier.disposeChange(id)` 清空全部 5 张内部 Map，仅留有界轻量 tombstone（保证淘汰后查询仍返回 `overallVerdict: "inconclusive"` 与 `evidenceLifecycle: "expired"`，绝不泄漏资源也不误判通过）。二次改码触发磁盘或显式漂移时，`ChangeVerifier.supersedeExternalEvidence` 将受影响记录标记 `lifecycleStatus: "superseded"`（并在组合测试+契约记录上按 `supersededDimensions` 精确隔离未漂移契约），区分历史证据与当前活跃证据（`getActiveExternalEvidence`），并确保仅重新观测浏览器或仅运行 `write_audit` 无法绕过已失效的必要不变量测试。
- **v0.3 M1.2-4 未覆盖基线诚实降级**：当 `WriteAuditReport.uncoveredBaselineFiles` 非空（文件因内容预算/元数据预算 `budget_exceeded`、过大、读错或（仅未 pin 存储层快照）LRU `evicted` 未采集基线）时，`write_audit` 维度必须降级为 `inconclusive`（绝不把“未采集”报成“未修改/passed”）；存在硬违规则仍按第一优先级判 `failed`。活跃外部验证会话快照自 follow-up 起 `pinned:true`，不得再以“会被新会话 LRU 淘汰”描述；若预算不足则 `baselineCoverage.uncoveredFiles` 必须列 `budget_exceeded` 且 `baselineCoverage` 新增 `diskReadAttempts`/`metadataEstimatedBytes`/`accountedMemoryBytes`（可选字段，向后兼容）。
  - **v0.3 M1.2-5 Overlay 拆分已落地**：HMR 事件处理、超时计时与观察上报由 `overlay-session-sync.ts` 的 `OverlaySessionSync` 负责，`RuntimeObserver.matchesActiveExpectedFiles` 归属过滤逻辑原样保留；状态集中在 `overlay-state.ts`，抽屉在 `overlay-drawer-sections.ts` / `overlay-editors-section.ts`，编辑事务在 `overlay-edit-transactions.ts`，`overlay-app.ts` 仅做协调。新增 overlay 模块严禁引入 `node:*`（`dist/boot.js` 构建扫描兜底），公共导出仍从 `overlay-app.ts` 透出。
  - **v0.3 M1.2-6 外部会话真实浏览器自动观测已落地**：
    - **无占位基线**：`beginExternalVerification` 不再向 verifier 预置 `viewport {0,0}` / `existingFingerprints []`；有在线目标标签时 `browserBaselineStatus = pending_browser`，必须由 Overlay 经 Cookie+CSRF `/api/verify/baseline` 上传真实 `innerWidth/innerHeight` 与基线指纹后才 `ready`。未就绪时 `/api/verify/observe` 返回 409 `BASELINE_NOT_READY`；重复基线 write-once 幂等返回原值；`expectedFiles` 由 Daemon `watchedFiles` 权威锁定；基线指纹清洗去重并封顶 512 条。无在线目标标签的头部/后端会话为 `not_applicable`，不等待不存在的浏览器。
    - **Overlay 自动观测与竞态**：`ExternalSessionObserver` 从心跳 `pendingExternalSessions` 严格按绑定 tab 接收会话，先上传真实基线再上报 observation；绝不设置 fast-path `activeChangeId`，也不启动 fast-path 5s `hmr_timeout`。`before_update`/`compile_error` 在记录新错误前捕获 pre-update 快照，短时缓冲（16 条 / 30s）可重放“会话创建后、心跳到达前”的 HMR；后续成功更新会过滤已解决 compile_error 与上一轮非基线错误，但仍保留基线指纹供 Daemon 差分。HMR 后异步运行时错误经 30ms 防抖补报。
    - **整页刷新与 HMR 重载**：`before_full_reload` 写入非敏感 `sessionStorage` 标记（tabId、旧 document/pageGeneration、pre-reload viewport/fingerprints、watched files 与活动外部会话），HMR 重载期间 `pagehide` **不得** DELETE 标签；新文档恢复同一 tabId 与 `pageGeneration + 1`，用 pre-reload 快照先上传基线，再上报 `crossedFullReload: true` 的 observation（归因为 `full_reload`）。未发现会话即发生的 reload 也按 `createdAt` 与 `reloadFiles` 竞态匹配；30s 后丢弃过期上下文。
  - **v0.3 稳定性加固（S1–S5）已落地并回归锁死**：
    - **S1 因果序号单调性与串行投递**：`RuntimeObservation.sequence` 携带 `(documentGeneration, updateRound, eventSeq)`，`VerificationSessionStore.trySetObservation` 按三元组严格单调接收、同序号幂等，并对无序号旧客户端禁止以冲突成功覆盖已知 `regression_detected`；`ExternalSessionObserver` 按会话串行排空投递，且 `compile_error` 轮次标记 `lastRoundUpdateApplied = false`，阻断 Vite 客户端随后打出的伴随 `console.error` 以 `updateApplied: true` 覆盖编译失败。
    - **S2 分批热更新逐文件版本记账**：不再在接收新观测时清空 `observedFileHashes`，改为按匹配文件增量合并；查询时对照 `baselineRef` 计算“实际已改但尚未经浏览器确认”的受关注前端文件差集（`unconfirmedModifiedFiles`），避免把“声明关注但未改动”的文件误判为遗漏，同时确保只确认 B 绝不放行未确认或二次改动的 A。
    - **S3 定向/通配整页刷新与活动列表解耦**：`PendingReloadMarker.externalSessions` 仅用于恢复订阅，不绕过 `reloadFiles` 精确路径归属；外部会话遇到无特定路径的通配整页刷新时，若目标文件尚未有已确认版本证据，必须降级为 `inconclusive`（`fileAttribution: "full_reload_unattributed"`），保留页面错误观测而不借通配刷新宣称生效。
    - **S4 编译错误来源归属**：`RuntimeEvent.sourceFile` 透传到 Daemon 与 Core（支持 Windows 盘符、`/@fs/` 与 `projectRoot` 内 POSIX 绝对路径）；文件明确且不匹配时保持 `waiting_for_runtime`（`compileErrorAttribution: "unrelated_file"`），不误伤无关会话；外部会话遇到无明确文件的编译错误时降级为 `inconclusive`（`compileErrorAttribution: "page_blocked_unattributable"`），区分“页面构建阻塞”与“本次回归”。
    - **S5 首次上报失败有界重试队列**：`ExternalSessionObserver` 区分“已入队”与“已确认”，将冻结快照与预更新基线快照放入有界队列（支持重试上限、TTL 过期清理与容量淘汰），传输异常时重放同一份快照并在超限时显式写入 `permanentFailure` 供诊断。
- **硬错误与疑似布局异常分栏隔离**：`suspected_layout_anomaly` 必须放入 `suspectedLayoutAnomalies`，与 `newErrors` 严格分栏展示。
- **独立引导与 Crash Rescue 诚实边界**：`<pev-overlay-root>` 与 `<pev-crash-rescue popover="manual">` 挂载在 `<html>` 下作为 `<body>` 的兄弟节点并隔离在 Shadow DOM 中；不宣称覆盖 Vite 进程崩溃或未配 `cspNonce` 的严格 CSP 宿主。

## 2. 常见踩坑记录（Gotchas）

- [2026-12] 2026-12-18 评审复现的 4 个 P0 假绿缺口（跳过目标测试+同文件他测通过、空断言套件初始化失败、OpenAPI 必填响应字段变可选、仅 `write_audit` 通过且未注册不变量）已在 v0.3 M1.1 修复并锁死；`examples/fullstack-checkout-probe/test/pev-evidence-vertical-slice.test.ts` 的 M1.1-6 组合负向回归在**同一会话**中依次验证四个缺口都不得放行。外部验证浏览器占位基线已在 **M1.2-6** 替换为真实 viewport/fingerprints 握手；任何直接调用 `observeVerification` 的旧测试必须先显式完成 baseline，不得回退占位默认值。
- [2026-12] 曾发现 `overlay-app.ts` 收到 `after_update` 时直接上报 `updateApplied: true` 且 `ChangeVerifier` 未校验 `baseline.expectedFiles`；随后又收紧了 `.endsWith("/" + expected)` 后缀匹配与 `expectedFiles: []` / `invariants` 旧报告聚合问题；在 T5 对照基准中进一步捕获到“标签 30s TTL 过期后 `connectedTabIds.length === 0` 覆盖已记录 `observation`”的真实 Bug 并已加回归单测锁死。
- 整页刷新或导航会更换 `documentId` 与 `pageGeneration`，`RuntimeObserver` 使用 `PEV_PENDING_RELOAD_STORAGE_KEY` 跨刷新追踪并标记 `crossedFullReload: true`；切勿把跨刷新事件静默吞掉或抹平为普通 HMR。
- Vite 6 / 7 / 8 内部 HMR 事件细节存在版本差异，所有订阅必须收口在 `packages/vite/src/hmr-bridge.ts` 虚拟模块并归一化为 `HmrBridgeEventKind`。
- `ChangeVerifier.evaluate` 对 `newErrors` 和 `suspectedLayoutAnomalies` 按 `event.fingerprint` 去重，新增事件类型时务必提供稳定、确定性的 `fingerprint`。

## 3. 验收与回归验证命令

- 8 态基线差分、HMR 文件归属、VerificationPlan 与外部证据回归：`pnpm --filter @pev/core test -- test/verifier/`
- Crash Rescue 与 Overlay 交互（含无关 HMR 噪声回归）：`pnpm --filter @pev/overlay test`
- HMR 桥与多标签全栈回归：`pnpm --filter @pev/example-react-vite-tw test -- test/e2e-full-stack.test.ts`
- 外部验证真实浏览器闭环（完整编辑→回归→恢复→整页重载 + HMR 抢跑心跳真实竞态 + S1–S5 双会话隔离与导航；需先 `pnpm build` 生成最新 `dist/boot.js`，系统需有 Chrome/Edge/Chromium）：`pnpm --filter @pev/example-fullstack-checkout-probe test -- test/real-browser-external-verification.test.ts test/real-browser-external-verification-race.test.ts test/real-browser-dual-session-stabilization.test.ts`
