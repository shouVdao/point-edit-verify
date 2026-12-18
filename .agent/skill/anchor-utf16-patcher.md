# Feature Skill: UTF-16 源码锚点、能力分析与局部事务写回

- **覆盖路径**: `packages/core/src/locator/`, `packages/core/src/planner/`, `packages/core/src/patcher/`, `packages/core/src/utils/hash.ts`, `packages/core/src/loc.ts`, `packages/protocol/src/anchor.ts`, `packages/protocol/src/plan.ts`
- **关联 Skill**: `framework-adapters.md`, `rollback-and-permissions.md`

## 1. 核心设计决策与约束（Why & Invariants）

- **三层定位模型严禁混用**：必须严格拆分 `SourceAnchor`（源码语义节点，不等于最终替换子范围）、`RuntimeInstance`（浏览器实装 DOM 节点）与 `EditCapability`（先判定安全再计划）。`observedInstances`（当前页实装数）与 `staticReferrers`（Oxc 静态 Import 图引用文件数）**必须独立报告，严禁混称**。
- **UTF-16 字符下标硬约束**：`SourceAnchor.range` 与 `EditPlan.targetRange` 统一使用 JS UTF-16 code unit `[start, end)`，与 `String.prototype.slice` 和 `MagicString` 严格一致。严禁直接混用 UTF-8 字节偏移（必要时使用 `utf8ByteOffsetToUtf16Index` 转换）。
- **局部事务写盘顺序不可颠倒**：
  1. 路径经 `fs.normalizeProjectPath` 校验；
  2. 重读磁盘复核 `beforeHash === plan.baseFileHash` 与 `beforeContent.slice(start, end) === plan.expectedText`；
  3. 仅用 `MagicString` 对局部子范围替换（严禁整文件重打或全局正则）；
  4. 写盘前先通过 `SyntaxValidatorPort`（如 `OxcSyntaxValidator`）校验修改后语法合法；
  5. 先落盘 `status: "pending"` 前像日志，日志写失败必须拒绝改文件（`JOURNAL_WRITE_FAILED`）；
  6. 写盘后再更新为 `committed` 并记录 `afterHash`。
- **共享源码与置信度门禁**：仅 `confidence === "exact_ast"` 允许快通道写盘；重定位仅在结构化指纹候选**唯一匹配**时放行；`observedInstances > 1`（如 `.map()`）必须二次确认，绝不静默单改或自动复制分叉。
- **Tailwind 审慎边界**：仅支持静态唯一字面量及可证明结构的静态数组 `.join(" ")`；修改含响应式前缀（`sm:`–`2xl:`）类时必须显式提供 `ResponsiveIntent`，绝不凭视口猜测；不把未知自定义 `cn()` 默认视作 `tailwind-merge`。

## 2. 常见踩坑记录（Gotchas）

- `oxc-parser@0.163.0` 当前直接在 `node.start`/`node.end` 返回 JS UTF-16 偏移；升级 `oxc-parser` 或引入新语言解析器（如 Vue/WASM/Rust 解析器）时，必须第一时间用 CJK + Emoji（代理对 2 UTF-16 units / 4 UTF-8 bytes）+ CRLF 夹具验证偏移单位。
- JSX 文本节点写入必须经 `escapeJsxText` 转义 `& < > { }`，否则极易把合法文本写成语法错误或 JSX 表达式注入。
- 拖拽调参时若目标 Tailwind 类尚未被 JIT 编译，前端仅做内联近似预览并显式标注 `APPROXIMATE_PREVIEW_LABEL`，不可在拖拽中高频写盘，必须松手提交单次事务。

## 3. 验收与回归验证命令

- UTF-16 与路径边界：`pnpm --filter @pev/core test -- test/utf16-and-path-guard.test.ts`
- 编辑事务与失败注入：`pnpm --filter @pev/core test -- test/transaction-engine.test.ts`
- Oxc 语法校验与 Import 图：`pnpm --filter @pev/core test -- test/oxc-syntax-validator.test.ts test/import-graph.test.ts`
- `data-pev-loc` 编解码：`pnpm --filter @pev/core test -- test/loc.test.ts`
- 端到端基准与 Unicode/CRLF 夹具：`pnpm --filter @pev/example-react-vite-tw test -- test/benchmark.test.ts`
