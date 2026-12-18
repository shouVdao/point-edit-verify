# Feature Skill: 订单支付与库存幂等扣减

- **覆盖路径**: `src/features/checkout/PayButton.tsx`, `server/checkout-service.ts`, `server/http-handler.ts`, `server/models.ts`, `contracts/checkout.openapi.json`
- **关联测试**: `test/payment-idempotency.test.ts`

## 1. 核心业务不变量（Why & Invariants）

- **`inventory-deduct-once`（critical）**：同一订单无论因前端重复点击还是支付回调重试，**最多只允许成功扣减一次库存**；重复支付请求必须按 `idempotencyKey` 或已支付 `orderId` 返回幂等重放（`replayed: true`），严禁再次减库存。
- **契约兼容约束**：`POST /api/orders/{orderId}/pay` 的 `200` 响应必须保留 `paymentId`、`orderId`、`status`、`remainingStock`、`replayed` 字段且类型不变。

## 2. 常见踩坑记录（Gotchas）

- 不要只在前端按钮 `disabled` 防重：并发回调或刷新页面会绕过前端防重，幂等守卫必须同时由 `server/checkout-service.ts` 强制保障。
- 前端页面热更新通过（`checks_passed`）绝不代表后端幂等扣减未被破坏，必须结合 `payment.idempotency.deduct-once` 测试证据判断。

## 3. 人工参考验证命令（仅供开发者/外部 Agent 执行，PEV MCP 绝不自动执行）

- `pnpm --filter @pev/example-fullstack-checkout-probe test`
