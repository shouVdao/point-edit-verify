---
kind: reference
id: retry-one-business-effect
status: draft
sourceRoot: examples/fullstack-checkout-probe
sourceFeature: checkout-payment
---

# 重试时如何让一次业务操作只生效一次

**适用条件**　客户端可能在响应丢失后重试，业务上能唯一确定这次操作，且同一操作最多只能产生一次副作用。本文仅作设计参考，采用前以目标项目的契约和业务规则为准。

## 先找准两种身份

同一次请求重试可以沿用原请求键。用户刷新页面或从另一入口重新提交时，请求键可能改变。服务端还需要识别业务操作本身。样例中一次付清的订单允许用订单号识别这次扣库存操作。

| 层次 | 从样例观察到的行为 | 迁移到目标项目时要回答的问题 |
|---|---|---|
| 前端 | [支付按钮](../../examples/fullstack-checkout-probe/src/features/checkout/PayButton.tsx#L10-L25)提交订单号、金额和传入的请求键 | 超时后用户如何查询结果或安全重试？哪些交互会生成新键？ |
| API | [支付契约](../../examples/fullstack-checkout-probe/contracts/checkout.openapi.json#L19-L54)在成功响应里给出支付标识和 `replayed` | 重放时哪些字段保持不变？哪些展示当前值？ |
| 后端 | [支付服务](../../examples/fullstack-checkout-probe/server/checkout-service.ts#L50-L132)校验金额，按请求键和已支付订单识别重试，重放时复用支付标识并读取当前库存 | 用什么业务键保证唯一？不同请求复用同一键时如何报告冲突？ |

## 用反例决定能否迁移

一张订单允许分期或多次部分退款时，按订单号去重会吞掉第二笔合法操作。先确定支付分期或退款申请的独立身份。若业务没有定义这层身份，先澄清规则。

## 证据和待验证项

- [HTTP 测试](../../examples/fullstack-checkout-probe/test/payment-idempotency.test.ts#L17-L76)覆盖单进程内顺序发起的首次付款、同键重试和换键重试。库存依次为 8、8、8，支付标识相同，后两次均返回 `replayed: true`。本次评审运行通过。
- 样例采用内存状态。迁移到多实例服务时，需用目标存储的事务或等效机制保证去重记录与副作用一致，并实测并发请求、进程重启、提交后响应丢失及两笔合法操作互不影响。前端禁用按钮只能减少重复点击。
- 来源为本仓工作区快照。以下为 SHA-256 前 12 位，供人工定位漂移。前端 `912de9970b60`，契约 `a78da69ee9d9`，服务 `c7f0061d9e7c`，测试 `885bd1236a92`。来源变化后应复核相关结论。源项目测试结果不计入目标项目验收。
