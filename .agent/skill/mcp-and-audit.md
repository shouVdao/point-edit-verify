# Feature Skill: 只读 MCP Pull 桥、事后写入审查与 `.agent/skill` 扩展规范

- **覆盖路径**: `packages/integrations/mcp/`, `packages/daemon/src/mcp-handler.ts`, `packages/daemon/src/context-router.ts`（公共外观）及 `feature-map-validator.ts` / `feature-matcher.ts` / `skill-content-loader.ts`, `packages/daemon/src/evidence-ingestion.ts`, `packages/daemon/src/audit-coordinator.ts`, `packages/daemon/src/verification-session-store.ts`, `packages/daemon/src/workspace-baseline-store.ts`, `packages/daemon/src/report-packer.ts`, `packages/protocol/src/context.ts`, `packages/core/src/journal/write-audit.ts`, `.agent/skill/`, `scripts/check-memory-sync.mjs`
- **关联 Skill**: `security-loopback-auth.md`, `rollback-and-permissions.md`, `layer-boundaries.md`

## 1. 核心设计决策与约束（Why & Invariants）

- **零写盘、零命令执行的只读/事后/观测 MCP 契约（现已同步 8 工具 + Schema 深度一致性单测）**：
  - 当前同步注册于 `packages/integrations/mcp/src/tools.ts` 与 `packages/daemon/src/mcp-handler.ts` 的 8 个工具：`pev_get_selection`, `pev_get_impact`, `pev_get_verification`, `pev_get_journal`, `pev_audit_changes`, `pev_get_feature_context`, `pev_begin_external_verify`, `pev_ingest_check_report`，全部声明 `readOnlyHint: true, destructiveHint: false, openWorldHint: false`，并由 `expect(PEV_DAEMON_MCP_TOOLS).toEqual(PEV_MCP_TOOLS)` 持续防漂移。
  - **严禁**通过 MCP 暴露通用文件写入、Shell 执行或跳过人工审批的自动合并接口；`VerifiableInvariantRef.verification.executableByPev` 严禁为 `true`，`command` 仅作人工参考文本。
- **可选模式真实门禁（`PevModesConfig` + `--enable-mode` + `GET /health`）**：
  - 默认 Core Mode 下 `headlessContext` / `contractAndTestEvidence` / `backendRuntimeObservability` 均为 `false`；
  - `headlessContext: false` 且无浏览器标签/选区时，`pev_get_feature_context` 返回 `MODE_DISABLED (headlessContext)`；
  - `contractAndTestEvidence: false` 时，`pev_ingest_check_report` 返回 `MODE_DISABLED (contractAndTestEvidence)`；
  - `backendRuntimeObservability: true` 直接抛出 `MODE_NOT_IMPLEMENTED`（尚未实现，绝不假装生效）。
- **严格 `feature-map.json` 校验与 MCP 参数可用性红线**：
  - `validateFeatureMapConfig` 与 `scripts/check-memory-sync.mjs` 保持严格规则一致：强制拦截未知顶层/规则/不变量/验证字段、重复 `rule.id` / `invariant.id`、非法 `source`/`severity`/`verification.type`、越界路径与 `executableByPev: true`，不再静默吞掉配置拼写错误。
  - `pev_ingest_check_report` 支持推荐的 2 参数原子证据包模式 `{ changeId, evidenceBundleFile }`（由 `pev report pack` 生成，可选叠加 `contractFile`）及 `reportFile` 原始 Vitest JSON 路径摄取，同时 100% 向后兼容旧内联字段（`source`、`worktreeRoot`、`fileHashes`、`reportedAt`、`vitestJson`、`tests`、`contractCheck`、`contractFile`）。`source` 字段在 JSON Schema 声明 `enum: ["vitest_json", "openapi_diff", "structured_report"]`，参数校验报错逐字段指明缺失/冲突字段与合法枚举；`evidenceBundleFile` 与 `reportFile` 强制词法 + `lstat` 禁符号链接 + `realpath` 限制在项目根内且只读（永不读取 `.git/**`、`.pev/daemon.json` 或 `.pev/journal/**`，`.pev/` 内仅允许 `.pev/reports/*.json`），仍保持零写盘、零 Shell 执行。
- **解耦与发现机制**：
  - `@pev/mcp` 仅依赖 `@pev/protocol`，作为无状态 `stdio` JSON-RPC 2.0 转发桥与 Streamable HTTP 客户端（`MCP_PROTOCOL_VERSION = "2025-03-26"`）。
  - `discoverRunningDaemon` 从 `cwd` 向上查找 `.pev/daemon.json`，核对 PID 存活后请求 `http://127.0.0.1:<port>/health`（`redirect: "error"`）校验 `pid` 与 `nonce`；未运行时返回明确 `DAEMON_NOT_RUNNING_GUIDANCE`。
  - `packages/integrations/mcp/src/tools.ts` 与 `packages/daemon/src/mcp-handler.ts` 的工具清单定义必须保持严格同步。
- **事后写入审查诚实边界（v0.2 扩展分级 Memory-Sync）**：
  - `auditWorkspaceChanges` 固定标记 `permissionLayer: "write_audit"` 并附 `POST_HOC_AUDIT_DISCLAIMER`；检测 4 类硬审阅项（`out_of_scope_write`, `manifest_or_lockfile_modified`, `test_deleted`, `unsafe_type_escape`）及可选分级 advisory 项 `skill_sync_suggested`（`syncTier: "invariant" | "advisory"`，不导致硬失败）。
- **`.agent/skill` 确定性上下文路由与安全边界（v0.2 已实现；v0.3 M1.2-2 分层缓存已落地）**：
  - `packages/daemon/src/context-router.ts` 按当前 `projectRoot`（天然兼容 Git Worktree）解析 `.agent/skill/feature-map.json`，支持 `file` / `owner_chain` / `route` / 1-hop `StaticImportGraph`（`source: "static_analysis"`）。
  - 强制词法 `normalizeAndContainPath` + `realpath` 双重 containment（防御符号链接/Windows Junction 逃逸）、仅允许 `skillDir` 内 `.md`、配额上限（默认最多 5 份、单文件 16 KiB、总量 48 KiB、UTF-8 安全截断）、固定标注 `trustLevel: "repo_advisory"` 与双层真相提示。
  - 浏览器通道（`/api/selection` 与 Overlay）仅透传 `SelectionFeatureContextSummary` 元信息，**严禁**暴露原始 Skill 正文。
  - `pev_begin_external_verify`（`PevDaemon.beginExternalVerification` 现为异步）通过 `WorkspaceBaselineStore` 异步增量捕获**共享内容寻址会话基线快照**（内容预算 `maxTotalBytes` 64 MiB + 元数据预算 `maxMetadataBytes` 64 MiB 分账；**活跃外部会话以 `pinned:true` 固定，预算不足时报 `budget_exceeded` 而不是淘汰活跃基线**；未 pin 的存储层快照仍可 LRU 淘汰；优先采集 `watchedFiles`、单文件上限 2 MiB、跳过符号链接/Junction 并拦截 `.pev`/`.git`、通过 `baselineCoverage` 的 `captured*/reused/read/diskReadAttempts/metadataEstimatedBytes/accountedMemoryBytes/uncoveredFiles` 透明上报），并交由集中式 `VerificationSessionStore` 管理（TTL 10 分钟、上限 64 条、dispose 时释放 pin 零泄漏），零磁盘写入、零命令执行；后续同一 Daemon 进程上多轮变更的 `pev_ingest_check_report(contractFile)` OpenAPI diff 与 `pev_audit_changes(changeId)` 严格基于本次会话快照比对（若基线未覆盖或（仅未 pin 的旧路径）被 LRU 淘汰，则诚实降级 `inconclusive` 并列出 `uncoveredBaselineFiles`，绝不把“未采集”误当“未修改”），未传 `changeId` 时仍回退 Daemon 启动基线保持兼容。
  - **v0.3 M1.1-5 已落地**：`pev_begin_external_verify` 创建会话时提前从 `feature-map.json` 解析关联不变量并建立 `VerificationPlan`；只上传 `pev_audit_changes` 的 `write_audit = passed` 不能使整体 `passed`。`pev_ingest_check_report` 也通过一次批量 `resolveFeatureInvariants({ files })` 解析所有 watched/hashed 文件，再按需注册不变量。
  - **v0.3 M1.2-2 / M1.2-3 / M1.2-4 已落地**：
    - `ContextRouter` 分层接口（M1.2-2）：`loadValidatedFeatureMap` / `resolveFeatureMetadata` / `resolveFeatureInvariants` / `resolveFeatureContent` 按 `projectRoot` 隔离缓存并逐次 `realpath + dev/ino/size/mtimeMs/ctimeMs` 复核，`includeContent: false` 零正文 I/O、零哈希（省略 `fileHash`/`title`，保留 `byteLength`）；
    - 集中式 `VerificationSessionStore` 与漂移失效（M1.2-3）：统一持有每个会话的 `plan`、`baselineRef`、`observation`、`externalEvidence`、`invariants`、`writeAudit`、`hmrTimer` 与漂移记录，支持 `create / get / update / invalidateOnDrift / pruneExpired / disposeAll`，淘汰零泄漏并保留有界过期 tombstone；二次改码自动将旧证据标为 `superseded`（不复用旧绿灯）；
    - 共享增量异步 `WorkspaceBaselineStore`（M1.2-4 + follow-up + S6/S7 + F5 闭环）：按 SHA-256 共享只读内容池、核对 `realpath + dev/ino/size/mtimeMs/ctimeMs` 增量复用、`refCount` 与内/元数据双预算 + 未 pin 快照 LRU 防并发重入竞态、全异步 I/O 不阻塞事件循环；follow-up 修复了活跃会话未 pin 被淘汰（F3）、跨 watch 集合 cache thrash（F4 由 pin 共享 blob 消除）、并发提交导致 uncovered 路径集合不确定（F7，现按 priority→sorted 路径确定提交）、统计口径（F8，`totalDiskReadAttempts`/`diskReadAttempts` 另计）；F6 改为内容/元数据双预算并压缩 uncovered 诊断（不再为每条写 `{path,reason,sizeBytes}` 对象）；**S6** 将目录遍历阶段未覆盖项先本地暂存，在统一汇总全部候选路径后先同步执行 `ensureBudgetFor(0, requiredMinMetadataBytes)` 取额，不足时抛出 `BaselineMetadataBudgetError` 并保持零残留记账（不再静默突破 `maxMetadataBytes`）；**S7** 引入 `storeGeneration` 代次栅栏与 `signal?: AbortSignal`，`PevDaemon.stop()` 依次执行“拒新工作并中止在途捕获 → 关监听 → 排空 `inFlightOperations` → 统一释放 `sessionStore` / `baselineStore` / `issuedPlans` / 锁文件”，并发/重复停机幂等，迟到快照自动 `release()` 且不会在停机或重启后重新出现；**F5 闭环**新增并发 BFS 子目录 `realpath`、受 `maxMetadataBytes` 记账（`160 B/path`、Step 0 优先淘汰）的 `uncachedMeta` 与 O(1) `pinnedRetainedBytes`/`pinnedReleaseSeq` 并发释放回退，消除 10k×64 全部 113,904 次 warm 重复读盘（`123,904 → 10,000`），且严守实时逐文件 `lstat+realpath` 包含校验不退让。`ExternalVerificationSession.baselineCoverage` 透明披露未覆盖文件及新增元数据/尝试读盘字段。
  - **v0.3 M1.2-5 已落地（daemon 拆分）**：`daemon.ts` 现仅保留生命周期与 facade 委托；`daemon-options.ts` 负责默认值 / 随机 token / 模式校验（含 `MODE_NOT_IMPLEMENTED` 拒启），`daemon-runtime.ts` 组装 fs / verifier / sessionStore / baselineStore / EditCoordinator，`external-verification-coordinator.ts` 承载 `beginExternalVerification` 的路径归一化 + 共享基线捕获 + VerificationPlan 注册，`feature-context-query.ts` 承载只读 Feature Context 查询（`modes.headlessContext` 门禁），`hmr-observation-timeout.ts` 承载 HMR 超时观测，`workspace-scan.ts` 承载导入图与启动基线扫描。公共导出与行为不变，改动请落到对应模块，勿回灌 `daemon.ts`。
  - **v0.3 M1.2-6 已落地（真实浏览器自动观测）**：`pev_begin_external_verify` 不再向 verifier 预置占位 `viewport {0,0}` / 空 `existingFingerprints` 基线；单连通标签（或显式且已在线的 tabId）自动绑定为 `browserBaselineStatus: "pending_browser"`，无在线目标标签的头部/后端会话保持 `not_applicable` 且不等待 Overlay。浏览器经既有心跳通道拿到非敏感 `pendingExternalSessions` 后，自动经 Cookie+CSRF `/api/verify/baseline` 回传真实 viewport 与基线指纹；未完成该握手前 `/api/verify/observe` 返回 409 `BASELINE_NOT_READY`，不再可能用占位基线误判通过。MCP 工具数量与只读/事后边界未变，新逻辑不新开写盘或命令执行入口。
  - **后续演进（2026-12-20 双档全量闭环）**：`M1.2-7` 微基准与 F3/F4/F5/F6/F7/F8 已闭环——F5 在零安全退让下已达 Windows NTFS 逐文件 `realpath` 物理下限（`10k×64` 读盘 `123,904 → 10,000`，`UV_THREADPOOL_SIZE=16` 下 warm p50 `1,459.9 ms`，不作 10k 亚秒承诺）。`M2` 正式 2×2（144/144）已裁决 **`FAIL`**（PEV `product_false_pass = 0`，不触发 M3/V04-1）；`M2-R-3` 72/72 双档三臂实证均已 **`PASS`**（总体通过 `75.0% → 87.5%`，适用遗漏 `14.2% → 5.4%`，误迁移 `0.0%`，`C/A=1.38×`；因 M2 `FAIL` 故 `V04-1` 继续阻断）；`M2-5` 符号级路由 48/48 真实 LLM A/B 试点双档与合并一致裁决 **`do_not_adopt`**（总 Token 倒增 `+2.3%`，强档 `+2.0%`、弱档 `+2.4%`），不替换默认文件级 `ContextRouter`。
  - Reference Skill（设计蒸馏）与 Feature Skill 严格隔离目录（前期位于 `docs/reference-skills/`，未来 `.agent/reference/`），固定标注 `reference_advisory`，默认不自动注入普通 Bug 修复，严禁自动升格为项目规范或绕过 `feature-map.json` Schema v1。

## 2. 常见踩坑记录（Gotchas）

- [2026-12] T2–T5 真实 Agent 对照基准曾因 `pev_ingest_check_report` 缺少 `source` enum 且返回泛化 `-32602` 报错，导致 4 组实验累计产生 42 次参数盲探失败；新增或调整 MCP 参数校验时务必在 JSON Schema 声明 `enum` 并返回指明具体字段和合法枚举的报错信息。
- 新增或修改 MCP 工具 schema 时，容易只改 `packages/daemon/src/mcp-handler.ts` 而漏改 `packages/integrations/mcp/src/tools.ts`（或反之）；两处必须同步更新并保证 `expect(PEV_DAEMON_MCP_TOOLS).toEqual(PEV_MCP_TOOLS)` 通过。
- `discoverRunningDaemon` 请求 `/health` 必须保持 `redirect: "error"`，防止异常本地代理重定向窃取上下文；且 `mcpToken` 只能发往 `127.0.0.1` 的 `/mcp` 端点，绝不可发给 `/health`。
- `ACTIVE_TEST_CASE_PATTERN` 特意排除了 `regex.test(...)` 这类成员调用，修改正则时勿破坏此排除逻辑以免误报。
- `MatchedFeatureSkill.fileHash` 在 M1.2-2 后为可选：`includeContent: false`（包括 `resolveSelectionFeatureSummary` 的浏览器元信息通道）必须省略正文/哈希/标题，这是防无效 I/O 的设计约束；不要为“让类型总有值”而重新在元信息路径读取 Skill。若需要哈希必须走 `resolveFeatureContent` / `includeContent: true`。
- 给 ContextRouter 加长期缓存前先过三关：缓存 key 不得只含相对路径（会串 Worktree）；每次命中前必须重新校验 `realpath` 与文件身份（防 Junction 替换）；验证失败必须 fail-closed，不能把旧缓存或空结果当通过。

## 3. 验收与回归验证命令

- MCP 发现与 stdio 桥单测：`pnpm --filter @pev/mcp test`
- 事后写入审查单测：`pnpm --filter @pev/core test -- test/workspace-snapshot-and-audit.test.ts`
- Daemon MCP 通道安全与隔离：`pnpm --filter @pev/daemon test -- test/security-negative.test.ts`
- M1 原子证据打包、防伪与会话级基线回归：`pnpm --filter @pev/daemon test -- test/evidence/`
- ContextRouter 分层接口、缓存失效/Worktree/符号链接替换与 v0.2 安全回归：`pnpm --filter @pev/daemon test -- test/context/`
- M1.1 四项 P0 组合负向回归：`pnpm --filter @pev/example-fullstack-checkout-probe test -- test/pev-evidence-vertical-slice.test.ts`
- M1.2-6 真实浏览器外部验证闭环（真实 Chromium + Vite HMR，零伪造 `reportObservation`）：`pnpm --filter @pev/example-fullstack-checkout-probe test -- test/real-browser-external-verification.test.ts test/real-browser-external-verification-race.test.ts`
- 本仓库记忆映射与同步检查：`pnpm memory:check && pnpm memory:sync`
