# Feature Skill: 回环纵深安全、双通道鉴权与防伪造守卫

- **覆盖路径**: `packages/daemon/src/security.ts`, `packages/daemon/src/server.ts`, `packages/daemon/src/daemon.ts`, `packages/daemon/src/daemon-options.ts`, `packages/daemon/src/daemon-runtime.ts`, `packages/daemon/src/external-verification-coordinator.ts`, `packages/daemon/src/workspace-scan.ts`, `packages/daemon/src/tab-registry.ts`, `packages/daemon/src/edit-coordinator.ts`, `packages/daemon/src/verification-session-store.ts`, `packages/daemon/src/workspace-baseline-store.ts`, `packages/daemon/src/lockfile.ts`, `packages/daemon/src/report-packer.ts`, `packages/daemon/src/feature-map-validator.ts`, `packages/daemon/src/skill-content-loader.ts`, `packages/vite/src/security.ts`, `packages/vite/src/middleware.ts`, `packages/core/src/utils/path-guard.ts`, `packages/overlay/src/api-client.ts`, `packages/overlay/src/external-session-observer.ts`
- **关联 Skill**: `layer-boundaries.md`, `mcp-and-audit.md`, `rollback-and-permissions.md`

## 1. 核心设计决策与约束（Why & Invariants）

- **真实回环连接校验（防御 `vite --host` 局域网暴露）**：Daemon 严格绑定 `127.0.0.1`；Vite 中间件与 Daemon 均校验底层 TCP `socket.remoteAddress` 为回环地址（`127.0.0.1` / `::1` / `::ffff:127.0.0.1`），**完全忽略** `X-Forwarded-*`、`Forwarded`、`X-Real-IP`，并校验回环 `Host`/`Origin` 防御 DNS Rebinding。
- **双通道凭据严格隔离**：
  - **浏览器通道**（`/__pev/api/*`）：受保护引导交换获取 `HttpOnly; SameSite=Strict; Path=/__pev` 会话 Cookie，配合私有内存字段 `#csrfToken`（`X-PEV-CSRF`）、`Origin`、`X-PEV-Proxy-Secret` 与阻断 `Sec-Fetch-Site: cross-site`；**拒绝** `Authorization: Bearer`。
  - **MCP 通道**（`POST http://127.0.0.1:<port>/mcp`）：仅接受独立 `Authorization: Bearer <mcpToken>`（恒定时间比对 `timingSafeEqualString`），**拒绝**浏览器 Cookie；且 Vite 中间件显式拦截 `/__pev/mcp*`（`404 MCP_NOT_EXPOSED`）。
  - **严禁 Token 进 URL / `window` / `localStorage`**：`/__pev/boot.js` 携带认证查询参数直接返回 `URL_TOKEN_FORBIDDEN`。
- **最小路由与服务端签发 `EditPlan` 防伪造**：Daemon 不暴露任意文件读写或任意命令执行接口；`/api/apply` 仅接受由当前 Daemon 签发、未篡改、未过期（`DEFAULT_PLAN_TTL_MS`）且未消费的 `EditPlan`（否则拒绝 `FORGED_OR_UNKNOWN_PLAN_MESSAGE`）。
- **路径与数据脱敏红线**：
  - 所有文件路径经 `normalizeAndContainPath` 严格限制在项目根内（禁空、禁 `\0`、禁 `..`、禁绝对逃逸；读取 `.agent/skill`、`evidenceBundleFile` 与 `reportFile` 时还强制 `lstat` 拒直接符号链接 + `realpath` 祖先校验防符号链接/Windows Junction 逃逸；`report-packer.ts` 严格拦截 `.git/**`、`.pev/daemon.json`、`.pev/journal/**`，`.pev/` 内仅允许 `.pev/reports/*.json` 且限制最大 16 MiB）。
  - `ContextRouter` 的长期缓存同样受 containment 约束：`loadValidatedFeatureMap` 每次命中前重新 `realpath` 校验 feature-map / skillDir 并核对文件身份，`skill-content-loader.ts` 每次读取/命中前都对真实路径重跑 projectRoot 与 skillDir 双 containment；缓存 key 含 `projectRoot`。缓存预热后若目录被替换为指向外部的 Junction/symlink，必须 fail-closed（`PathEscapeError`），绝不能返回旧 `content` / `fileHash`。`includeContent: false` 也不得绕过 `realpath` 检查，但只做 `stat`、不读取正文或计算哈希。
  - `WorkspaceBaselineStore`（v0.3 M1.2-4；follow-up F3/F4/F5/F6/F7/F8）的共享增量内容寻址缓存同样严守 containment 与资源上限：每次异步捕获都先解析实时 `projectRealpath`，对每个候选文件与目录执行 `lstat` 禁符号链接 + `realpath` 严格包含复核（即便 `pathIndex` 或 `uncachedMeta` 缓存已预热，若目录被替换为指向外部的 symlink/Windows Junction 仍 fail-closed 跳过并记录 `symlink_skipped`，绝不返回旧缓存或外部字节）；拒绝 `.git`/`.pev` 等受保护路径（`protected_path`）、跳过二进制与超单文件上限文件。预算口径是**双上限**而非“进程总内存 ≤64 MiB”：`maxTotalBytes`（默认 64 MiB）严格约束去重内容 `retainedBytes`，`maxMetadataBytes`（默认 64 MiB）约束路径/快照/blob/`uncachedMeta` 记账估算 `metadataEstimatedBytes` 与在途捕获的元数据预留；受管元数据必须在预算内，V8 堆/RSS 另由基准报告、不得宣称是硬实时内存围栏。**活跃外部验证会话的快照必须 `pinned:true`**，只能由 `VerificationSessionStore.dispose()/disposeAll()`（TTL 过期、容量淘汰、`daemon.stop()`）或注册失败回滚释放；预算不足时对后续文件诚实报 `budget_exceeded`，绝不为了新会话驱逐仍活跃的基线。未 pin 的存储层快照仍可 LRU 淘汰（F3 语义只对活跃外部会话翻转）。文件内容提交顺序必须确定（priorityFiles 原顺序，其后排序的 discovered 路径，I/O 可并发）；`totalDiskReads` 只计成功提交，真实尝试读盘计 `totalDiskReadAttempts`/`diskReadAttempts`。所有未采集/被淘汰文件仍必须在 `baselineCoverage.uncoveredFiles` 与 `WriteAuditReport.uncoveredBaselineFiles` 中透明声明。F5 闭环优化：目录发现按 BFS 层有界并发执行子目录 `realpath` + 包含校验（逐项安全复核不可省），发现结果排序后再预留/提交；文件准备用有界 ready buffer 乱序完成，按 index 同步连续提交并背压；对 `budget_exceeded`/`binary_file` 维护受 `maxMetadataBytes` 记账（`160 B/path`、Step 0 优先淘汰）的 `uncachedMeta` 仅在实时 `lstat+realpath+containment` 通过且文件印记未变时生效，并配合 O(1) `pinnedRetainedBytes`/`pinnedReleaseSeq` 与并发释放回退，消除 10k×64 全部 113,904 次重复读盘（`123,904 → 10,000`）；剩余 warm 耗时 95.5% 为 Windows NTFS 逐文件 `realpath` 系统调用下限（`UV_THREADPOOL_SIZE=16` 下约 1.46 s/session），不得绕过逐文件复核，亦不得承诺 10k 多会话亚秒级时延硬上限。
  - **M1.2-5 拆分后的边界位置与 S6/S7 生命周期硬边界**：`daemon-options.ts::resolveDaemonOptions` 负责默认 `mcpToken` / `proxySecret` 生成与 `requireProxySecret=true`，并保持 `backendRuntimeObservability` 的 `MODE_NOT_IMPLEMENTED` 拒启；`external-verification-coordinator.ts::beginExternalVerificationForDaemon` 逐项 `fs.normalizeProjectPath` 并拒绝 `.pev`/`.git` 受保护路径后才捕获基线，并通过 `raceSnapshotCaptureWithAbort` 将在途捕获绑定到 Daemon 生命周期代次与 `AbortSignal`（停机时拒绝新工作、排空在途任务并自动释放迟到快照，禁止旧代次会话/blob 写回）；`WorkspaceBaselineStore`（S6）在记账前先同步取得候选路径最低元数据额度（不足抛 `BaselineMetadataBudgetError`，零泄露），并以 `storeGeneration` 隔离 `clear()` 前后的回滚与预留释放；`workspace-scan.ts` 只把共享基线快照索引进 `StaticImportGraph`（不自行读盘，且同样受 `signal` 与代次保护）；`daemon-runtime.ts` 仅做依赖组装。改动这些边界时不得绕过原路径校验或把 token 写进 payload。
  - **外部验证真实浏览器握手（v0.3 M1.2-6 + S1/S2/S5）**：心跳响应 `pendingExternalSessions` 只向**严格绑定的当前 tabId** 下发紧凑非敏感描述（verificationId / watchedFiles / baselineStatus / 时间），绝不包含 MCP token、Cookie/CSRF 或 Skill 正文；多标签未绑定时不发。心跳请求 `deliveryFailures`（≤16 条，reason ≤500 字符）同样只允许归属 `record.session?.tabId === input.tabId` 的绑定标签写入，防止跨标签投毒。基线/观测仍走既有同源 Cookie+CSRF `/api/verify/baseline`、`/api/verify/observe`，拒绝 Bearer；`appliedFileHashes` 严格校验 ≤256 项 64 位 SHA-256 十六进制且拒绝原型污染键，禁止在接收观测时用实时磁盘字节替代观测版本。Daemon 对绑定会话执行 `TAB_UNBOUND` / `TAB_MISMATCH` / `SESSION_EXPIRED` / `BASELINE_NOT_READY` → 409；不再预置占位 `viewport {0,0}` 基线，HTTP 入口要求正数真实 viewport，观测必须等真实浏览器握手 `ready` 后；`expectedFiles` 始终以 Daemon `watchedFiles` 为准，浏览器上传的 `existingFingerprints` 清洗去重限 512 条且基线 write-once（重复上传幂等返回原基线，不能洗白新错误）。心跳不得静默截断活跃会话（上限由 session store 容量约束）。
  - `propsShape` 仅上报 key -> 类型名，且 Daemon 侧用 `ALLOWED_PROP_TYPE_NAMES` 白名单二次归一化，未识别值一律降级为 `"unknown"`，防止 PII/Token 泄露。
  - `.pev/daemon.json` 权限为 `0600` 并自动写入 `.git/info/exclude`；所有子进程调用一律 `execFile(..., { shell: false })`，严禁经 CLI 参数传凭据。

## 2. 常见踩坑记录（Gotchas）

- 在 Windows 上 `path.relative` 返回反斜杠，`normalizeAndContainPath` 已统一转为 POSIX `/`；新增路径判断逻辑前必须先走 `normalizeAndContainPath`，不要手写 `startsWith(projectRoot)`（易被前缀目录如 `projectRoot-evil` 绕过）。
- `POST /api/selection` 等端点传入的 `propsShape` 即使来自浏览器适配器也不可直接信任，必须经过 Daemon 的 `ALLOWED_PROP_TYPE_NAMES` 过滤。
- 新增 Daemon HTTP 路由时，必须明确归属公共回环 / 浏览器会话 / MCP 三者之一，绝不可破坏双通道互斥校验。
- 修改 `/api/verify/baseline` 或 `/api/verify/observe` 时不要把验证委托回 MCP/Bearer 或新开端口；不得为了兼容旧测试重新放入 `viewport: {0,0}` 占位基线。外部会话没有真实基线时，观测必须保持拒绝/不可信，而不是用空 `existingFingerprints` 判 `checks_passed`。
- 为 `.agent/skill` 加缓存时，不要只按字符串路径缓存正文或校验结果；至少同时验证 `realpath`、`dev/ino/size/mtimeMs/ctimeMs`，并以规范化 `projectRoot` 作 key，否则会在 Git Worktree 或符号链接替换场景下串味/泄露。

## 3. 验收与回归验证命令

- Daemon 安全负向测试：`pnpm --filter @pev/daemon test -- test/security-negative.test.ts`
- ContextRouter 缓存失效、Worktree 隔离与符号链接替换负向回归：`pnpm --filter @pev/daemon test -- test/context/`
- Vite 回环与中间件安全测试：`pnpm --filter @pev/vite test -- test/security.test.ts`
- 路径逃逸单测：`pnpm --filter @pev/core test -- test/utf16-and-path-guard.test.ts`
- CLI 凭据与权限边界：`pnpm --filter @pev/agent-runner test`
- 外部浏览器握手、多标签隔离与过期/未就绪 409 负向回归：`pnpm --filter @pev/daemon test -- test/evidence/external-browser-handshake.test.ts`
