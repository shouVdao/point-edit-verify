---
kind: reference
id: retry-one-business-effect
status: reviewed
reviewedAt: 2026-12-18
reviewMethod: independent-blind-review + reviewer recheck
domain: fullstack
authority: reference_advisory
sourceRoot: examples/fullstack-checkout-probe
sourceFeature: checkout-payment
sourceVersion: working-tree@eda6739
sourceLicense: AGPL-3.0-only
sourceUrl: https://github.com/shouVdao/point-edit-verify
evidence: 内嵌快照（无独立证据包）
---

# 重试时如何让一次业务操作只生效一次

> `reference_advisory`：设计参考，默认非目标项目强制规范，采用前以目标项目契约为准；原项目测试不计入目标项目通过。

**适用条件**　客户端可能在响应丢失后重试，业务上能唯一确定这次操作，且同一操作最多只能产生一次副作用；请求键与业务键在目标范围内全局唯一（含租户/用户作用域）；服务端已鉴权并校验订单归属。**样本只覆盖单进程串行、内存状态、无鉴权**：`payOrder` 为同步函数（无 `await` 交错）、订单号是全局 `Map` 键、HTTP 入口不校验调用者；不能直接外推到多实例、跨租户或带异步 I/O 的实现。

## 先找准两种身份

同一次请求重试可以沿用原请求键。用户刷新页面或从另一入口重新提交时，请求键可能改变。服务端还需要识别业务操作本身。样例中一次付清的订单允许用订单号识别这次扣库存操作。

| 层次 | 从样例观察到的行为 | 迁移到目标项目时要回答的问题 |
|---|---|---|
| 前端 | [支付按钮](../../examples/fullstack-checkout-probe/src/features/checkout/PayButton.tsx#L10-L25)把订单号放在 path，金额与请求键放在 body | 超时后用户如何查询结果或安全重试？哪些交互会生成新键？ |
| API | [支付契约](../../examples/fullstack-checkout-probe/contracts/checkout.openapi.json#L19-L59)只定义 200，成功响应含支付标识与 `replayed`；400/404/409 由服务实现抛出但未入契约 | 重放时哪些字段保持不变？哪些展示当前值？错误响应是否补进契约？ |
| 后端 | [支付服务](../../examples/fullstack-checkout-probe/server/checkout-service.ts#L50-L132)校验金额；仅同键**同订单**（L73-82）或已支付订单（L84-93）重放，复用支付标识并读取当前库存 | 用什么业务键保证唯一？不同请求复用同一键时如何报告冲突？ |

**直接观察**：同一键换到不同订单时 L73-82 条件为假，代码继续扣库存并在 L124 静默覆盖键映射，**不返回 409/422**；[HTTP 入口](../../examples/fullstack-checkout-probe/server/http-handler.ts#L23-L51)不校验调用者与订单归属。`PayButton` 的 `handlePay`（L16-25）只有 `fetch` 与 `onPaid`，按钮（L27-35）没有 loading/`disabled`/错误处理；前端禁用按钮只能减少重复点击，不是样本已有行为。

## 用反例决定能否迁移

一张订单允许分期或多次部分退款时，按订单号去重会吞掉第二笔合法操作（分析推断）。先确定支付分期或退款申请的独立身份。若业务没有定义这层身份，先澄清规则。

**跨订单/跨租户复用同一请求键**：租户 A、B 各有 `ord-1001`，或前端 SDK 用页面级常量键 `idem-key-1`。照搬样本的全局 `Map`：同键同号会命中 L73-82，把 A 的 `paymentId`/库存回给 B；同键换不同订单不会报冲突，而是继续扣库存并覆盖映射（L124）；若只按订单号去重，订单号相撞会让订单/支付记录串线、旧订单被覆盖，并可能按 B 订单多扣库存（L84-93、L103-124）。目标项目必须把键限定为「租户/用户 + 操作」，同键不同订单/payload 返回 409/422，校验订单归属且不返回旧 `paymentId`/库存。**以上租户后果为分析推断，样本未测。**

## 取舍与替代

- **双层幂等键的代价**：幂等记录与业务状态（扣库存、记账）必须在同一事务或同一唯一约束内提交，否则仍会重复扣；需保存首次结果供重放（`remainingStock` 读当前值还是首次值要写进契约）、键存储与 TTL 清理；多实例用数据库唯一约束/行锁或分布式锁，不能靠内存 `Map`（样本无 TTL/清理，键映射永久保留）。
- **更轻的替代**：数据库唯一索引 `(scope, idempotency_key)` 或唯一业务列（如 `orders.payment_id`）；业务键天然唯一时只按业务键去重；网关/中间件缓存首次响应（需处理同键并发与超时）；允许短暂不一致时用「状态查询 + 对账/冲正」。
- 只有「客户端可能换键重试或响应丢失 + 业务操作有独立身份 + 副作用不可逆」同时成立，请求键 + 业务键双层才值得；否则唯一业务列或直接重试即可。

## 证据级别与待验证项

- **直接观察（已读源码/契约/测试）**：上述表格、反例的源码行号与 SHA-256 前 12 位见下。样例为内存状态；`payOrder` 同步执行、单进程内无 `await` 交错，不能外推到多实例/DB。
- **原项目已测（本次修订实跑）**：在 `examples/fullstack-checkout-probe` 执行 `pnpm exec vitest run test/payment-idempotency.test.ts`（2026-12-18，Vitest 3.2.7）：`Test Files 1 passed (1)`、`Tests 1 passed (1)`。[HTTP 测试](../../examples/fullstack-checkout-probe/test/payment-idempotency.test.ts#L17-L76)只覆盖单进程**顺序**的首次付款、同键重试、换键重试：库存 8/8/8、`paymentId` 相同、后两次 `replayed: true`；**未测**并发、丢响应、重启、跨订单/租户、多实例。
- **分析推断（未运行、目标项目待验证）**：多实例/并发重复扣库存、提交后响应丢失、进程重启、跨租户键复用、两笔合法操作互不影响，均为路径推演。源项目测试结果不计入目标项目验收。

## 目标项目最小独立验证测试（目标待测，不计入原项目已测）

- **T1 并发/丢响应同键**：库存 10、订单 `ord-1` 数量 2、金额 199、键 `K`。并发发 2 个同键 POST（或首个到达服务端后丢响应、客户端用 `K` 重试）。**预期**：两个 200、`paymentId` 相同、后到者 `replayed: true`、库存只扣 2（余 8）、只产生一笔支付，重试命中同一 `paymentId`。**失败判据**：库存 < 8、出现两个 `paymentId`、一成一败，或重试二次扣库存。
- **T2 跨订单/跨租户同键**：`ord-1` 已用键 `K` 支付成功；再用同键 `K` 对另一订单 `ord-2`（或另一租户下同号订单）提交，金额与各自订单一致。**预期**：409/422，`ord-2` 库存不变、不返回 `ord-1` 的 `paymentId`/库存、不覆盖 `K` 的映射；`ord-1` 用 `K` 重试仍得原支付；他人订单被 403/404 拒绝。**失败判据**：第二笔成功、扣了库存、泄露他租户 `paymentId`/库存，或旧订单重试不再重放。
- **T3 重启/多实例重放（补测）**：写入持久层后重启（或换实例）再以同键重放。**预期**：同 `paymentId`、不再扣库存。**失败判据**：键记录丢失导致再次扣库存或生成新 `paymentId`。

来源为当前工作区快照（HEAD `eda6739`；所引 5 个来源文件最后变更于 `0ce2864`，此后未变；审查时 HEAD 为 `9414fc9`）。SHA-256 前 12 位供人工定位漂移：前端 `912de9970b60`，契约 `a78da69ee9d9`，服务 `c7f0061d9e7c`，入口 `26c66c6719b7`，测试 `885bd1236a92`。来源变化后应复核相关结论。
