---
kind: reference
id: optimistic-rollback-is-compensation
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
evidence: docs/reference-skills/evidence/R3.md
---

# 乐观更新与回滚：快照回写是补偿写，不是事务

> `reference_advisory`：设计参考，默认非目标项目强制规范，采用前以目标项目契约为准；原项目测试不计入目标项目通过；本文未在本仓运行验证。

**适用条件**　状态由客户端查询缓存持有；用户可先看到乐观结果；服务端响应/重读是最终权威；失败后可重读或回写。同实体并发写频繁、服务端生成 id/改写字段，或失败后无法判断最新状态时，不能只靠「失败就恢复快照」。

## 可迁移决策

1. **`onMutate` 返回值只属本次 mutation。** 它在 `mutationFn` 前 await；返回值存入本 mutation 的 context，随后交给同一 mutation 的 `onSuccess`/`onError`/`onSettled`（成功路径也收到）。库无全局撤销日志、不做版本比较、不自动回滚；回滚是应用在 `onError` 写的补偿（`mutation.ts` L208-232、L271-306）。
2. **官方模式**：`await cancelQueries` → `getQueryData` 取快照 → `setQueryData` 乐观写 → 失败在 `onError` 回写快照；`onSettled` 示例始终 `return invalidateQueries` 重新对齐服务端（不 return/await 则 mutation 提前 settled，refetch 未完成时旧值闪现）。`cancelQueries` 只取消 query 拉取（默认 `revert:true`），**不取消 mutation**（`optimistic-updates.md` L86-124、L17-19；`queryClient.ts` L278-291）。
3. **先选更轻的层次，再缩小写入粒度。** 指南只支持：仅一处 UI 用 `variables` + `isPending` 临时渲染即可，无需回滚；多处视图共享才改缓存，且 `invalidateQueries` 比手工回滚更安全（指南 L8-58、L86-90、L184-188；`onSettled` 的返回见指南 L17-19、L121-124）。**以下为分析推断、目标项目待验证**：按实体拆 key；同一对象多次修改时用函数式 `setQueryData` 只撤销自己的 delta，或按字段所有权/版本号（If-Match）合并。
4. **原生 `scope` 只串行 `mutationFn`，不保护 `onMutate` 快照。** v5 `scope: { id }` 让同 scope 后到者暂停、前一个执行（含回调）结束后再 `mutationFn`（`mutations.test.tsx` L436-624；`mutationCache.ts` L160-188；`retryer.ts` L108、L218-225；指南 `mutations.md` L391-404）；但 `execute()` **先** await `onMutate` 并写入乐观值，**之后**才 `retryer.start()` 因 `canRun()` 为假暂停（`mutation.ts` L208-233）。所以后一个的 `onMutate` 仍会先取到含前一个未确认乐观值的快照；两者都失败时仍复活旧值。要串行须**在调用侧排队整个 mutation**（前一个 `onSettled`/回滚落地前不调用下一个 `mutate`）；仅 `scope` 不够（后果为路径推演）。

## 尖锐反例与排除条件

- **同 key 并发 mutation 的快照会互相覆盖。** 初始 `{title:'A', priority:1}`：M1 改 title→'B'（快照 S0=`{A,1}`）；M2 改 priority→2（快照 S1=`{B,1}`）。若 M2 先成功（服务端 `{A,2}`）、M1 后失败回写 S0，缓存成 `{A,1}`，抹掉已确认的 priority=2。若 `onSettled` 的 refetch 失败/离线（或返回旧值），错误持续；若仅未 `return`/`await` `invalidateQueries`，mutation 提前 settled、refetch 完成前旧值闪现（不一定持续），成功时也有回退闪现。另一序：两者都失败，M1 先回写 S0，M2 再回写更早的 S1=`{B,1}`，把 M1 失败的乐观 title **复活**。**只加原生 `scope` 也不够**：M2 的 `onMutate` 已在暂停前取到 S1，两者都失败时仍复活 title（见决策 4）。整对象快照无字段合并/版本检查；并发写常见时改用字段级 delta 补偿、版本号（If-Match）、调用侧排队，或放弃缓存乐观。
- **服务端生成 id 或校验后改写字段（分析推断）。** 乐观新增的临时 id 须在 `onSuccess` 用服务端对象替换（并/或重取），否则成功后临时项与真实项并存、key 重复；失败时回滚 previous 只负责删临时项，不能替代成功路径的 id 校正。价格/库存/权限等由服务端裁决，不能在 `onSuccess` 后保留乐观猜测。只回滚不重取也不能宣称已恢复：服务端是权威时，回滚只是临时 UI 修复。快照须为不可变值；原地修改快照对象会让 previous 失效（推断）。

## 取舍与替代

缓存乐观需快照、取消/失效协调与额外重读流量，并暴露并发覆盖风险；UI 级 `variables` 更轻但多视图不同步；`invalidateQueries` 最稳但延迟高；原生 `scope` 只串行 `mutationFn`，不能单独保护快照回滚。为乐观而隐藏服务端校验错误不可取。

## 证据级别

- **直接观察**：`mutation.ts` L208-233、L271-306；`queryClient.ts` L176-209、L278-291；scope：`mutationCache.ts` L160-188、`retryer.ts` L108/L218-225、`mutations.test.tsx` L436-624、`mutations.md` L391-404；`optimistic-updates.md` L17-19、L86-124、L184-188。锚点：`mutation.ts`=`5e1aab20109d`、`queryClient.ts`=`69ed302721ad`、`mutationCache.ts`=`cab841fea247`、`retryer.ts`=`dad2e68be353`、`mutations.test.tsx`=`48bab865d235`、`mutations.md`=`bf1967144736`；完整表见 [证据包 R3](evidence/R3.md)。
- **测试覆盖（仅阅读，未运行；不计入目标项目通过）**：`mutations.test.tsx` L628-843 只验证回调顺序、context 传递与返回值隔离；L436-624 只验证 `scope` 串行 `mutationFn`，不断言 `onMutate` 快照；检索 24 行/8 文件，Angular 两个单 mutation 乐观写测试不涉并发回滚；**未见「同 key 并发乐观回滚」测试**。指南回滚代码是文档示例，非库行为，也不等于已被测试覆盖。
- **分析推断**：并发快照互抹/复活、仅 `scope` 仍会复活、晚到 refetch、临时 id 残留均为路径推演。

## 目标项目待验证与最小独立验证

- 待核实：哪些查询真需缓存乐观；同实体能否串行（须调用侧排队整个 mutation，非仅 `scope`）；失败后 refetch 是否可靠；`onSuccess` 是否用服务端对象替换临时项；是否需版本冲突检测与错误提示。
- **T1/T2 是目标方案验收规格**：照指南整对象快照回写会得到失败判据（T1 `{A,1}`、T2 `{B,1}`），并非现有示例即通过；用可控 deferred 手动 resolve/reject，并令 `onSettled` 重取失败/离线（或令 fetch reject），否则重取会掩盖结果。若目标方案采用调用侧串行（排队整个 mutation），T1 的并发时序不适用；T2 改为「M1 `mutate`→reject M1→再调用 M2 `mutate`→reject M2」，预期仍为 `{A,1}`。
- **最小测试 1（并发失败不抹成功）**：同 key 初始 `{title:'A', priority:1}`。时序：M1 `mutate`（`onMutate` 快照 S0=`{A,1}`、乐观写 `{B,1}`）→ M2 `mutate`（`onMutate` 快照 S1=`{B,1}`、乐观写 `{B,2}`）→ M2 的 `mutationFn` 先成功（服务端返回 `{title:'A', priority:2}`）→ M1 延迟失败（服务端未改 title）→ M1 的 `onSettled` 重取失败/离线或被省略。**预期**：最终 `{title:'A', priority:2}`（失败 title 不保留，已确认 priority=2 不丢）。**失败判据**：`{A,1}`（整对象回滚抹掉已确认 priority）或 `{B,1}`/`{B,2}`（失败 title 残留）。
- **最小测试 2（两者都失败，防复活）**：M1、M2 依次开始、快照与乐观写如上，随后都失败；先 reject M1（回写 S0）、再 reject M2（回写 S1），重取不可用（调用侧串行时改为 M1 失败回滚后才调用 M2）。**预期**：`{title:'A', priority:1}`。**失败判据**：`{B,1}`（M2 复活 M1 未确认的乐观 title；照指南回滚即此结果，含仅用 `scope` 的时序）或 `{B,2}`。
- **最小测试 3（服务端生成 id）**：乐观新增临时项 `{id:'tmp-1', title:'B'}`，`mutationFn`/`onSuccess` 返回 `{id:'srv-1', title:'B'}`。**预期**：缓存中仅一项 id 为 `srv-1`，可继续编辑。**失败判据**：临时 id 与服务端 id 并存或列表 key 重复。
