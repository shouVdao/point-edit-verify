---
kind: reference
id: async-retry-dedup
title: 异步任务：至少一次投递下的重试、去重与毒消息
status: reviewed
reviewedAt: 2026-12-18
reviewMethod: independent-blind-review + reviewer recheck
domain: backend
sourceProject: taskforcesh/bullmq
sourceRepo: "https://github.com/taskforcesh/bullmq"
sourceUrl: "https://github.com/taskforcesh/bullmq"
sourceVersion: "6.7.15 (master @ ee008a781fbed509c7ae3392f196eff5acde1b1a)"
sourceCommit: ee008a781fbed509c7ae3392f196eff5acde1b1a
license: MIT
sourceLicense: MIT
evidence: docs/reference-skills/evidence/R10.md
authority: reference_advisory
verifiedInTarget: false
hashMethod: "SHA-256[:12] over canonical git blob bytes (LF) via `git cat-file blob <commit>:<path>`; BullMQ files are LF (raw == clone)"
limitations:
  - "BullMQ 只给至少一次；无业务级恰好一次、无内置 DLQ/告警；DLQ 只保留失败任务，不回滚已发生的外部副作用"
  - "主要核验 BullMQ 6.7.15 Redis 后端（TS + Lua）；PostgreSQL 后端仅盲审抽查 stalled 可重复任务例外（语义一致），本证据包未逐路径核验"
  - "仅读源码与测试，未运行原项目测试；未在 PEV 本仓验证"
sourceHashes:
  "src/classes/job.ts": "4c2e462eea8d"
  "src/classes/backoffs.ts": "83fbac197e7b"
  "src/classes/worker.ts": "a91f92e6ca04"
  "src/interfaces/worker-options.ts": "7a7a7188fb17"
  "src/types/deduplication-options.ts": "d673b9ab7d31"
  "src/commands/moveStalledJobsToWait-9.lua": "3bfdcfcf9088"
  "src/commands/includes/deduplicateJobWithoutReplace.lua": "661977e37e42"
  "src/commands/includes/removeDeduplicationKeyIfNeededOnFinalization.lua": "fef48705f6df"
  "tests/job_scheduler.redis.test.ts": "8ec704f13014"
  "LICENSE": "ad9e1382b9c0"
---

# 异步任务：至少一次投递下的重试、去重与毒消息

> **reference_advisory**：已审阅设计参考（`reviewed`），非强制规范；未在目标项目验证；原项目测试不计入目标通过。

**适用前提**　任务可重入或有业务幂等键；接受至少一次（重试、stalled 重跑、崩溃重投）；可自建告警/DLQ。严格恰好一次不能只靠 BullMQ。**本技能只覆盖单个异步任务的重试/去重/失败处置**：跨步骤或跨资源的部分成功（已扣款、已出库、已出运单）需 Saga/补偿/对账；DLQ 只保留失败任务、不回滚已发生的外部副作用（BullMQ 不是事务协调器）。

## 决策

- **有界退避**：`attempts=N` 是最多执行 N 次（默认 0/1 不重试）；指数退避第 k 次重试（k=1,2,…；源码传入 `job.attemptsMade+1`）延迟 `delay·2^(k−1)`，jitter 默认 0（比例 0–1）；默认无 backoff 即**立即重试**，易成风暴；`UnrecoverableError` 不再重试（直接 failed）。
- **队列 dedup ≠ 幂等**：`deduplication.id`+`ttl` 窗口内只留一个，到期可再入；无 `ttl` 完成即清；`keepLastIfActive` 仅当首任务 active 时保留最新一份待处理（waiting/delayed 时后续触发直接丢弃），丢中间触发；`extend:true` 仅在重复 add 时刷新 TTL（与重试无关）；`replace` 仅对 delayed 生效；`ttl` 不被重试续期。业务幂等另用唯一约束 + 效果同事务写结果，重放同结果。
- **失败处置与 stalled 边界**：`retries-exhausted` 只是事件；最终失败默认留在 failed 状态（`removeOnFail:true` 会删）。两者都不会主动通知，须自接告警/DLQ/重放。可重复任务在 scheduler 存在时被 Lua 排除于 stalled 失败之外（`moveStalledJobsToWait-9.lua:78-99`；单测 2920-3022 仅**弱确认**多次 stalled 未 failed；移除 scheduler 后达到上限会失败：`job_scheduler.redis.test.ts:310-430`）；`maxStartedAttempts` 是 **Worker 级全局选项**（对该 worker 所有任务生效，会截断 attempts 更大的普通任务；建议独立 worker，或外部超时/告警/移除 scheduler）。

## 反例 / 排除

- 只靠 dedup：TTL 过期、Redis 丢键、退避长于 TTL 均重跑；`keepLastIfActive` 丢中间触发；逐笔账务必须业务键+幂等表。
- **反向误用**：`ttl` 过长或 `dedup id` 过粗（如 `id=workspaceId, ttl=8d` 用于每周周报）会把下一次**合法**触发当重复直接吞掉；只发 `deduplicated` 事件，不进 failed/DLQ，业务幂等表根本见不到它。`id` 必须含业务周期/操作粒度（如 `weekly:{workspace}:{ISO周}`），`ttl` 须小于同一 id 的最小合法重发间隔。
- stalled≠没执行：锁过期/崩溃会重投（测试示 `stalledCounter` 递增后再完成）；副作用未幂等→重复扣款/通知；队列给不了恰好一次。毒消息（attempts 大而不退避）与 `removeOnFail:true` 删证据同样危险；多步骤部分成功见"适用前提"，需 Saga/补偿/对账，DLQ 不回滚副作用。

## 取舍

- 代价：队列运维、至少一次、幂等表与 DLQ/告警。更轻：本地短任务用有界重试循环；单次同步不上队列；恰好一次靠下游幂等键或事务性发件箱与对账；多步骤流程另需 Saga/补偿。

## 证据分级

- **直接观察**（BullMQ 6.7.15，MIT，Redis 后端；行号见 evidence）：attempts 默认 0、重试条件/`UnrecoverableError`；默认无 backoff 立即重试；stalled 重投、可重复任务在 scheduler 存在时被 Lua 排除于 stalled 失败；TTL 到期可再入、无 TTL 完成即清；`retries-exhausted`；failed 是持久状态且默认保留。`maxStartedAttempts` 为 Worker 级（`worker-options.ts:58-65`、`worker.ts:1163-1168`）。
- **测试（仅读未运行）**：worker/stalled_jobs/deduplication/job_scheduler 测试覆盖退避、耗尽、stalled 重跑、TTL、keepLastIfActive；可重复任务 stalled 仅弱确认（`job_scheduler.test.ts:2920-3022` 为条件断言），移除 scheduler 后失败由 `job_scheduler.redis.test.ts:310-430` 覆盖；未测恰好一次、丢键、TTL<退避、TTL 过长吞合法触发、DLQ/告警；原项目不计入目标通过。
- **推断（未运行）**：重试/stalled 重复副作用、TTL 短于退避重入队、TTL 过长/键过粗吞合法触发、可重复任务卡死循环（scheduler 存在时无上限为源码推断）、只靠 dedup 的账务错误。

## 目标项目待验证与最小独立验证测试

先核实：

- 是否真需异步重试；幂等键是否与效果同事务；去重是防抖还是逐笔。
- **TTL 是否既覆盖最长退避+重投窗口、又小于同一 dedup id 的最小合法重发间隔？dedup id 是否含周期/操作粒度、是否可能复用于合法新操作？**
- 失败去向/DLQ/告警；永久错误分类；可重复任务与 Worker 级 `maxStartedAttempts` 的相互影响；观测字段。
- 是否涉及跨步骤/跨资源部分成功（需 Saga/补偿/对账；DLQ 不回滚副作用）？

- **T1 重复投递 + TTL 过期**：写效果后抛错、重试成功；`ttl=50ms`、`backoff=200ms` 时 80ms 后同 dedup id 再 add。预期：业务效果仍=1、尝试≥2。**失败判据**：效果=2 或任务并行。
- **T2 耗尽/毒消息/告警**：普通错误（attempts=3、backoff 10ms）执行 3 次后 failed、`retries-exhausted` 一次、failed 可查且有 DLQ/告警；`UnrecoverableError` 仅 1 次。**失败判据**：次数不对、任务被删、无告警或仍重试。
- **T3 卡死重跑**：写效果后不 ack、模拟锁过期由新 worker 回收。预期：业务效果=1。**失败判据**：效果=2 或无限重试无告警。
- **T4 TTL 过长/键过粗**：同一业务对象下一合法周期触发仍用同一 dedup id 且 TTL 未过期。预期：产生新任务/新效果。**失败判据**：被 `deduplicated` 静默吞掉、无新效果。

**未决风险/证据**：见 frontmatter `limitations`/`sourceHashes`；行号与缺口见 `evidence/R10.md`。
