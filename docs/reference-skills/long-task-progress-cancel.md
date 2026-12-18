---
kind: reference
id: progress-and-cancel-are-separate-evidence
status: reviewed
reviewedAt: 2026-12-18
reviewMethod: independent-blind-review + reviewer recheck
domain: fullstack
authority: reference_advisory
sourceProject: transloadit/uppy
sourceVersion: uppy@6.0.9
sourceCommit: d4575dee0f7bb7883f1537a16c83a5b210fc9ba9
sourceLicense: MIT
sourceUrl: https://github.com/transloadit/uppy
evidence: docs/reference-skills/evidence/R5.md
---

# 长任务进度与取消：进度是估计，完成要确认，取消是协作请求

> `reference_advisory`：设计参考，默认非目标项目强制规范，采用前以目标项目契约为准；原项目测试不计入目标项目通过；本文未在本仓运行验证。

**适用条件**　任务耗时可见（上传、转码、批处理、验证等），客户端能收到进度事件，终态由服务端裁决，用户需要暂停/取消/重试；总大小或工作量可能未知、进度可节流、取消可能失败或来不及，批量/逐步提交的任务还可能**部分生效**。同步短请求不要套用此状态机。

## 可迁移决策

1. **字节进度、服务端接收、任务完成是三件事。** Uppy 仅在 `bytesTotal` 有限且 >0 时算 `percentage`，否则 `undefined`；`bytesUploaded === bytesTotal` 时 `percentage:100`，但 `uploadComplete` 仍为 `false`。`upload-success` 才置 `uploadComplete`；若有后处理，置 `postprocess:{mode:'indeterminate'}` 且不置 `complete:true`，直到 `postprocess-complete`（`Uppy.ts` L1609-1656、L1846-1949；`FileProgress.ts` L17-38）。**100% 不等于完成。**
2. **不确定就显示不确定。** 未知大小 `bytesTotal:null` → `percentage:undefined`；总进度只按已知大小文件加权；仅剩未知大小文件时返回 `null`（显示为 0）。聚合总进度 500ms 节流且随文件集变化，不是单调任务进度（L1659-1746）。
3. **暂停 ≠ 取消；取消本地 ≠ 服务端终止。** `pauseResume` 仅在 `capabilities.resumableUploads` 时可用并保留状态；`cancelAll()` 同步清空本地状态并 emit `cancel-all`（L1461-1480、L1573-1584）。`xhr-upload` 对移除/取消只 `AbortController.abort()`，底层 `fetcher`（XMLHttpRequest 包装）由 signal 调 `xhr.abort()`，abort 错误被吞掉（无 DELETE）；`@uppy/tus` 在 URL 已知时发 DELETE，但**不 await、失败只 warning**（`onFileRemove`/`onCancelAll`），注释明确 terminate 是 best-effort（L164-184、L526-531、L550-555）。
4. **（分析建议，Uppy 未实现）把取消做成服务端任务协议。** 客户端先显示「取消中」，按任务 id 调用 cancel 并查询/轮询；服务端按**调用者 + 任务 id** 鉴权（owner/tenant）、校验状态机合法迁移、做 CSRF 防护、使重复 cancel 幂等；只有服务端确认终态才宣称取消成功，已提交则如实显示「已完成/无法取消」。
5. **（分析建议）部分生效的取消不是零副作用。** 若任务可能逐项生效（批量导入、群发、逐步入库且无整体回滚），终态必须区分 `cancelled(partial)` 并携带已生效范围/处理游标（如 `processedCount`/`checkpoint`）；UI 显示「已取消，已生效 k/n」；重试须带幂等键/业务唯一键或续处理游标，或提供补偿/对账入口。**已取消 ≠ 零副作用。**

## 尖锐反例与排除条件

- **把 `cancelAll()` 当「服务端已取消」是错误迁移。** 它同步 void、只清本地状态；XHR 只中止本机请求，服务端可能已收完/入库/发通知；即使 `@uppy/tus` 发 DELETE，也未必被 await，失败仅日志，已结束的上传可能拒绝删除。照搬到扣款、转码等有副作用任务，会出现 UI「已取消」而服务端继续执行或已执行。原项目测试仅断言本地状态清空与 terminate 失败只 warning（`Uppy.test.ts` L339-409；`@uppy/tus/test/index.test.ts` L195-226），**不证明**服务端停止处理。
- **把「部分生效的取消」当「零副作用」。** 批量导入 1000 条、每 10 条提交一次；第 420 条已入库后取消，服务端停止余下处理并返回 `cancelled(partial)` + `processedCount:420`（或仅 `cancelled`）。若 UI 只显示「已取消」并直接允许重试，用户不知道 420 条已生效，重试可能再写一遍。必须先展示已生效范围，重试带幂等键/续处理游标或走补偿对账；不能把 cancelled 一律当可安全重来。
- **把 100% 当完成；给未知总量伪造百分比。** 字节到 100% 后仍可能在上传确认/校验/转码/落库；此时解锁下一步或允许关页会在后处理失败时丢结果。应以服务端确认的终态解锁。用已传字节/时间线性外推未知大小任务会出现倒退、卡 99% 或假 100%；应显示 indeterminate、阶段文案或已传字节；聚合 totalProgress 也不适合做断点/审计。

## 取舍与替代

完整状态机（上传→处理→失败→取消中→已取消/已完成/`cancelled(partial)`）成本高；短任务只返回终态即可。服务端无法事务性取消时，把「取消」诚实定义为「停止客户端等待 + best-effort 清理」；即使能停后续，已提交部分也未必回滚——需 `cancelled(partial)` + 已生效范围 + 幂等重试/补偿对账。进度可节流 250–500ms；不确定阶段用 spinner/阶段文案。纯上传可用协议级 DELETE + TTL（见 [R2](upload-recovery.md)）。

## 证据级别

- **直接观察**：`Uppy.ts`、`FileProgress.ts`、`xhr-upload/src/index.ts`、`@uppy/tus/src/index.ts`、`fetcher.ts`（行范围见证据包）。锚点：`Uppy.ts`=`8e271b574918`、`FileProgress.ts`=`3e78e4280b83`、`xhr-upload`=`4c24f1f133e7`、`@uppy/tus`=`9bfe3b892b9c`、`fetcher.ts`=`0b831afe3d4e`；完整表见 [证据包 R5](evidence/R5.md)。
- **测试覆盖（仅阅读，未运行；不计入目标项目通过）**：`Uppy.test.ts` 覆盖 cancelAll 清状态、100% 时 `uploadComplete=false`、unsized 流程、未知大小不计入总进度、聚合与 postprocess 独立状态；`@uppy/tus/test/index.test.ts` 覆盖 terminate 失败仅 warning。未见服务端取消确认、部分生效、授权/CSRF/幂等测试。
- **分析推断**：取消后服务端仍执行、100% 后处理未完成、假百分比、部分生效终态、授权/CSRF/幂等均为分析/路径推演；**决策 4–5 是面向目标项目的分析建议，Uppy 只实现客户端 best-effort，未实现服务端确认协议。**

## 目标项目待验证与最小独立验证

- 待核实：任务各阶段是否可中断；cancel 接口是否返回可确认终态；取消与副作用提交如何串行化；**是否可能部分生效，终态是否返回 `cancelled(partial)` 与 `processedCount`/`checkpoint`，重试是否带幂等键/续传游标或提供补偿/对账**；**cancel/查询是否校验身份与资源归属（owner/tenant）、是否有 CSRF 防护、重复 cancel 是否幂等、失败重试是否安全**；是否有后处理；总大小是否可知；取消失败/超时的 UI 与重试；进度是否需持久化。
- **最小测试 1（进度≠完成；任务级百分比 vs 字节进度）**：假任务三阶段：上传 `bytes 0→100/100` → 服务端校验 1.2s（indeterminate）→ 确认完成。**预期**：100/100 后任务状态为「处理中」，校验期**任务级**百分比为空/indeterminate（或仅保留明确标注为「字节进度」的 100% 并同时显示处理中），确认后才 completed。**失败判据**：100/100 即显示任务完成或解锁下一步，或把字节 100% 当任务级确定进度。Uppy 自身 `upload-success` 后仍保留 `percentage:100` 且 `postprocess.mode:'indeterminate'`、`complete` 未置（`undefined`，非 `true`），不要求清空其字段。
- **最小测试 2（未知总量）**：`bytesTotal=null` 持续发进度。**预期**：数值百分比为空/indeterminate，仅显示已传字节或阶段，聚合不把未知项当 100%。**失败判据**：出现线性到 100% 的假百分比。
- **最小测试 3（取消竞态，全有/全无）**：服务端已开始、忽略取消并在 300ms 后写副作用（返回 `cancelled_too_late`）；客户端调用取消。**预期**：终态前 UI 为「取消中」，终态后如实显示「已取消」或「已完成/无法取消」；取消接口 500 时显示失败可重试，任务不被静默删除。**失败判据**：本地立即显示「已取消」且不再查询服务端，或服务端写副作用而 UI 无告知。
- **最小测试 4（取消竞态，部分生效）**：服务端每 10 条提交一次（每条独立事务、无整体回滚）；第 420 条已提交时收到取消，停止后续并返回 `cancelled_partial` + `processedCount:420`（总 1000）；客户端取消并轮询，随后以幂等键/续处理游标重试。**预期**：终态前 UI「取消中」；终态显示「已取消，已生效 420/1000」；重试携带幂等键或续处理游标，服务端不重复写入前 420 条。**失败判据**：UI 只显示「已取消」且不告知已生效范围；或重试重复写入/重复发送已生效项。
- **最小测试 5（授权与幂等）**：以非 owner/其他租户身份用任务 id 调 cancel/查询；同一任务重复发两次 cancel；无 CSRF 凭据的跨站 cancel 请求。**预期**：越权返回 401/403 且状态不变；重复 cancel 幂等且副作用仅一次；缺 CSRF 凭据的跨站请求被拒。**失败判据**：越权取消/读取成功；重复 cancel 导致重复副作用或状态错乱；跨站请求能改变任务状态。
