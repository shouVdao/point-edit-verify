# `@pev/adapter-vue`

Point. Edit. Verify. 的 **Vue 3 SFC 适配层**（v0.2 静态快通道已实现并经真实 Chromium + Vite 8 E2E 验证），提供 `<template>` 原生 HTML 元素编译插桩、零警告运行时归属链还原、结构化唯一重定位、基础静态快通道局部写回与 `@vue/compiler-sfc` 写后编译校验。

## 职责与 v0.2 诚实边界

- **仅插桩原生 HTML 元素（零运行时警告）**：基于 `@vue/compiler-sfc` 与 `@vue/compiler-dom` 仅对 `<template>` 内的原生 HTML 元素写入 `data-pev-loc`，**绝不**向自定义组件或内置结构包装（`<template>` / `<slot>` / `<Transition>` / `<Teleport>` 等）注入属性，彻底规避 Vue 多根节点组件与 `inheritAttrs: false` 的运行时警告刷屏。
- **封装 Vue 3 内部运行态字段（`@pev/adapter-vue/runtime`）**：在容错守卫后读取 `__vueParentComponent` 与 `__vnode`，还原跨组件 `ownerChain` 与仅包含 `key -> 类型名` 的 `propsShape`（绝不采集原始值或敏感 Token）。
- **v0.2 静态快通道与降级边界**：
  - `VueAstLocator` 实现 `AstNodeLocatorPort`，支持基于结构化指纹的唯一重定位，以及 `<template>` 原生 HTML 元素的静态唯一 `class`（含显式 `ResponsiveIntent` 响应式纪律）、静态 `style` 属性与纯静态文本局部无损写回（文本经 `escapeVueTemplateText` 转义 HTML 与 `{{` / `}}`）；
  - `createVueSyntaxValidator` 在写盘前使用 `@vue/compiler-sfc`（`parse` + `compileTemplate`）验证修改后的 `.vue` SFC 语法合法性；
  - 动态 `:class` / `:style` / `v-bind="..."` / Mustache `{{ ... }}` / `v-html` / `v-text` / `<style scoped>` 规则仍诚实降级（绝不猜测改写），引导通过 `pev mcp` 移交外部 Coding Agent。
- **双入口导出与依赖范围**：
  - `@pev/adapter-vue`：SFC `<template>` 插桩、`VueAstLocator`、能力分析与语法校验（依赖 `@pev/protocol`、`@pev/core`、`magic-string`、`@vue/compiler-sfc`、`@vue/compiler-dom`）；
  - `@pev/adapter-vue/runtime`：浏览器安全运行时检查子路径（零 Node 内置依赖，打包进 `dist/boot.js`）；
  - 不依赖 Vite、Overlay、Daemon、MCP 或 Agent Runner。

## 主要导出 API（`src/index.ts`）

- **SFC 原生元素插桩**：`instrumentVueSfc`, `collectVueNativeElements`, `normalizeVueFilePath` (`InstrumentVueOptions`, `InstrumentVueResult`, `VueNativeElementRecord`, `CollectVueElementsResult`)
- **定位、静态快通道与写后校验**：`VueAstLocator`, `analyzeVueNodeCapability`, `createVueSyntaxValidator`, `escapeVueTemplateText`, `VUE_TAILWIND_RESPONSIVE_PREFIXES` (`AnalyzeVueCapabilityOptions`, `VueTailwindResponsivePrefix`)
- **运行时检查（亦见 `@pev/adapter-vue/runtime`）**：`isVueComponentInstance`, `isVueVNode`, `getVueVNode`, `getVueParentComponent`, `sanitizeVuePropsShape`, `extractVueOwnerChain`, `inspectVueDomElement` (`VueInternalComponentType`, `VueInternalVNode`, `VueInternalComponentInstance`, `VueInspectContext`, `VueInspectResult`)

## 测试与端到端验证命令

```bash
# 单元测试（插桩、定位、静态快通道与零警告协议一致性）
pnpm --filter @pev/adapter-vue test

# 真实 Chromium + Vite 8 + @vitejs/plugin-vue 端到端回归（含生产零残留扫描）
pnpm --filter @pev/example-vue-vite-probe test
```
