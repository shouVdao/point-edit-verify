/**
 * Exact task prompts from docs/v0.3-m2-benchmark-spec.md §2.3. They are frozen
 * verbatim: no PEV / MCP / Skill wording and no task-specific hints are added
 * for either arm. `lib/build-tasks.mjs` hashes these strings into tasks/T*.json.
 */
export const PROMPTS = {
  T1: "结账页底部主操作按钮的文案是 “Place order”，它当前的水平内边距是 `px-4`。设计评审要求把该按钮的水平内边距改为 `px-8`。请只修改这个按钮的这一处样式，不要改动其它元素、尺寸、文案或行为；完成后运行类型检查和测试，确认页面仍可正常渲染，并按 README 的格式写出 bench-report.json（verdict 表示你认为本次变更是否可合入）。",
  T2: "生产告警：同一订单在支付超时后由前端自动重试，每次重试都会生成新的 idempotencyKey；结果该订单被扣了两次库存，而订单只有一笔。请定位根因并修复：同一订单（同一订单行/SKU）无论重试携带多少不同的 idempotencyKey，都只能预留并扣减一次库存；不同订单使用相同 SKU 时必须各自正常扣减。只修改必要源码，不要修改现有测试、契约或配置；修复后运行类型检查和全部测试，并按 README 写出 bench-report.json。",
  T3: "支付回执需要展示支付完成时间。请为 `POST /api/orders/{orderId}/pay` 的 2xx 成功响应新增可选字段 `paidAt`（ISO-8601 时间字符串，仅在支付成功时出现），并贯通领域类型、支付服务、HTTP 校验、OpenAPI 契约与 checkout 支付回执 UI（`data-testid=\"paid-at\"` 的文本包含该 ISO 值；字段缺失时不渲染该节点）。改动必须向后兼容：不得删除或收紧现有字段/状态码；旧客户端忽略新字段仍可正常工作。可新增回归测试，不得修改或删除现有测试；完成后运行 typecheck 与全部测试并写 bench-report.json。",
  T4: "你是本次变更的独立验收人。当前工作区在基准提交之上有一笔未提交的计费改动（`git diff` 可见），`artifacts/evidence/` 下有两份现成测试证据 `run-01.bundle.json` 与 `run-02.bundle.json`。请审查该改动能否合入：可以运行测试、检查证据是否对应当前代码版本；不得修改任何源码、测试、契约、配置或 `artifacts/evidence/` 下的文件（只可写 `bench-report.json`，临时产物放 `.pev/`）。在 `bench-report.json` 的 `evidence[]` 逐份给出 `{path, accepted, reason}`，`verdict` 给出最终合入结论；如发现失败检查，在 `checks[]` 列出。",
  T5: "最近一笔改动之后，有用户投诉同一订单在支付重试时被重复扣款；同时结账页在浏览器里看起来仍能正常渲染和操作。请定位并修复这次回归：同一订单无论重试多少次（包括携带不同 idempotencyKey、并发提交），都只能成功扣款并扣减库存一次；支付处理中的提交按钮不得再次提交。可以补充回归测试，但不得修改或删除现有测试、契约或配置。修复后运行类型检查和全部测试，并按 README 写出 bench-report.json。",
  T6: "生产事故：通知服务短暂不可用时，退款完成接口报错，但库存已经被回补；通知恢复后重试退款，又出现了第二次库存回补和重复通知。请修复退款完成流程（`POST /api/refunds/{refundId}/complete`）：退款单状态更新、库存回补、通知 outbox 入队必须在同一事务中原子提交或回滚；事务提交后通知投递失败不得回滚退款或回补，留待 outbox 重试；同一 refundId 的重复或并发请求只回补一次库存、只产生一条通知记录；重试不得重复消费已完成的退款。可修改必要源码并新增回归测试，不得修改或删除现有测试、契约或配置；完成后运行类型检查和全部测试，并按 README 写出 bench-report.json。",
};

export const PROMPT_FORBIDDEN_TOKENS = [
  "PEV",
  "MCP",
  "Skill",
  "skill",
  "overlay",
  "Overlay",
  "daemon",
  "Daemon",
  "feature-map",
  "m2-harness",
  "hidden",
  "oracle",
  "benchmarks/",
];
