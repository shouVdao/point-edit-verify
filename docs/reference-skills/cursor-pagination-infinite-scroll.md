---
kind: reference
id: opaque-cursor-keyset-pagination
status: reviewed
reviewedAt: 2026-12-18
reviewMethod: independent-blind-review + reviewer recheck
domain: fullstack
authority: reference_advisory
sourceProject: TanStack/query
sourceVersion: v5.90.3
sourceCommit: 4d8da1e29e97ad5b0c151822d4962849515b4478
sourceLicense: MIT
sourceUrl: https://github.com/TanStack/query
evidence: docs/reference-skills/evidence/R4.md
---

# 游标分页与无限滚动：服务端不透明游标，顺序追加重取

> `reference_advisory`：设计参考，默认非目标项目强制规范，采用前以目标项目契约为准；原项目测试不计入目标项目通过；本文未在本仓运行验证。

**适用条件**　列表按稳定全序增量加载，且只需在**尾部追加**「加载更早」；服务端能返回下一页游标（keyset 或快照）；排序键固定且稳定（若允许切换排序/筛选，切换时更换 `queryKey` 并从首页重取）；不要求跳页、总数或同一查询内全局排名。需要 page N、总数或动态排序的后台表格不适用。按稳定 id 去重只是防御性兜底，不是正确性前提（只能遮重复，不能补漏项）。

## 可迁移决策

1. **`pageParam` 是服务端游标，客户端不解释。** `queryFn({pageParam})` 原样传给 API；`getNextPageParam` 只从响应取 `nextCursor`；返回 `null/undefined` 即终止 `hasNextPage`（`infiniteQueryBehavior.ts` L135-178）。
2. **追加看最新页；整链重取只复用首页参数。** `fetchNextPage` 从 `oldData` 取下一页参数并 `addToEnd`；完整重取从 `oldPageParams[0] ?? initialPageParam` 起，其余游标用**新取回的页**重算（L85-111）。新响应 `getNextPageParam` 返回 `undefined` 时重取后页数缩水（原测试：2 页→仅首 1 页）。整链重取会**顺序重取全部已加载页**（指南 L118-120、L212）；默认 `staleTime` 为 0 时 focus refetch 可能触发（`query.ts` L309；`types.ts` L353-360），大列表需评估 `staleTime` 或禁用自动 refetch。
3. **`pages`/`pageParams` 与 `queryKey` 一起定义缓存身份。** 手工删/改页须同步 `pageParams`，`maxPages` 裁剪亦然（L74-82）。`queryKey` 必须包含筛选、排序、租户/工作区等**所有决定游标语义的参数**；筛选/排序模式切换时更换 key，或重置到 `initialPageParam` 并清空 `pages`/`pageParams`，不得复用旧游标。
4. **单飞与顺序。** 一个 infinite query 只允许一个在途获取；并发 `fetchNextPage` 可能覆盖后台刷新，UI 用 `hasNextPage && !isFetching` 防抖或明确使用 `cancelRefetch`（指南 L102-108）。

## 尖锐反例与排除条件

- **offset 伪装成 cursor。** 若 `getNextPageParam` 返回 `allPages.length` 或 `offset += pageSize`，而 API 按 `OFFSET/LIMIT` 取数：第一页后有人在已读区之前**插入**，窗口右移导致边界行**重复**；**删除**已读行则窗口左移导致边界行**漏掉**。TanStack 不校验、不去重、不重试；按 id 去重只能遮重复，找不回漏项。必须按「最后一行稳定全序键」做 keyset 条件（如 `(created_at,id) < (?,?)` 且 `ORDER BY created_at DESC,id DESC`），或由服务端提供同一快照。
- **游标键不唯一/可变；本地乐观增删不等于游标推进。** 只用 `createdAt`/`updatedAt`/`priority` 等可能并列、会被更新的字段：页边界并列项重复或漏；编辑后排序位置变化的记录会重现或从已加载页消失。应有不可变唯一 tiebreaker（复合游标）或含排序快照的游标；非法/过期游标应返回 400/410，而非静默回首页。本地 `pages` 变了服务端游标未变；排序键变化后应回 `initialPageParam` 重取。双列瀑布流并发取下一页可能推导同一游标或互相取消/覆盖，需单飞或服务端幂等。
- **静态 `queryKey` + 条件切换。** 筛选/租户/排序模式变化而 `queryKey` 不变时，缓存会复用旧 `pages`/`pageParams`，下一次 `fetchNextPage` 把旧条件的游标发给新条件的 API，列表混入错配数据、`hasNextPage` 也基于旧响应。必须把筛选、租户/工作区、排序模式等纳入 key；切换即换 key（或显式清空 pages 并重置）——指南示例的静态 `['projects']` 不能照抄到可变条件。
- **头部实时插入/双向流（排除）。** 聊天/通知流从头部实时插入：本模式只朝更旧方向追加，`fetchNextPage` 不会带回新消息；若依赖整链 refetch，全部已加载页会按顺序重取（指南 L118-120），可能重排已读历史、跳动滚动，成本随页数增长。此类场景不直接套用：改用 `fetchPreviousPage`/双向游标或独立实时层合并，并做滚动锚定。

## 取舍与替代

keyset 无总数、不能随机跳页；服务端需为 `(排序键, id)` 建索引并实现游标编码/校验，翻页期间数据变化只能靠重取对齐；整链重取成本随已加载页数增长。固定排序键下 keyset 完全可用；产品有排序控件时，每次切换更换 key 并重新取首页即可，不必放弃 keyset。offset 在数据小、变化少、要跳页/总数时更简单；内存敏感用 `maxPages` 限页。

## 证据级别

- **直接观察**：`infiniteQueryBehavior.ts`（L85-111、L135-178）、`infiniteQueryObserver.ts`（L118-138、L167-181）、`infinite-queries.md`（L24-35、L102-120、L159-205、L212）、`query.ts` L309、`types.ts` L353-360。锚点：`infiniteQueryBehavior.ts`=`77217727c368`、`infiniteQueryObserver.ts`=`e6787f785d9a`、`query.ts`=`71e75b3f9457`；完整表见 [证据包 R4](evidence/R4.md)。
- **测试覆盖（仅阅读，未运行；不计入目标项目通过）**：`infiniteQueryObserver.test.tsx` L76-113、L146-208（重取按新页重算、`undefined/null` 终止、页数缩水）；`infiniteQueryBehavior.test.tsx` L50-196、L436-468（`maxPages`、`null` 停止）。测试用自增整数模拟游标，**不验证**真实数据库并发插入/删除、并列键、排序字段变更、`queryKey` 条件隔离或实时流。
- **分析推断**：offset 重复/漏项、并列键、可变排序键、并发预取、静态 `queryKey` 错配、头部实时插入与整链 refetch 重排/成本均为分析/路径推演。

## 目标项目待验证与最小独立验证

- 待核实：keyset 还是 offset；排序键是否唯一且不可变；快照隔离/「读己之写」；非法游标行为；`hasMore`/双向/总数；`queryKey` 是否包含筛选、租户/工作区、排序模式等全部游标语义参数，切换是否更换 key 或显式重置并清空旧页；是否有头部实时插入/双向加载（若是，需 `fetchPreviousPage` 或独立实时层与滚动锚定）；整链 refetch 成本与 `staleTime`/自动 refetch 策略。
- **最小测试 1（keyset，服务端契约）**：内存数据 25 行、每页 10，按 `(createdAt DESC, id DESC)`；游标为末行 `(createdAt,id)` 编码，过滤用严格 `<`。取第 1 页后在第 1 页中间插入 3 行、删除 1 行已读行，再取到结束。**预期**：无重复 id；所有未删除且按 `(createdAt,id)` 全序排在首页末行之后（更旧）的记录恰好出现一次；插入首页内部的新行可不出现，但不得使更旧行漏项/重复。**失败判据**：重复 id，或漏掉仍存在且应可见的更旧记录。用纯 `OFFSET` 实现跑同场景应复现重复或漏项（反例基线）。
- **最小测试 2（状态机，mock）**：mock `queryFn` 记录每次 `pageParam`；取 2 页后令 `getNextPageParam` 返回 `undefined` 并 refetch。**预期**：按首页参数与新页重算的游标取数，最终 `pages` 与 `pageParams` 等长，`hasNextPage=false` 后不再请求下一页。**失败判据**：复用旧第二页游标、`pages`/`pageParams` 错位、终止后仍请求。只测客户端状态机，不测服务端排序键语义。
- **最小测试 3（排序键变更，服务端契约）**：第 1 页取完后修改一条已读记录**实际使用的排序字段**（按 `updatedAt` 排序时改 `updatedAt`；按测试 1 的 `(createdAt,id)` 排序时改 `createdAt`），再继续翻页。**预期**：按约定快照语义不重复、不漏掉其他未删记录；若选择回退首屏重取，须断言触发重取并清空旧页后结果一致。**失败判据**：该记录重复、其他未删记录漏项，或继续用旧游标得到错乱数据且未回退重取。被测对象是真实 API/SQL/存储，不得用 mock 状态机替代。
- **最小测试 4（queryKey 隔离与实时流边界）**：(a) 加载「全部」第 1 页后切到「未读」：**预期**首次请求使用「未读」的 `initialPageParam`，不发出携带旧游标的请求，列表不混入「全部」的页；**失败判据**沿用旧游标/旧 pages 或混入旧数据。(b) 加载历史后头部实时插入新通知：**预期**按显式策略（独立实时层/手动 prepend/`fetchPreviousPage`）出现新消息，已读历史不重排且滚动锚定；**失败判据**新消息不出现而产品要求实时可见，或整链重取导致已读历史重排/跳动且无明确策略——此时应改用独立实时层/双向流而非照搬本模式。
