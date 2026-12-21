# Feature Skill: React 18/19 与 Vue 3 框架适配器边界

- **覆盖路径**: `packages/adapters/react/`, `packages/adapters/vue/`, `packages/overlay/src/inspector.ts`
- **关联 Skill**: `anchor-utf16-patcher.md`, `layer-boundaries.md`, `security-loopback-auth.md`

## 1. 核心设计决策与约束（Why & Invariants）

- **仅插桩原生 HTML 标签（`data-pev-loc`）**：
  - React：仅对 JSX 小写原生标签（匹配 `NATIVE_HTML_TAG_PATTERN = /^[a-z][a-z0-9-]*$/`）注入 `data-pev-loc`，绝不向自定义组件或第三方组件透传额外 Props。
  - Vue 3：基于 `@vue/compiler-sfc` 与 `@vue/compiler-dom` 仅对 `<template>` 内的原生 HTML 元素插桩，**绝不**向自定义组件标签写属性，彻底避免 Vue 多根节点组件与 `inheritAttrs: false` 的运行时警告刷屏。
  - 自定义组件归属链统一由浏览器运行时 `ownerChain` 还原。
- **React 18/19 运行时约束**：封装 DevTools 钩子与 Fiber（`_debugOwner` / `_debugStack`），**严禁依赖 React 19 已移除的 `_debugSource`**；缺少编译插桩时降级为 `confidence: "owner_stack"`，仅供定位或移交 Agent，快通道拒绝自动写盘。
- **Vue 3 运行时与 v0.2 静态快通道边界**：
  - 运行时仅在容错守卫后读取 `__vueParentComponent` 与 `__vnode`；`sanitizeVuePropsShape` 与 React 侧 `sanitizePropsShape` 一样，只采样 key -> 类型名，绝不上报原始 Prop 值。
  - **【v0.2 已实现】**：`VueAstLocator` 支持唯一重定位与 `<template>` 原生 HTML 元素的静态唯一 `class` / `style` / 纯静态文本局部写回（文本经 `escapeVueTemplateText` 转义 HTML 与 `{{`/`}}`）；提供 `createVueSyntaxValidator()` 在写盘前做 `@vue/compiler-sfc` `parse` + `compileTemplate` 语法校验；`analyzeVueNodeCapability` 传入 `sourceCode` 时启用能力评估（未传 `sourceCode` 时安全降级 `canPlan: false`）。动态 `:class` / `:style` / `v-bind="..."` / `{{ }}` / `v-html` / `v-text` / `<style scoped>` 继续诚实降级。
- **React 显式静态 helper 白名单（v0.2 已实现）**：`ReactAstLocator` 与 `analyzeReactNodeCapability` 支持可选 `allowedClassHelpers`（默认 `[]`，绝不盲猜任意 `cn()`），仅对显式白名单函数名且全参数为静态字符串字面量的调用放行。

## 2. 常见踩坑记录（Gotchas）

- `@pev/adapter-react/runtime` 与 `@pev/adapter-vue/runtime` 会直接打包进浏览器侧 `dist/boot.js`，严禁从主入口间接引入 `oxc-parser`、`magic-string`、`@vue/compiler-sfc` 或任何 `node:*` 模块。
- Vue SFC `<template>` 内的位置偏移必须映射到**完整 `.vue` 文件**的 UTF-16 code unit 区间（加上 `<template>` 块在 SFC 中的起始偏移），否则 `MagicString` 会写歪 `<script>` 或 `<style>` 区块！
- React 侧静态数组 `.join(" ")` 仅在所有元素均为静态字符串字面量且不含 spread/变量时放行；外部透传 `className`、`cva`、未知自定义 `cn()` 必须返回 `DYNAMIC_EXPRESSION` / `UNSUPPORTED_OPERATION`。

## 3. 验收与回归验证命令

- React 插桩、定位与快通道编辑：`pnpm --filter @pev/adapter-react test`
- Vue 3 插桩、定位与协议一致性（含零警告校验）：`pnpm --filter @pev/adapter-vue test`
- Vue 3 + Vite 8 真实 Chromium 端到端闭环（点选、快通道编辑、HMR、L1 撤销、动态降级、零警告与生产零残留）：`pnpm --filter @pev/example-vue-vite-probe test`
- 浏览器端 `boot.js` 零 Node 依赖校验：`pnpm --filter @pev/overlay build && pnpm --filter @pev/overlay test`
