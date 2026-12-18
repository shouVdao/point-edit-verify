---
kind: reference
id: visual-hierarchy-interaction-feedback
status: reviewed
reviewedAt: 2026-12-18
reviewMethod: independent-blind-review + reviewer recheck
domain: frontend
authority: reference_advisory
sourceProject: alphagov/govuk-frontend
sourceVersion: v6.6.0
sourceCommit: 24bde7283766754254275ff27d09e78ff2bfa85d
sourceLicense: MIT
sourceUrl: https://github.com/alphagov/govuk-frontend
evidence: docs/reference-skills/evidence/R8.md
---

# 视觉层级与交互反馈：错误要有文字、位置与焦点，防误触不等于幂等

> `reference_advisory`：设计参考，默认非目标项目强制规范，采用前以目标项目契约为准；原项目测试不计入目标项目通过；本文未在本仓运行验证。

**适用条件**　多字段表单/关键操作的服务端校验失败，需视觉、键盘、读屏同时感知；可控制 DOM 与少量渐进增强 JS；接受真实浏览器测试（Puppeteer/axe）。无表单的即时开关不必引入整套摘要与自动聚焦。**PEV overlay 额外前提**：overlay 位于 Shadow DOM 且每次重渲染重建 DOM（`overlay-renderer.ts` L41、`crash-rescue.ts` L318；`overlay-app.ts` L434）。焦点/标签查找必须在同一 `shadowRoot` 内（或直接持元素引用），不能照搬 `error-summary.mjs` L74/L149 的 `document.getElementById/querySelector`；错误摘要须在**提交失败后插入并只聚焦一次**；高频自动保存成功不得用 `role=alert`+自动聚焦。

## 可迁移决策

1. **错误不是“红色”，而是三层信息。** 字段 error message 默认带视觉隐藏的 `Error:` 前缀（`error-message/template.njk` L3-12；单测 L47-55）；顶部 error summary 有标题与错误列表，**给了 `href` 的项**是 `href="#字段id"` 链接，否则为纯文本（`error-summary/template.njk` L9-33）。文字、位置、可导航路径同时存在，读屏不依赖颜色。GOV.UK 的 `input` 模板在传 `errorMessage` 时还会自动生成 `id-error` 并追加进 `aria-describedby`（`input/template.njk` L89-111、L48-49；jsdom 测试 L182-233）；它**不设置 `aria-invalid`**，PEV 自绘字段需自行接线/决定是否加 `aria-invalid`。
2. **提交失败后管理焦点。** `ErrorSummary` 构造时 `setFocus(root)`（除非 `disableAutoFocus`）；`setFocus` 临时设 `tabindex="-1"`、focus、blur 后移除（`error-summary.mjs` L24-26；`common/index.mjs` L43-74）。点摘要项时 `preventDefault`、先把关联 label/legend 滚到顶部，再 `focus({preventScroll:true})` 字段（L63-91、L109-152）——标签随字段进视口；源码注释记录 2018.3.2 人工验证 NVDA 可读出标签，未自动化验证当前读屏。`role="alert"` 放**子容器**而非聚焦根节点，避免聚焦与播报竞态丢信息（模板 L7-9）。
3. **成功/通知分级，只对一次性成功抢焦点。** 一次性成功 banner 默认 `role="alert"`、`aria-labelledby` 指标题并自动聚焦；普通 banner 默认 `role="region"`（landmark），不抢焦点（`notification-banner/template.njk` L14-32；`.mjs` L15-34；测试 L13-42）。**自动保存/高频成功不适用** alert+聚焦：应用非打断反馈（或显式 `disableAutoFocus`）。
4. **防误触用短窗口，不 disabled。** `data-prevent-double-click="true"` 后，同按钮 1 秒内第二次 click 只 `preventDefault`（拦默认提交）；1 秒后有意再点仍可提交，其他按钮不受影响（`button.mjs` L3、L70-85、L99-101；测试 L124-139）。测试计数 `click=2, debounce=1`：其他 click 监听仍执行。
5. **禁用态另给“为什么”。** 模板对 `disabled` 同时输出 `aria-disabled="true"`（`button/template.njk` L51），但原生 `disabled` 移出 Tab 序、不可聚焦；因校验失败/提交中禁用时必须有文字或 live 状态说明原因，否则键盘与读屏用户只看到按钮不可用。

## 尖锐反例与排除条件

- **只描红 + 禁用提交。** 色觉障碍、强制颜色模式与读屏用户拿不到“错在哪、怎么改”；禁用还丢焦点。GOV.UK 的“文字前缀 + 摘要链接 + 聚焦 + 滚到标签”缺一环都只剩视觉提示。
- **`role="alert"` 与自动聚焦同节点，或每次输入/自动保存都 alert 播报。** 源码注释明确分开是为避免竞态；每次字符变化或高频保存都播报/聚焦会淹没读屏、把焦点从输入框夺走。示例仅错误摘要与**一次性**成功 banner 用 alert/聚焦，普通提示用 region。
- **把双击防抖当幂等；也不要以为现有 `changeId` 已解决双击。** 1 秒客户端窗口只拦默认提交；慢响应、程序化 submit、多标签、重放都能重复。PEV 现有机制：同一已签发计划的重放会被 `issuedPlans` 一次性消费拒绝（`packages/daemon/src/edit-coordinator.ts` L351-381），旧 `baseFileHash` 计划会被 `transaction-engine.ts` L60-67 拒绝；但每次 Apply 点击都 `nextChangeId()`（`overlay-edit-transactions.ts` L88；`overlay-state.ts` L180），各自 `createPlan`+`applyPlan`（L91-127），click handler 没有 in-flight 守卫（`overlay-editors-section.ts` L188-203）。**双击 = 两个独立计划/请求**，故必须加客户端请求中守卫、按一次用户意图复用同一幂等键或服务端语义去重；不能仅靠现有 changeId。源码**无** loading 态：请求中反馈要自行加 `aria-busy`/状态文本/可聚焦进度，不能 disabled 后沉默。
- **SPA/重渲染的初始化时机（PEV overlay）。** `ErrorSummary` 构造即 `setFocus`（L24-26），而 overlay 每次重渲染清空 body（`overlay-app.ts` L434）：每次渲染实例化会输入中不断抢焦点，只初始化一次则失败后新插入的摘要永不聚焦。摘要须在**失败后插入时聚焦一次**，编辑中/重渲染不得再抢焦点；摘要链接须在同一 shadow root 内解析（GOV.UK 用 `document` 全局查找 L74/L149，跨 shadow root 会静默失效：`focusTarget` 返回 false、不 `preventDefault`、焦点留在摘要）。
- **无差别自动聚焦。** 聚焦会移动读屏位置并滚动；如有对话框或更该聚焦的元素，用 `disableAutoFocus` 并显式管理焦点；一次性成功可 alert+聚焦，高频自动保存不行。

## 取舍与替代

错误摘要需额外 DOM、焦点脚本与真实浏览器测试，但一次提交能定位全部错误。仅单字段、同屏可见时可退化为“字段旁文字 + `aria-describedby`（目标项目接线）+ 聚焦该字段”；浏览器原生 constraint validation 气泡在样式、读屏与自动化上不可靠，这是**分析判断/经验建议**，非本来源证据。**loading/取消语义不在本来源覆盖范围**，须另找参考或自测。

## 证据级别

- **直接观察**（tag `v6.6.0` / `24bde728…`）：`error-summary.mjs` L24-26、L37-42、L63-91、L109-152（L74/L149 全局查找）；`error-summary/template.njk` L3-33；`error-message/template.njk` L3-12；`input/template.njk` L13-20、L48-49、L89-111；`button.mjs` L3、L70-85；`button/template.njk` L51；`notification-banner` 模板 L14-32 / `.mjs` L15-34；`common/index.mjs` L43-74。指纹与完整行号见 [证据包 R8](evidence/R8.md)。
- **测试覆盖（仅阅读，未运行；不计入目标项目通过）**：`error-summary.puppeteer.test.js` L13-45（tabindex/focus/blur）、L148-216（12 类输入：点摘要→聚焦目标、label/legend 到顶、URL 不留 hash）；`accessibility.puppeteer.test.mjs`（各示例 axe）；`error-message/template.test.js` L47-55；`input/template.jsdom.test.js` L182-250（error/hint 进入 `aria-describedby`）；`button.puppeteer.test.js` L44-139（防误触/有意双击）；`notification-banner.puppeteer.test.js` L13-42（成功 banner 自动聚焦）。
- **缺口/分析推断**：无 loading/spinner、`disabled` 失焦、慢网络/重放、`aria-describedby` 自动接线、Shadow DOM/重渲染/高频保存、实际读屏播报的自动化断言；失焦、非幂等、alert 竞态、跨 shadow root 失效为源码/代码路径推演。证据包已记录：初稿 pin 的 main HEAD `61255fb` 非 `v6.6.0` tag，本版已改 pin tag 并重取全部哈希/行号。

## 目标项目待验证与最小独立验证

- PEV 现状（未改代码）：`overlay-drawer-sections.ts` L48、L58 的 `editError`/`undoAlert` 是普通 `div.alert`，无 `role=alert`/`aria-live`；`overlay-editors-section.ts` L186、L346、L391 的 Apply 在共享源 gate 阻止时直接 `disabled = gateBlocked`；`overlay-app.ts` L434 重渲染先 `body.textContent = ""`；`overlay-renderer.ts` L41、`crash-rescue.ts` L318 用 Shadow DOM；`crash-rescue.ts` L303-304 已有 `role="alert"`+`aria-live="assertive"`。错误读屏反馈、禁用原因可读性、重渲染后焦点保持均待实测。
- **最小测试 1（非颜色 + 焦点 + 重渲染）**：提交缺必填/非法值。**预期**：摘要/字段错误含具体文字与 `Error:` 前缀；字段 `aria-describedby` 指向错误文本（GOV.UK input 模板会自动追加 error id；**PEV 自绘字段由目标项目自行接线**）；`aria-invalid=true` 为**目标可选增强**（GOV.UK 不设置）；初始焦点到摘要或首个错误字段；点摘要项后焦点到字段、标签入视口；灰度/强制颜色下仍可辨。**另断言**：编辑中重渲染焦点留输入框；失败后仅插入摘要时聚焦一次、后续重渲染不重复抢；摘要链接在同一 shadow root 内可聚焦字段。**失败判据**：只红边/红字、焦点留按钮或 body、链接跨 shadow root 静默不聚焦、重渲染抢焦点、读屏只有“无效”无原因。
- **最小测试 2（防误触 vs 幂等；记录请求数/事务数）**：快速双击 Apply → **预期二选一**：① 有客户端 in-flight 守卫/按意图复用幂等键 → 一次请求/一条事务；② 未加守卫 → **仅作诊断性观察**：记录实际请求数、事务数与写入；若第二次成功或产生写入即**不通过**，必须补客户端 in-flight 守卫/按意图幂等键/语义去重（同计划重放由 `issuedPlans` 拒绝，但双击产生两个不同 `changeId` 的计划，现有服务端不保证只生效一次）。再模拟 >1s 慢响应/程序化重放同计划 → 服务端仍只生效一次。**失败判据**：两次请求产生两条事务或第二次静默成功，或仅凭 1 秒防抖/现有 changeId 宣称幂等。
- **最小测试 3（加载/禁用不丢线索 + 不抢焦点）**：点 Apply 后让请求挂起。**预期**：有可见文本/`aria-busy`/live 播报；禁用后焦点不落 body，失败原因可读且焦点回到错误处，结束可重试；输入中触发重渲染或自动保存时焦点不被抢走。**失败判据**：无进行中提示、焦点丢失、错误只在 console、重渲染/自动保存移动焦点、重复入口仍可触发。
- **最小测试 4（成功分级）**：一次性提交成功 vs 连续自动保存成功。**预期**：一次性成功可被读屏感知但不抢当前输入/对话框焦点（除非设计为 alert+聚焦）；高频自动保存成功用非打断反馈、不自动聚焦。**失败判据**：每次成功（尤其自动保存）强制移走焦点，或成功仅靠绿色/短暂 toast。
