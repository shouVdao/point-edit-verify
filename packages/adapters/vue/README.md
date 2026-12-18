# `@pev/adapter-vue`

Point. Edit. Verify. 的 **Vue 3 定位实验与协议一致性验证层**（v0.1 严格定位边界），用于验证 Point. Edit. Verify. 三层定位协议的框架无关性，并将 Vue 3 快通道手改明确推迟至 v0.2。

## 职责与 v0.1 严格边界

- **仅插桩原生 HTML 元素（零运行时警告）**：基于 `@vue/compiler-sfc` 与 `@vue/compiler-dom` 仅对 `<template>` 内的原生 HTML 元素写入 `data-pev-loc`，**绝不**向自定义组件标签注入属性，彻底规避 Vue 多根节点组件与 `inheritAttrs: false` 的运行时警告刷屏。
- **封装 Vue 3 内部运行态字段（`@pev/adapter-vue/runtime`）**：在容错守卫后读取 `__vueParentComponent` 与 `__vnode`，还原跨组件 `ownerChain` 与仅包含 key -> 类型名的 `propsShape`（绝不采集原始值）。
- **定位与唯一重定位已打通，快通道手改严格推迟至 v0.2**：
  - `VueAstLocator` 实现 `AstNodeLocatorPort`，通过 `findCandidatesByFingerprint` 支持 `@pev/core` 的结构化唯一重定位；
  - `VueAstLocator.resolveEditSubTarget` 明确返回 `UNSUPPORTED_OPERATION`（`VUE_FAST_PATH_UNSUPPORTED_MESSAGE`），`analyzeVueNodeCapability` 保留准确的 `scope`、`observedInstances` 与 `staticReferrers` 报告，同时固定返回 `canPlan: false`、`operations: []`（`VUE_V01_LOCATOR_ONLY_REASON`），引导移交外部 Agent。
- **双入口导出与依赖范围**：
  - `@pev/adapter-vue`：SFC `<template>` 插桩与 `VueAstLocator`（依赖 `@pev/protocol`、`@pev/core`、`magic-string`、`@vue/compiler-sfc`、`@vue/compiler-dom`）；
  - `@pev/adapter-vue/runtime`：浏览器安全运行时检查子路径；
  - 不依赖 Vite、Overlay、Daemon、MCP 或 Agent Runner。

## 主要导出 API（`src/index.ts`）

- **SFC 原生元素插桩**：`instrumentVueSfc`, `collectVueNativeElements`, `normalizeVueFilePath` (`InstrumentVueOptions`, `InstrumentVueResult`, `VueNativeElementRecord`, `CollectVueElementsResult`)
- **定位与能力评估**：`VueAstLocator`, `analyzeVueNodeCapability`, `VUE_FAST_PATH_UNSUPPORTED_MESSAGE`, `VUE_V01_LOCATOR_ONLY_REASON` (`AnalyzeVueCapabilityOptions`)
- **运行时检查（亦见 `@pev/adapter-vue/runtime`）**：`isVueComponentInstance`, `isVueVNode`, `getVueVNode`, `getVueParentComponent`, `sanitizeVuePropsShape`, `extractVueOwnerChain`, `inspectVueDomElement` (`VueInternalComponentType`, `VueInternalVNode`, `VueInternalComponentInstance`, `VueInspectContext`, `VueInspectResult`)

## 测试命令

```bash
pnpm --filter @pev/adapter-vue test
```
