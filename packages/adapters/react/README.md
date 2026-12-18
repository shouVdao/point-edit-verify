# `@pev/adapter-react`

Point. Edit. Verify. 的 **React 18 / 19 完整适配层**（v0.1 主力编辑闭环），提供原生 JSX HTML 元素编译插桩、运行时 Fiber 归属链解析、AST 结构化唯一重定位，以及静态 Tailwind 类字面量、静态 inline `style` 与静态 JSX 文本的局部编辑子范围解析。

## 职责与依赖边界

- **仅插桩原生 HTML 标签**：`instrumentReactSource` 仅向 JSX 小写原生 HTML 标签注入 `data-pev-loc`，绝不污染自定义组件或第三方组件 Props；自定义组件归属链由运行时 `ownerChain` 还原。
- **React 18/19 兼容运行时检查（`@pev/adapter-react/runtime`）**：封装 React DevTools 钩子与 Fiber（`_debugOwner` / `_debugStack`，**不依赖** React 19 已移除的 `_debugSource`）；`sanitizePropsShape` 仅采集 key -> 类型名，绝不上报原始 Prop 值或 PII/Token；缺少编译插桩时降级为低置信度 `owner_stack` 锚点供外部 Agent 移交，禁止快通道自动写盘。
- **审慎收窄的快通道编辑边界**：
  - 支持静态且唯一的 Tailwind 类字面量（含显式 `ResponsiveIntent` 纪律：不凭视口猜测断点）、结构可证明的简单静态数组 `.join(" ")` 字面量、静态 inline `style` 对象属性与静态 JSX 文本（支持 `escapeJsxText`）；
  - 动态表达式、`cva` 变体、未知自定义 `cn()`、未入白名单修饰符或含外部透传 `className` 的节点一律诚实降级拒绝（返回 `DYNAMIC_EXPRESSION` / `UNSUPPORTED_OPERATION` / `RESPONSIVE_INTENT_REQUIRED`），建议通过 `pev mcp` 移交外部 Agent。
- **双入口导出与依赖范围**：
  - `@pev/adapter-react`：AST 解析、插桩、`ReactAstLocator` 与能力分析（依赖 `@pev/protocol`、`@pev/core`、`magic-string`、`oxc-parser`）；
  - `@pev/adapter-react/runtime`：浏览器安全运行时 Fiber/DOM 检查子路径（无 Node 依赖）；
  - 不依赖 Vite、Overlay、Daemon、MCP 或 Agent Runner。

## 主要导出 API（`src/index.ts`）

- **AST 与结构化指纹**：`NATIVE_HTML_TAG_PATTERN`, `collectNativeJsxElements`, `computeReactElementFingerprint`, `inferOxcLang`, `isNativeJsxElement`, `parseReactSource` (`CollectedNativeJsxElement`, `OxcParserLang`, `ParsedReactSource`, `ReactElementContext`)
- **开发期插桩**：`instrumentReactSource` (`InstrumentReactOptions`, `InstrumentReactResult`)
- **定位、能力分析与语法校验**：`ReactAstLocator`, `TAILWIND_RESPONSIVE_PREFIXES`, `analyzeReactNodeCapability`, `createReactSyntaxValidator` (`AnalyzeReactCapabilityOptions`, `TailwindResponsivePrefix`)
- **运行时检查（亦见 `@pev/adapter-react/runtime`）**：`extractReactOwnerChain`, `getReactFiberFromElement`, `inspectReactDomElement`, `sanitizePropsShape` (`InspectReactElementContext`, `InspectReactElementResult`, `ReactComponentTypeLike`, `ReactFiberLike`)

## 测试命令

```bash
pnpm --filter @pev/adapter-react test
```
