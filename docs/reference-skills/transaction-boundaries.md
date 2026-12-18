---
kind: reference
id: transaction-boundary-outbox
title: 事务边界：本地事务 + outbox + 幂等键
status: reviewed
reviewedAt: 2026-12-18
reviewMethod: independent-blind-review + reviewer recheck
domain: backend
sourceProject: dotnet/eShop
sourceRepo: "https://github.com/dotnet/eShop"
sourceUrl: "https://github.com/dotnet/eShop"
sourceVersion: "main @ f75cb1d7f56b6a65dbe0eb578a3e8317a542d6bd (no semver tag)"
sourceCommit: f75cb1d7f56b6a65dbe0eb578a3e8317a542d6bd
license: MIT
sourceLicense: MIT
evidence: docs/reference-skills/evidence/R9.md
authority: reference_advisory
verifiedInTarget: false
hashMethod: "SHA-256[:12] over canonical git blob bytes (LF) via `git cat-file blob <commit>:<path>`; not Windows CRLF working tree"
limitations:
  - "范围仅限 Ordering.API / Ordering.Infrastructure / Ordering.Domain / IntegrationEventLogEF / OrderProcessor / PaymentProcessor / WebApp 通知与相关测试；eShop 是教学参考，支付模拟、无退款/分期/库存预留/Saga、无 outbox relay、无并发令牌"
  - "request_hash 绑定、原子 eventId 去重、relay/幂等结果重放、补偿设计属分析推断/建议，非 eShop 既有实现"
  - "未运行 .NET 测试或 PostgreSQL/RabbitMQ；未在 PEV 本仓验证；原项目测试不计入目标通过"
sourceHashes:
  "src/Ordering.API/Application/Behaviors/TransactionBehavior.cs": "bbd22e965ac6"
  "src/Ordering.Infrastructure/OrderingContext.cs": "7030b7c2f109"
  "src/IntegrationEventLogEF/Services/IntegrationEventLogService.cs": "c1c77ea26732"
  "src/Ordering.API/Application/Commands/IdentifiedCommandHandler.cs": "4aebc22ef8ad"
  "src/Ordering.Domain/AggregatesModel/OrderAggregate/Order.cs": "23bbd2ce4c03"
  "LICENSE": "baebca030909"
---

# 事务边界：本地事务 + outbox + 幂等键

> **reference_advisory**：已审阅设计参考（`reviewed`），非强制规范；未在目标项目验证；原项目测试不计入目标通过。

**适用前提**　ACID 库；业务、outbox、幂等记录同库；异步事件、至少一次；每笔操作有稳定唯一键并绑定请求指纹。单文件/纯进程内不适用；多表同库且无跨进程通知/外部副作用时仅需本地事务。

## 决策

- **事务只包本地库**：业务 + outbox + 幂等记录同提交；外部调用与发布在提交后（eShop 提交后发 outbox）。
- **outbox 必配 relay + 原子消费**：relay 扫待发/超时 `InProgress`，退避重试 + 告警；消费端把 `processed_events(event_id 唯一)` 与副作用同库同事务写入（或用下游幂等键），禁止“先查缓存/内存 set → 做副作用 → 再写标记”。eShop 只内联发布、失败标 `PublishedFailed`——缺口。
- **幂等靠唯一约束 + 请求指纹**：`(key, request_hash, state, result)` 与效果同提交；**同 key 同指纹**冲突读终态重放首次状态码/结果；**同 key 不同指纹或不同操作 → 409 拒绝且不产生效果**；与业务同事务时失败随回滚释放键；独立短事务先占位则失败/崩溃须显式释放或 stale 租约回收。勿抄 eShop 先查后插、无指纹、catch 全异常回默认、重复恒 true。
- **粒度、并发与补偿**：退款/分期/换键重试用退款单/计划/操作 id（通用建议，非 eShop 观察）；库存/状态迁移用条件更新、行锁或可重试 Serializable；DB 回滚只撤本库，外部副作用靠幂等退款/void/释放预占/对账。eShop 仅 ReadCommitted、无 rowversion，禁 Paid/Shipped 后取消、无退款。

## 反例 / 排除

- 外部调用/延迟进事务：eShop 库存拒绝处理器在事务内先 `Task.Delay(10000)` 再查询——**事务与连接被占用 ≥10 秒**，延迟期间尚未发 SQL，不能断言持行锁；此即长事务反例。只抄 outbox 无 relay：崩溃永停 `NotPublished`、发布失败永停 `PublishedFailed`；发布放回事务则被总线绑架；非原子消费去重（崩溃在副作用后、写标记前）会重复副作用。
- eShop 幂等路径（未运行推演）：已付订单取消失败被 catch→请求行提交；同键重试回 200 但订单未变；并发同键在竞态窗口内**可能**撞 `PK_requests` 得 500（若第二次 `ExistAsync` 在第一次提交后执行则走重复路径 200）；CreateOrder 恒 `Ok()`；重投支付失败事件重复取消；同 key 不同 payload/操作因无指纹校验会走重复成功，不会 409。
- **通用反例（非 eShop 观察；eShop 无退款）**：退款/部分退款/分期/换键重试若用 `orderId` 或粗粒度 dedup id 作键，会把第二笔合法退款当重复吞掉；须用退款单/分期计划/操作 id。

## 取舍

- 代价：outbox/relay/幂等表 + 清理、监控、最终一致。更轻：多表同库且无跨进程通知/外部副作用 → 仅本地事务，不上 outbox/relay/幂等表；单文件原子替换；可安全重试的同步调用只用唯一约束 + 幂等指纹；外部扣款优先下游幂等键或对账。

## 证据分级

- **直接观察**（eShop，MIT；哈希为 LF git blob 口径）：同事务写 outbox、提交后内联发布、失败仅标记；ReadCommitted、无 rowversion；禁 Paid/Shipped 后取消；幂等 handler 先查后插/catch 回默认/重复恒 true、无 request_hash；无 relay、`PublishedFailed` 无读取者（行号见 evidence/R9.md）。
- **测试（仅读未运行）**：相关测试仅 mock 单测（存在/不存在；API 成功/失败；`NewOrderCommandHandlerTest` mock `IOrderingIntegrationEventService`），无真实事务/outbox/并发/回滚覆盖；原项目不计入目标通过。
- **推断（未运行）**：失败后同键重试假成功、并发主键冲突（竞态窗口）、丢更新、重投重复取消、无 relay 丢事件、非同事务 eventId 去重重复副作用。

## 目标项目待验证与最小独立验证测试

先核实：

- 多行持久化 + 跨进程通知/外部副作用？仅单文件写则用原子替换。
- 幂等键粒度/保留期？同一 key 是否可能带不同请求体或复用于其他操作（如何返回 409）？占位与业务同事务还是独立短事务、失败如何释放？隔离与多实例？失败 HTTP 契约？

- **T1 回滚**：写业务 + outbox 后、提交前抛异常。预期：无残留、未发事件、调用方失败。**失败判据**：有残留或返回 2xx。
- **T2 发布失败重放**：提交后首次 publish 抛错，relay 重试两次（消费端把 `processed_events(event_id 唯一)` 与副作用同事务写入，或用下游幂等键）。预期：业务=1、事件送达、副作用=1。**失败判据**：事件丢失/卡死或副作用=2。负向自检（仅用 `processed_events` 去重时）：删标记后重投 → 副作用=2；模拟在副作用后、写标记前崩溃再重投 → 副作用（及最终标记）应为 1；若副作用=2 则去重不是同事务/原子的。
- **T3 并发、重试与指纹**：同键并发两请求；提交前抛错后同键重试；**同键不同 payload/操作**。预期：仅 1 次效果、同结果、重试成功；不同指纹/操作返回 4xx 且无第二次效果、不重放旧结果。**失败判据**：2 次扣款、2xx 无效果或键占死；不同 payload 返回 2xx/旧结果或产生第二次效果。

**未决风险与证据**：见 frontmatter `limitations`/`sourceHashes`；详细行号、测试缺口与反例推演见 `evidence/R9.md`。
