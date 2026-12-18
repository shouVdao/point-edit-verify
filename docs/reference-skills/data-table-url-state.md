---
kind: reference
id: data-table-url-state
status: reviewed
reviewedAt: 2026-12-18
reviewMethod: independent-blind-review + reviewer recheck
domain: frontend
authority: reference_advisory
sourceProject: refinedev/refine
sourceVersion: "@refinedev/core 5.2.0"
sourceCommit: 2352eb5b6539e2f39ad9aef652279ad1dcf2c467
sourceLicense: MIT
sourceUrl: https://github.com/refinedev/refine
evidence: docs/reference-skills/evidence/R6.md
---

# 数据表格与 URL 状态同步：URL 是可分享的视图投影，不是天然唯一真相

> `reference_advisory`：设计参考，默认非目标项目强制规范，采用前以目标项目契约为准；原项目测试不计入目标项目通过；本文未在本仓运行验证。

**适用条件**　筛选/排序/分页是用户可命名、可分享、可刷新恢复的视图状态；取值小、可公开、**能安全序列化**（任意文本值须编码，见下）；列表已有路由且服务端是查询权威；**分页位置能由 URL 独立重建**（数字页码，或服务端接受的完整不透明游标/定位键）。**链式游标分页/无限滚动不适用**：只写 `page=2` 无法重建第 2 页所需游标链；**同一路由只同步一张表，或每表加命名空间键**（如 `pending.page`/`completed.page`），否则固定 `currentPage/sorters/filters` 会互相覆盖。状态含敏感值/超大对象、或表格只是局部瞬时 UI 时，不要把全部状态塞进 URL。

## 可迁移决策

1. **只把可分享的视图状态编码进 URL；永久/系统筛选留在查询层。** `useTable` 在依赖变化时调 `go({type:"replace", options:{keepQuery:true}, query:{...(isPaginationEnabled ? {pageSize,currentPage}:{}), sorters: differenceWith(sorters, permanent, isEqual), filters: differenceWith(filters, permanent, isEqual)}})`（`packages/core/src/hooks/useTable/index.ts` L336-350）；永久项不进 URL，但仍经 `unionFilters/unionSorters` 参与 `useList`（L352-360、L227-233）。`createLinkForSyncWithLocation` 用 `go({type:"path", options:{keepHash:true, keepQuery:true}, query:{...}})`（L301-321）。先定目标项目的字段白名单。
2. **初值来自路由绑定的 `params`；`params.search` 分支在内置绑定下不生效。** 初值直接取 `parsedParams.params.currentPage/pageSize/sorters/filters`（L243-258、L284-291）。`parseTableParams(parsedParams.params?.search ?? "?")`（L224-225）只有在路由绑定额外返回 `params.search` 时才有输入；固定 commit 的 react-router/remix/nextjs(app/pages) 内置绑定与测试 mock 的 `parse()` 均不专门产出该字段（只返回 `{...combinedParams, currentPage, pageSize, to}`，`combinedParams` 是 URL 普通 query 的展开；除非 URL 恰有普通参数 `search`，属巧合、非文档化）。因此正常 URL 下实际收到 `"?"`，`parseTableParams` 只对自定义绑定（或巧合的 `?search=`）有输入；L323-334 的“`search === ""` 复位”同样默认不触发：**清空 URL（无 `search` 键）不会自动复位 state**；若产品要“清空即复位”，须目标项目自行实现并测试（见 [证据包 R6](evidence/R6.md) §2.2）。
3. **实际写入走路由绑定的 `qs.stringify`，不是 `stringifyTableParams`；`encode:false` 必须配值编码。** `go` 经 `useGo` 交给 RouterProvider；`@refinedev/react-router` 用 `qs.stringify(urlQuery, stringifyConfig)`（`packages/react-router/src/bindings.tsx` L21-27、L71），`stringifyConfig = {addQueryPrefix:true, skipNulls:true, arrayFormat:"indices", encode:false, encodeValuesOnly:true}`。`stringifyTableParams`（`definitions/table/index.ts` L48-79，同为 `encode:false`）在 core 内只被导出/spec 使用，不是此路径；其他绑定可能用不同序列化。`qs` 在 `encode:false` 时 encoder 为 `null`（qs 6.13.0 `lib/stringify.js` L324、L142），`encodeValuesOnly` 也不生效 → 值中的 `&` `#` `=` `%` `+` 原样入 URL。**任意用户输入值必须 percent-encode**（自定义 encoder 仅保留 `[]` 结构符号，或改用标准 `encode:true`）；`encode:false` 仅适用于可证明字符集安全的结构化值。
4. **更新用 `replace` 换干净历史；筛选变化页码归 1；merge 规则分两类。** 筛选/排序/翻页不新增 history entry，代价是后退不逐步回放筛选。antd 适配器搜索提交后 `setCurrentPage(1)`（`packages/antd/.../useTable.ts` L180-190）。`compareFilters`（`definitions/table/index.ts` L81-103）：叶子按 `field+operator`；`and/or` 条件按 `key+operator`，**无 `key` 的不同 `or/and` 被视为同一项而互相覆盖**；多个顶层条件必须给 `key`（`unionFilters` L117-126 会警告）；`null/undefined` 值与空数组 `or/and` 被清除（L128-141）。
5. **复制链接 helper 前先修“自有键剥离”。** `getCurrentQueryParams` 只解构 `{sorters, filters, pageSize, current, ...rest}`（L293-299），**未剥 `currentPage` 与旧 `sorter`**；而 `createLinkForSyncWithLocation` 把显式 `currentPage/pageSize/sorters/filters` 放前面、最后展开 `...getCurrentQueryParams()`（L313-317）。因此绑定解析出的旧 `currentPage` 可能覆盖显式传入的页码（如刚翻页、或后退后 URL 尚未同步时生成的“第 3 页”链接仍指旧页）。目标实现应剔除全部自有键（`currentPage,pageSize,sorters,sorter,filters`），并测第 3 页链接。

## 尖锐反例与排除条件

- **假“单一来源”：state 只从 URL 取一次，再镜像回去。** refine 的 state 是 `useState(默认值)`（L284-291）；`parsedParams` 不驱动 state，写入又是 `replace`（L338-339）。因此后退到另一个非空 query 组合不会重新水合（除非路由重挂载）：纯后退/前进只改变 `parsedParams`，**镜像 effect 依赖 `[syncWithLocation,currentPage,pageSize,sorters,filters]`（L350），不依赖 URL**，所以后退后立即出现“URL=B、UI/查询仍=A”，不会立刻回写；直到用户下一次改筛选/排序/分页（或 `syncWithLocation` 变化）才用旧 state 派生值覆盖 URL。需要真正可后退的筛选历史时，应从 search params 每次派生 state（或监听 location key），并测试后退/前进；不要照搬后宣称“URL 即真相”。
- **特殊字符值破坏往返，甚至注入筛选。** `encode:false` 下 `filters[0][value]=R&D` 在 `&` 处拆出额外参数（值可含 `&filters[0][operator]=...` 注入/改写筛选）；`C#` 的 `#` 后成 fragment（值只剩 `C`，不发送）；`a=b`、`100%`、`a+b@example.com`、空格/中文/emoji 在不同解码器下也可能被改写。结果：刷新/分享丢筛选、URL/UI/请求不一致，最坏刷新后执行额外 filter。必须编码值并点名测试这些字符；`encode:false` 不是通用安全默认。
- **敏感/巨大值进 URL。** 同源请求的 Referer 会带完整 URL；跨源默认 `strict-origin-when-cross-origin` 只带 origin，但宽松策略、代理日志、浏览器历史、截图与分享链接仍可泄露。邮箱、令牌、长文本不宜进 URL；此类筛选走 POST 查询体、服务端命名视图或不透明短 ID。
- **信任 URL 里的 filter。** `parseTableParams` 只做 `Number()` 与类型断言，不校验字段白名单、操作符、长度；URL 是用户可改输入，服务端查询必须重新校验，不能把任意 `filters` 直译成 ORM 条件。

## 取舍与替代

URL 状态便于分享、刷新、重置，但耦合路由（依赖 `useParsed/useGo` 适配与绑定序列化差异）、增加 URL 长度与隐私面，`replace` 牺牲筛选步进历史，`encode:false` 的“可读”以正确性为代价。更轻的替代：只把 `page/size/sort` 放 URL，筛选留组件 state；或服务端保存视图（短 ID 进 URL）。展开行、hover、未提交输入等局部状态不进 URL；游标分页/同页多表按适用条件排除或加命名空间。

## 证据级别

- **直接观察**：`useTable/index.ts` L205-207、L212-225、L242-264、L284-299、L301-350、L352-370；`definitions/table/index.ts` L13-32、L48-79、L81-150；`react-router/src/bindings.tsx` L21-27、L71、L99-145；`remix-router/src/bindings.tsx` L88-137；`nextjs-router/src/app/bindings.tsx` L95-146；`nextjs-router/src/pages/bindings.tsx` L95-153；`core/test/dataMocks.ts` L115-126；`contexts/router/types.ts` L34-43；文档 L329-331。qs 语义另据 qs 6.13.0 `lib/stringify.js` L324/L142（非 refine 仓，未实跑）。指纹与完整行号见 [证据包 R6](evidence/R6.md)。
- **测试覆盖（仅阅读，未运行；不计入目标项目通过）**：`definitions/table/index.spec.ts` L79-227、L301-527、L621-694（stringify/parse/compare/union/嵌套；值均为 `test`/`1`/`2022-01-01` 等安全字符，无 `& # = % +`；无带 `key` 的多顶层控制条件测试）；antd `useTable.spec.tsx` L107-127 只断言数据、**L295-341 用自定义 `parse()` 直接返回 `params.filters` 并断言搜索表单回填**；`useTable/index.spec.ts` L149-177 只断言返回数据、不断言 URL；Cypress `cypress/e2e/table-antd-use-table/all.cy.ts` L13-139 断言 state→URL（`sorters`/`filters[2]`/`currentPage`、筛选后回第 1 页），筛选值仅 `lorem`。**未见**：内置绑定下 `params.search`/清空复位、深链读数、后退/前进、特殊字符往返、带 `key` 的多顶层 `or/and` 共存、敏感值、非法 query、`currentPage` 链接覆盖的测试。
- **分析推断**：“非空 query 后退不回放、下一次 state 变化才回写”“特殊字符破坏与注入”“URL 敏感/长度风险”“需服务端校验 filters”“旧 currentPage 覆盖链接”为源码/qs 数据流推演。

## 目标项目待验证与最小独立验证

- 待核实：PEV 当前是 overlay 内的编辑事务/验证记录，没有独立列表路由；仅为少量本地事务引入 URL 同步很可能得不偿失。若新增可分享的审计/事务列表，先定：哪些字段可公开（source 路径/片段、token、nonce 不进 URL）、URL 长度上限、是否真需后退步进、同页是否多表、分页是页码还是链式游标。
- **最小测试 1（深链/刷新 + 清空复位）**：打开并刷新 `?status=failed&sort=-createdAt&page=2`（参数名用目标项目自己的；refine 形态是 `sorters[0][field]` 等，勿混用）。**预期**：控件、排序、页码、请求参数均为该状态且不被默认值覆盖；随后在**同一挂载实例内**删光 query（路由变化/后退，不刷新页面），若产品要求“清空即复位”，应回默认；另用硬刷新验证默认初始化（重挂载后应回到默认值）。**失败判据**：深链打开或刷新后显示默认值/第一页；或同一挂载实例内清空 URL 后仍保留旧筛选（refine 默认如此；硬刷新会重挂载，不能用来暴露该默认行为）。
- **最小测试 2（后退：两步）**：A→筛选 B→浏览器后退。**预期**：①后退后立即检查 URL 与 UI/请求：若要求逐级回 A 则应回 A；若采用 `replace`，后退应离开列表，且不得出现“URL 已回 A 而 UI 仍为 B”；②再操作一次筛选/排序/翻页，检查是否用旧 state 覆盖后退后的 URL。**失败判据**：URL 与 UI 不一致，或旧 state 把后退后的 URL 覆盖。
- **最小测试 3（敏感与长度）**：筛选值含邮箱/令牌/超长文本并应用。**预期**：URL 与 history 不含该值（或按策略拒绝 URL 化）。**失败判据**：`filters[0][value]=...` 明文出现或 URL 超限失败。
- **最小测试 4（特殊字符往返/注入 + 合并 + 非法输入）**：值集合 `R&D`、`C#`、`a=b`、`100%`、`a+b@example.com`、含空格/中文/emoji、含 `&filters[0][field]=x` 的对抗值；另测带不同 `key` 的两个顶层 `or/and` 共存；另测篡改未知字段、非法操作符、非数字页码、超深嵌套。**预期**：序列化→解析后值与类型完全等价、只出现预期 query 键；不同 `key` 的 `or/and` 均保留；非法输入回落默认/拒绝，不崩溃、不把未知条件传给查询。**失败判据**：值被截断/改写、出现额外 query 键、刷新后筛选或请求参数变化、带 `key` 条件互相覆盖、NaN 请求、白屏或任意字段直达数据层。
- **最小测试 5（链接/边界）**：① URL 仍为旧页而 state 已到第 3 页（或后退到别页）时生成复制链接，**预期**指向第 3 页且不被解析到的旧 `currentPage` 覆盖；② 同页两张表各自筛选/翻页，**预期**键互不覆盖（否则须命名空间或不同步）；③ 若采用游标分页，把完整游标/定位键作为状态并断言刷新/分享可重建同一窗口（只写 `page=2` 应失败）。**失败判据**：第 3 页链接指旧页、两表键互相覆盖、游标列表刷新回第一页/错误窗口。
