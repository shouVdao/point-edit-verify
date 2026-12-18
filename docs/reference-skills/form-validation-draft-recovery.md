---
kind: reference
id: form-validation-draft-recovery
status: reviewed
reviewedAt: 2026-12-18
reviewMethod: independent-blind-review + reviewer recheck
domain: frontend
authority: reference_advisory
sourceProject: payloadcms/payload
sourceVersion: v3.97.0
sourceCommit: b242c358b5dac3c23c0920f254baac77932b6941
sourceLicense: MIT
sourceUrl: https://github.com/payloadcms/payload
evidence: docs/reference-skills/evidence/R7.md
---

# 表单校验与草稿恢复：服务端草稿 + 按事件区分的校验

> `reference_advisory`：设计参考，默认非目标项目强制规范，采用前以目标项目契约为准；原项目测试不计入目标项目通过；本文未在本仓运行验证。

**适用条件**　长表单/内容编辑需要跨刷新或跨设备恢复；已有认证、服务端持久层与版本存储；草稿与发布是两种状态；“保存草稿”与“发布/提交”是两个明确动作；**单一编辑者，或业务明确接受 last-write-wins**。决策 1–2 的校验模式可单独采用，不必同时采用草稿系统。若纯前端无后端、离线优先、数据不允许落服务端草稿，或**同一文档多编辑者必须无静默覆盖**，不要照搬。

## 可迁移决策

1. **校验时机由 `event` 显式区分。** 字段校验随值变化节流 150ms、传 `event:'onChange'`；提交时 `validateForm` 对 `passesCondition !== false` 且有 `validate` 的字段传 `event:'submit'` 重校验（`packages/ui/src/forms/useField/index.tsx` L134-208；`packages/ui/src/forms/Form/index.tsx` L178-247）。同一规则可按事件决定严格度：夹具 `validateUsingEvent` 在 onChange 放行、仅 submit 拒绝（`test/form-state/collections/Posts/index.ts` L33-52；e2e L93-99）——输入中不骚扰，提交不逃逸。
2. **错误是带 path 的字段级状态，只在结果变化时 dispatch。** 字符串→`{valid:false,errorMessage}`，布尔→更新 valid；`valid/errorMessage` 未变不重渲染（`useField` L172-203）。服务端错误按 `dataError.path` 落字段、其余转全局 toast（`Form/index.tsx` L480-513）；校验失败后保存/草稿按钮保持可用（e2e L130-151）。
3. **自动草稿写服务端版本，不写 localStorage。** 变化 debounce 后，collection 已有 id 时发 `PATCH ...?autosave=true&draft=true`（global 走 POST；新文档获 id 前不走该分支），覆盖 `_status:'draft'`；仅 modified 且数据确变化（剔除 `updatedAt`）才发；保存进 `useQueue` 串行执行、只保留最新排队任务（`Autosave/index.tsx` L77-79、L103-190、L196-219；`useQueue.ts` L22-83）。`saveVersion` 对 autosave **原位更新**最新 autosave 版本而非新建（`saveVersion.ts` L73-84；`updateLatestVersion.ts` L17-63）。
4. **草稿校验是显式策略。** 默认 `skipValidation: !validateOnDraft`（`Autosave` L164）；设 `versions.drafts.validate: true` 后草稿也校验，且提交失败后的 invalid 状态暂停 autosave（L144-148）。允许“半成品草稿”还是要求“草稿也有效”，按业务定。
5. **恢复、发布、清理各有边界（关键：新鲜度门槛）。** 恢复不是“有 draft 就取最新一条”：`replaceWithDraftIfAvailable` 取 `version._status='draft'`、`parent=doc.id`（collection），并在文档带时间戳时要求 `updatedAt > doc.updatedAt` **或** `latest=true`（L36-45、L75-98）。新建版本（含发布）会把旧版本 `latest` 清掉（mongo `createVersion.ts` L30-39、L71-94；drizzle `createVersion.ts` L45-54、L73-84；global 同理），所以对带时间戳的文档，旧 autosave 虽留在历史里，却不再被读成当前草稿；关闭 timestamps 的文档没有这道门槛，需自行处理。读取仍叠加文档读权限的 where（L100-116）。发布是独立 submit，置 `_status:'published'`（`PublishButton` L181-190），**不**立即删除 autosave 版本；旧版本由 `maxVersions` 裁剪（`saveVersion.ts` L140-151；`enforceMaxVersions.ts` L40-82；默认 100），删除文档会删全部版本。不要声称“发布即清草稿”，也不要省略门槛。

## 尖锐反例与排除条件

- **照搬“localStorage 自动草稿”。** 共享浏览器上的本地草稿不按账号隔离，换账号可读到上一位残留；密码、支付信息、token、完整 PII 长期明文落盘且 XSS 可读；服务端已发布成功后本地旧草稿若未清，重开会复活旧值或诱发重复提交。Payload 把草稿搬到服务端以避开本地明文/XSS 可读（旧 localStorage 草稿复活由“搬到服务端”解决），并以决策 5 的新鲜度门槛避免旧 autosave 草稿复活；但它**不**解决共享账号/同文档多编辑者的隔离——草稿按文档存一份最新 autosave，有读权限的协作者共享并后写覆盖前写，仍需按用户/会话分键、乐观并发或合并。
- **把“草稿保存成功”当“提交成功”。** autosave 只写 `draft` 不发布；若当业务完成并清工作区，用户离开即丢内容；若失败即清，又丢输入。必须分别反馈“草稿已保存”“已发布”。
- **草稿校验走极端。** invalid 就不存会丢输入；默认跳过校验则草稿可能非法，恢复后必须完整重检，不能信任草稿“已验证”。
- **同账号/共享 pairing token 的多编辑者（含跨设备）同文档。** Payload autosave 只按 `parent` 取最新、原位覆写（`updateLatestVersion.ts` L34-63、L65-95），无 per-user/session 键与 expected-version 冲突检测；读取只按 `parent` + 文档读权限过滤（`replaceWithDraftIfAvailable.ts` L75-81、L100-116）。两人会看到并静默覆盖同一份草稿；这比“多标签”范围更广。要无静默覆盖，须另加按用户/会话/标签隔离或乐观锁/合并；否则只能把适用范围限定为单一编辑者或业务接受 LWW。
- **多标签同账号。** 属上一条特例：各标签独立 autosave、原位覆写，后写覆盖前写，无合并或冲突提示；不能把参考实现当作并发安全证明。

## 取舍与替代

服务端草稿要后端、认证、版本表、保留策略与额外保存流量，换来跨设备恢复、权限与历史；代价是草稿**按文档共享**，多人/多端会互相覆盖。无后端/离线可选本地草稿：按用户+文档+标签隔离、TTL、成功后清、登出清、永不存敏感字段。单字段即时编辑（如 PEV 的 class/style/text）不值得引入草稿系统。

## 证据级别

- **直接观察**：上述行号；另 `replaceWithDraftIfAvailable.ts` L36-45、L75-98、L100-129；`createVersion.ts`（mongo/drizzle）/`createGlobalVersion.ts`；`types/index.ts` L189（`docHasTimestamps`）；`LeaveWithoutSaving/index.tsx` L34；`versions/defaults.ts`（autosaveInterval 2000ms）。指纹见 [证据包 R7](evidence/R7.md)。
- **测试覆盖（仅阅读，未运行；不计入目标项目通过）**：`test/field-error-states/e2e.spec.ts` L106-167（默认不校验草稿、开启后校验、autosave+validate、失败后 Save draft 仍可用）；`test/form-state/e2e.spec.ts` L71-99（处理中禁用/保存后恢复；仅 submit 校验）；`test/versions/e2e.spec.ts` L298-344、L406-437（恢复）、L551-590（autosave）、L757-822（不重复创建）、L916-954（只更新当前文档——**不证明**同文档并发安全）。
- **缺口/分析推断**：未见多标签/多编辑者并发、敏感字段落库边界、断网重试、发布后新鲜度门槛的直接断言；多编辑者 last-write-wins、旧草稿不复活、localStorage 反例为代码/架构推演。

## 目标项目待验证与最小独立验证

- PEV 现状：Fast-Path 编辑是“输入→Apply→事务”，不是长表单，也没有草稿存储；不要为单字段 Apply 引入版本草稿，更不要把 pairing token/nonce/源码片段写进浏览器草稿。若加多字段编辑计划/批注草稿，先答：跨刷新必须保？跨设备（是→服务端，否→本地）？谁可读？**同一文档多个编辑者（共享 pairing token/同账号）是否共享并覆盖同一草稿？是否接受 LWW？** 哪些字段永不持久化？
- **最小测试 1（校验时机/字段错误）**：规则仅在提交拒绝非法值。输入并 blur/change → 不拦截、不弹全局错误；点 Apply/Submit → 不发请求，字段旁出现具体错误、可定位并聚焦。**失败判据**：提交成功、只有 toast 无字段级错误、或输入中误报。
- **最小测试 2（恢复/清理）**：输入草稿→autosave→刷新/重登→全部恢复；提交成功→刷新/重开→旧草稿不覆盖已提交值、不自动重提。**预期**：只恢复 `latest=true` 或比已发布文档更新的 draft。**失败判据**：草稿丢失、旧 autosave 在发布后被读出并复活、成功后仍触发提交。
- **最小测试 3（敏感/跨用户）**：草稿含 token/密码类字段；同浏览器换账号。**预期**：持久层无明文敏感值；B 看不到 A 的草稿。**失败判据**：明文或跨用户可见。同账号第二编辑者/共享 pairing token 的另一会话在参考实现中会共享草稿；若业务要求隔离，须另加设计（见 4a）。
- **最小测试 4a（多标签/多编辑者冲突）**：两标签、或两账号/两设备（共享 pairing token）编辑同文档并自动保存/提交。**预期**：目标项目在参考之上自行加冲突控制（按用户/会话隔离、乐观版本、锁、合并）或**明确限定单编辑者并接受 LWW**；参考实现只保证不产生重复文档、只更新当前文档，**不保证**同文档并发无覆盖。**失败判据**：要求“无静默覆盖/无串稿”却出现后写静默覆盖且无提示，或产生重复草稿/文档。
- **最小测试 4b（失败保留可重试）**：提交失败后草稿仍可保存、按钮仍可用可重试；恢复后重跑校验。**失败判据**：失败即清空输入或禁用重试。
