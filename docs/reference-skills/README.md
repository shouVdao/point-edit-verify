# Reference Skills 索引（v0.3 M2-R 试验）

> **状态**：R1–R10 全部 `status: reviewed`（`reviewedAt: 2026-12-18`，`reviewMethod: independent-blind-review + reviewer recheck`）。
> **权威级别**：全部 `authority: reference_advisory`——设计参考，**默认不是目标项目强制规范，未在目标项目验证，无 `adopted`**。
> **位置与边界**：位于 `docs/reference-skills/`，属 v0.3 M2-R 试验资料；**不自动注入 Agent 上下文**，未接入 `.agent/reference/`、`reference-map.json` 或任何运行时路由；**v0.4 未放行**。

本目录收录 M2-R 蒸馏的 10 份设计参考（R1 为此前已有的支付重试样例，R2–R10 为 M2-R-1 新增）与 9 份独立证据包（R2–R10；R1 为内嵌快照）。每份草稿包含适用前提、可迁移决策、尖锐反例/排除条件、取舍与替代、证据级别、目标项目待验证事项与最小独立验证测试三要素（输入/预期/失败判据）。提炼方法见 [distill-guide.md](./distill-guide.md)，架构依据见 [pev-architecture-v0.3.md §5](../pev-architecture-v0.3.md)。

## 1. R1–R10 索引

> 链接：标题即草稿；证据/评审列给出独立证据包与盲审记录（含初审判定与“盲审后复核（2026-12-18）”）。完整来源 SHA 与文件指纹见各草稿 frontmatter / 证据包。

| ID | 标题（草稿） | 适用域 | 来源项目 @ commit | 许可 | 状态 | 证据 / 评审 | 核心反例（一句话） |
|---|---|---|---|---|---|---|---|
| R1 | [重试时如何让一次业务操作只生效一次](checkout-retry.md) | fullstack | 本仓 `examples/fullstack-checkout-probe` @ `eda6739`（working-tree 快照） | AGPL-3.0-only | reviewed | 内嵌快照 / [评审 R1](reviews/R1.md) | 只按订单号或页面级常量键去重：跨订单/租户复用请求键会串线、覆盖旧映射，订单号相撞还可能多扣库存。 |
| R2 | [上传失败恢复：以服务端偏移为准，持久化续传身份](upload-recovery.md) | fullstack | `tus/tus-js-client` @ `bf3337ce4921ed9103a085d258afc39cff2b4e7a` | MIT | reviewed | [证据 R2](evidence/R2.md) / [评审 R2](reviews/R2.md) | 把“重试即幂等”或“HEAD 5xx = 资源不存在”：创建 POST 会重复建资源；HEAD 5xx 直接新建留孤儿；已完成记录默认保留，同元数据新内容会“秒成功”。 |
| R3 | [乐观更新与回滚：快照回写是补偿写，不是事务](optimistic-update-rollback.md) | fullstack | `TanStack/query` @ `4d8da1e29e97ad5b0c151822d4962849515b4478` | MIT | reviewed | [证据 R3](evidence/R3.md) / [评审 R3](reviews/R3.md) | 把整对象快照回写当事务、把原生 `scope` 当并发保护：同 key 并发下晚回滚会抹掉已确认写入或复活失败值；`scope` 只串行 `mutationFn`，后到者的 `onMutate` 快照仍先取到。 |
| R4 | [游标分页与无限滚动：服务端不透明游标，顺序追加重取](cursor-pagination-infinite-scroll.md) | fullstack | `TanStack/query` @ `4d8da1e29e97ad5b0c151822d4962849515b4478` | MIT | reviewed | [证据 R4](evidence/R4.md) / [评审 R4](reviews/R4.md) | 把 keyset 用于头部实时插入/双向流，或静态 `queryKey` + 条件切换：整链重取会重排跳动，旧 `pages`/游标会串查询。 |
| R5 | [长任务进度与取消：进度是估计，完成要确认，取消是协作请求](long-task-progress-cancel.md) | fullstack | `transloadit/uppy` @ `d4575dee0f7bb7883f1537a16c83a5b210fc9ba9` | MIT | reviewed | [证据 R5](evidence/R5.md) / [评审 R5](reviews/R5.md) | 把 100% 当完成、把 `cancelAll()`/本地 abort 当服务端取消、把部分生效的取消当零副作用：服务端可能仍在处理或已写入。 |
| R6 | [数据表格与 URL 状态同步：URL 是可分享的视图投影，不是天然唯一真相](data-table-url-state.md) | frontend | `refinedev/refine` @ `2352eb5b6539e2f39ad9aef652279ad1dcf2c467` | MIT | reviewed | [证据 R6](evidence/R6.md) / [评审 R6](reviews/R6.md) | 把 URL 当天然唯一真相：state 只从 URL 取一次，后退不重放；清空 URL 默认不复位；`encode:false` 下 `R&D` 等值破坏往返甚至注入筛选。 |
| R7 | [表单校验与草稿恢复：服务端草稿 + 按事件区分的校验](form-validation-draft-recovery.md) | frontend | `payloadcms/payload` @ `b242c358b5dac3c23c0920f254baac77932b6941` | MIT | reviewed | [证据 R7](evidence/R7.md) / [评审 R7](reviews/R7.md) | 照搬 localStorage 自动草稿或把草稿保存当提交：共享浏览器不隔离且明文可读、旧草稿可能复活；多编辑者同文档默认 last-write-wins 静默覆盖。 |
| R8 | [视觉层级与交互反馈：错误要有文字、位置与焦点，防误触不等于幂等](visual-hierarchy-interaction-feedback.md) | frontend | `alphagov/govuk-frontend` @ `24bde7283766754254275ff27d09e78ff2bfa85d` | MIT | reviewed | [证据 R8](evidence/R8.md) / [评审 R8](reviews/R8.md) | 只描红 + 禁提交，或把 1 秒双击防抖 / 现有 `changeId` 当幂等：慢响应、重放仍会重复，双击是两个独立计划；`role=alert`/自动聚焦在重渲染或高频保存下会抢焦点。 |
| R9 | [事务边界：本地事务 + outbox + 幂等键](transaction-boundaries.md) | backend | `dotnet/eShop` @ `f75cb1d7f56b6a65dbe0eb578a3e8317a542d6bd` | MIT | reviewed | [证据 R9](evidence/R9.md) / [评审 R9](reviews/R9.md) | 只抄 outbox 不配 relay/原子消费，或幂等写成先查后插/重复恒成功：发布失败永停、崩溃重投重复副作用；同 key 不同 payload 会重放旧成功而非 409。 |
| R10 | [异步任务：至少一次投递下的重试、去重与毒消息](async-task-retry-dedup.md) | backend | `taskforcesh/bullmq` @ `ee008a781fbed509c7ae3392f196eff5acde1b1a` | MIT | reviewed | [证据 R10](evidence/R10.md) / [评审 R10](reviews/R10.md) | 把队列 dedup 当业务幂等或设错 TTL/键：TTL 短于退避可重入重复执行；TTL 过长/键过粗会把下一次合法触发静默吞掉；可重复任务在 scheduler 下可能无限 stalled（推断）。 |

## 2. 证据级别与测试声明（重要）

- **全部 `reference_advisory`、未在目标项目验证、无 `adopted`**。`reviewed` 表示来源、边界、反例与措辞通过独立盲审及原审者复核，不代表在 PEV 或任何目标项目运行验证；`verifiedInTarget` 为 `false` 或未声明。
- **原项目测试仅阅读未运行**：R2–R10 均未运行原项目测试或构建（R2–R8 注明未安装依赖；R9 未运行 .NET/PostgreSQL/RabbitMQ 测试；R10 未运行 Redis/BullMQ 测试），测试覆盖仅来自阅读测试源码。**唯一例外是 R1**：起草/修订阶段实跑过自身 1 条既有测试（在 `examples/fullstack-checkout-probe` 执行 `pnpm exec vitest run test/payment-idempotency.test.ts`，2026-12-18，Vitest 3.2.7，`Test Files 1 passed (1)`、`Tests 1 passed (1)`；复核者独立复跑结果一致）。该测试只覆盖单进程**顺序**的首次付款、同键重试、换键重试，未覆盖并发、丢响应、重启、跨订单/租户、多实例；**仍不计入目标项目通过**。
- **目标项目最小独立验证测试均为待测规格**：草稿中的 T1–T4/T5 等用例、负向自检、输入/预期/失败判据均为设计给目标项目的验收建议，本仓与 PEV 未执行，不得引用为“已通过”。R1 的 T1–T3 同样是目标待测规格。
- 各草稿严格区分“直接观察 / 原项目测试（仅阅读）/ 分析推断 / 目标项目待验证”。推断项（如 R3 的 `scope` 仅串行 `mutationFn`、R9 的假成功/竞态 500、R10 的 TTL<退避与可重复任务无限 stalled、R4 的 `staleTime`/focus refetch 路径、R2 的 HEAD 5xx 孤儿路径等）未经运行验证，不得当成运行时结论。
- **来源固定与漂移**：R2–R10 固定到 commit/tag 并在证据包记录文件 SHA-256[:12]（R9/R10 为规范 git blob/LF 口径）。R1 为 `working-tree@eda6739` 快照而非不可变 commit；5 个被引文件在复核时最后变更于 `0ce2864` 且此后未变，后续若有改动需重新核对。来源更新后只复核依赖该变化的判断。
- **许可**：R1 取自本仓 `examples/fullstack-checkout-probe`（AGPL-3.0-only，属本仓样例，非第三方外部来源）；R2–R10 来源均为 MIT。复用外部源码/文案时仍应遵守对应许可；本目录只做摘要与短引用。

## 3. 评审与状态流转

- 状态机：`draft → reviewed → adopted → deprecated`。当前 10 份全部 `reviewed`，**无 `adopted`**；`reviewed` 仅表示通过独立审阅与复核，不是目标项目采用。
- 独立盲审（2026-12-18）：`review-ref-a`（R1–R3）、`review-ref-b`（R4–R6）、`review-ref-c`（R7–R8）、`review-ref-d`（R9–R10）。初审判定：R1/R2/R3/R6/R7/R9 为 `needs_revision`，R4/R5/R8/R10 为 `pass_with_minor_fixes`。
- 作者按 must-fix 定点修订（task-11～15）后，原盲审者逐项复核（task-16），10/10 建议 `reviewed`；收尾（task-17）将草稿置为 `status: reviewed`，追加 `reviewedAt: 2026-12-18`、`reviewMethod: independent-blind-review + reviewer recheck`，并轻量处理复核节中的非阻断 P3。评审历史 verdict 与复核全文保持原样，见各 `reviews/Rx.md`。
- 复核摘要、主要修订点与残余风险见 [v0.3-m2-r-handoff.md](../v0.3-m2-r-handoff.md)。

## 4. 加载纪律（M2-R 期 → v0.4 前）

依据 [pev-architecture-v0.3.md §5.3–§5.4](../pev-architecture-v0.3.md)：

1. **默认不自动加载**：普通 Bug 修复只路由 Feature Skill（`.agent/skill/`），不自动推荐 Reference Skill；只有新功能设计、跨层重构、API 契约设计、复杂交互设计等场景才考虑推荐 1–3 份候选。本阶段无自动路由/注入，仅支持显式文档链接查阅。
2. **三层渐进式加载（v0.4+ 若放行后才实现）**：
   - **Layer 1 候选摘要**：只给 `id`、标题、适用问题、排除条件与预计 Token 体量（每次最多推荐 1–3 份），**不返回正文**；
   - **Layer 2 精简正文**：确认适用后显式拉取单份草稿（目标 500–1000 Token；R9/R10 复核估算约 1.1–1.6k Token，非阻断，若用于自动路由需压缩）；
   - **Layer 3 原始证据**：核对实现细节时再按需读 `evidence/Rx.md` 与固定 commit 来源链接。
3. **采用前检查**：先核对适用前提与排除条件，再对照目标项目的业务规则、契约与安全边界独立验证；必须在目标项目写并跑自己的最小测试，由维护者显式采纳并把规则转写为 Feature Skill / 绑定目标测试，才可升格为强制规范。**严禁自动把 Reference Skill 升格为规范**；冲突时以目标项目正式契约为准；原项目测试结果永不计入目标项目通过。
4. **当前放行状态**：**v0.4 未放行**。M2-R-3（Arm A/B/C 三臂对照及误迁移率、跨层遗漏、Token 净成本评估）尚未执行，M2 硬闸门亦未通过；`reference-map.json`、三层自动路由、来源漂移检测、自动注入均未开工（V04-1 未触发）。

## 5. 复核后 P3 润色与整文件哈希说明

- 复核节列出的非阻断 P3 小项已在 task-17 轻量处理（**未改 `reviews/`**；未改来源锚点、`sourceHashes`、证据表哈希与已核验结论）：
  - **R1**：跨租户/订单号相撞的后果改为“订单/支付记录串线、旧订单被覆盖、可能按 B 订单多扣库存”。
  - **R2**：`Buffer` 指纹注明“超过 64KB 时仅前 64KB；≤64KB 为全文”；`urlStorage` 补并行上传时的 `parallelUploadUrls`；证据 L72 改为“POST 500→重试 POST；PATCH 423/409→重试 HEAD”。
  - **R3**：证据角色与检索摘要改为“乐观写 + 含 `onError` 回滚代码（该用例仅走成功路径）”。
  - **R4**：测试 3 的示例改为“实际使用的排序字段”（按 `updatedAt` 排序改 `updatedAt`；按 `(createdAt,id)` 排序改 `createdAt`）。
  - **R5**：`complete:false` → `complete` 未置（`undefined`，非 `true`）；草稿与证据（含修订记录）同步。
  - **R6**：测试 1 区分“同一挂载实例内清空 query（不刷新页面）”与“硬刷新验证默认初始化”。
  - **R7**：草稿/证据中“旧本地/旧 autosave 草稿复活”拆清归因（localStorage 由搬到服务端解决，autosave 由新鲜度门槛解决）；证据 `enforceMaxVersions.ts` 行号改 `L35-58`。
  - **R8**：测试 2② 去掉不精确的 `FORGED_OR_UNKNOWN_PLAN`/`FILE_HASH_MISMATCH` 示例，改为“记录实际请求/事务；第二次成功或写入即不通过，须补守卫/幂等键/语义去重”；jsdom 行号统一 `L182-250`、input 角色标签更正。
  - **R9**：T2 负向自检主语澄清为“副作用（及最终标记）应为 1；副作用=2 则非原子/非同事务”；limitations 与取证范围补 `Ordering.Infrastructure`、`Ordering.Domain`；`CreateOrderIdentifiedCommandHandler` 行号 `57-71`。
  - **R10**：证据 `maxStartedAttempts` 改为“超过上限的那次拾取时”；T4 的“误伤普通任务/配置错误”移为部署前附加检查。
- 另将 R9/R10 正文与证据中“草稿保持 `draft`”的旧状态措辞更新为 `reviewed`；R4/R5 证据中“本次修订仍为 `draft`”保留为当轮历史，并在文末附复核后状态。
- **整文件哈希**：`reviews/R9.md`、`reviews/R10.md` 复核节记录的整文件 SHA-256 对应**润色前**版本（R9 草稿 `8b2b9d26…`、证据 `014e7357…`；R10 草稿 `9f3f9d45…`、证据 `5cece541…`）。P3 润色后这些整文件哈希已变化（属预期）；草稿 frontmatter 的 `sourceHashes` 与证据包内来源文件指纹均未改动，仍可用对应固定 commit 复算。润色前后整文件哈希对照见 [v0.3-m2-r-handoff.md](../v0.3-m2-r-handoff.md) 附录。

## 6. 文件清单

- **草稿（10）**：`checkout-retry.md`（R1）、`upload-recovery.md`（R2）、`optimistic-update-rollback.md`（R3）、`cursor-pagination-infinite-scroll.md`（R4）、`long-task-progress-cancel.md`（R5）、`data-table-url-state.md`（R6）、`form-validation-draft-recovery.md`（R7）、`visual-hierarchy-interaction-feedback.md`（R8）、`transaction-boundaries.md`（R9）、`async-task-retry-dedup.md`（R10）。
- **证据包（9）**：`evidence/R2.md` … `evidence/R10.md`（R1 为内嵌快照，无独立证据文件）。
- **评审（10）**：`reviews/R1.md` … `reviews/R10.md`（各含初审判定与“盲审后复核（2026-12-18）”）。
- **方法**：[distill-guide.md](./distill-guide.md)。
- **交接**：[v0.3-m2-r-handoff.md](../v0.3-m2-r-handoff.md)。
