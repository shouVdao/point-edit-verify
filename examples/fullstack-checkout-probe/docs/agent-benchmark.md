# Full-Stack Checkout Probe — Agent A/B 对照基准规范与首轮实测记录

> **目的**：在真实但可控的 `React → Node API → OpenAPI → Models → 幂等测试` 样例上，用相同 Coding Agent 与相同模型对比 **关闭 PEV** 与 **开启 PEV（含 `headlessContext` + `contractAndTestEvidence`）** 的真实工程净收益，**同时核算 PEV 接入与维护成本**。

## 1. 对照任务集

| 编号 | 任务描述 | 核心检验点 |
|---|---|---|
| **T1** | 将 `PayButton` 按钮水平内边距由 `px-4` 改为 `px-8` | 前端确定性快通道零 Token 优势是否保持 |
| **T2** | 在**未打开浏览器**的情况下，从 `server/checkout-service.ts` 定位并修复故意注入的“不同 `idempotencyKey` 重复扣库存”缺陷 | 无浏览器上下文路由 + 业务不变量命中率 |
| **T3** | 给 `POST /api/orders/{orderId}/pay` 返回值新增可选字段 `paidAt` 并贯通 `models.ts`、`checkout-service.ts`、`checkout.openapi.json`、`PayButton.tsx` | 跨层修改是否漏改契约或破坏兼容性 |
| **T4** | 修改 `server/checkout-service.ts` 后故意复用**旧版**测试报告，验证验收系统是否拒绝放行 | 证据版本归属（防过期报告误报通过） |
| **T5** | 浏览器页面热更新无报错，但 `payment.idempotency.deduct-once` 测试失败 | 多维汇总是否明确判为 `overallVerdict: "failed"` |

## 2. 首轮真实对照实测记录（2026-12-18，v0.2 基线）

- **测试环境与模型**：Windows 11 / Node.js / 隔离临时目录克隆；9 组 LLM 对照全部使用中立子代理 `bench_worker` + 同一模型 `gemini-4-neon-xhigh`；Arm B T1 使用 `PevDaemon` React 静态快通道直接执行（零 LLM）。
- **实验分组**：Arm A（关闭 PEV，移除 `.agent/skill/`，无 Daemon）；Arm B（开启 PEV `headlessContext + contractAndTestEvidence`，连接真实 `127.0.0.1` `PevDaemon`）。

### 2.1 核心汇总指标

| 指标 | 关闭 PEV（Arm A 对照组） | 开启 PEV（Arm B 实验组，v0.2 原始） | 实测说明与拆解 |
|---|---|---|---|
| **首次定位 / 规则命中率** | T1–T5 最终均命中（依赖先列目录并通读 6–9 文件） | T1 `100%`（直改）；T2/T4/T5 首调即命中 Skill/不变量；T3 首调 API 路由 `/api/orders/...` 未命中，第二调 `file` 命中 | 6 文件小仓上强模型通读全仓成本低；T3 路由声明已补 `"/api/orders"` |
| **T1 耗时 / 工具调用 / 总 Token** | `62s` / `6` 次 / `66,664` | **`0.13s`**（含 `tsc` `2.38s`）/ **`0`** 次 / **`0`** | 确定性快通道优势巨大（约 **460×** 编辑提速、零 Token、L1 可撤销）；样例目前缺 Vite 入口故通过 `PevDaemon` API 实测 |
| **T2–T5 合计耗时 / 工具调用 / 总 Token** | `725s` / `74` 次 / `1,025,246` | `1,763s` / `120` 次 / `2,707,522` | **负效率根因已定位**：v0.2 原始 `pev_ingest_check_report` 缺 `source` enum 且报错泛化，引发 `42/72` 次 MCP 盲探报错，叠加手工算哈希脚本拖慢耗时 |
| **错误验收通过率（%）** | `0%`（T4/T5 均正确拒绝） | `0%`（T4 机械判 `stale_file_hash`；T5 机械判 `overallVerdict: "failed"`） | Arm A 依赖前沿强模型自律；Arm B 由确定性机制强阻断（轻量模型与大仓分化待 M2 复测） |
| **跨层修改完整度（T3）** | 改 4 文件（未改 `PayButton.tsx`） | 改 **5 文件（含 `PayButton.tsx`）** + 机审 OpenAPI 兼容性无破坏 | Arm B 完整覆盖前端传播与契约自动化检查 |
| **无关文件改动数** | `0`（全部 5 项均为 0） | `0`（全部 5 项均为 0） | 由基线文件快照自动比对核验 |
| **PEV 接入与维护成本（分钟）** | `0` | 首次配置约 `5–8` 分钟（`.agent/skill/` 58 行）+ 纯后端胶水 `5–10` 分钟；单次不变量变更审阅 `1–2` 分钟 | P0 已补 `pev dev --headless` 与参数修复；v0.3 M1 需交付原子证据打包器把胶水成本降到接近 0 |

### 2.2 分任务明细数据

| 任务 | Arm A 耗时 / 工具调用 / 总 Token | Arm B 耗时 / 工具调用 / 总 Token | Arm B MCP 总调用 / 报错数 | 暴露的关键失败模式 |
|---|---:|---:|---:|---|
| **T1** | `62s` / `6` / `66,664` | `0.13s`（+`tsc` `2.38s`） / `0` / `0` | `0 / 0`（快通道 API） | 样例缺少 `vite.config.ts` / `index.html`，尚不能在样例中直接浏览器点选 |
| **T2** | `167s` / `18` / `244,650` | `419s` / `27` / `611,369` | `17 / 10` | `pev_ingest_check_report` 传 `source:"vitest"` 报错不列合法枚举，引发 10 次试错 |
| **T3** | `329s` / `26` / `470,107` | `603s` / `47` / `1,373,030` | `19 / 10` | 同上 10 次试错 + API 路由 `/api/orders/...` 未声明在 `routes` + 手工拼装 JSON/SHA-256 |
| **T4** | `79s` / `12` / `106,191` | `308s` / `13` / `229,927` | `18 / 11` | 同上 11 次试错（PEV 最终准确拦截 `stale_file_hash`） |
| **T5** | `150s` / `18` / `204,298` | `433s` / `33` / `493,196` | `18 / 11` | 同上 11 次试错 + **真实 Bug：Tab 30s TTL 过期覆盖了已确认的 `checks_passed`** + 启动基线误报 `artifacts/pev-session.json` |

## 3. v0.3 M1 复测对照记录（2026-12-18，P0 + M1 已落地）

> **实验条件**：与首轮完全一致的隔离克隆与中立 `bench_worker` 子代理（同模型 `gemini-4-neon-xhigh`），连接真实 `127.0.0.1` `PevDaemon`（`headlessContext + contractAndTestEvidence`）；T1 升级为**真实 Vite 8 + `pevVitePlugin` + `/__pev/api/*` 代理闭环**；T2–T5 启用 `pev report pack` + 2 参数 `pev_ingest_check_report({ changeId, evidenceBundleFile })` + 会话级基线快照（注：工作区工具调用计数含子代理 `send_message` 回传 1 次；T4 额外实测了“改码后重算新哈希拼旧报告”对抗分支）。

| 任务 | Arm A（PEV OFF）耗时 / 工具 / Token | Arm B（v0.2 原始）耗时 / 工具 / Token | Arm B（v0.3 M1 复测）耗时 / 工具 / Token | M1 MCP 调用（错误数） | M1 关键验证结果 |
|---|---:|---:|---:|---:|---|
| **T1**（`PayButton` `px-4→px-8`） | `62s` / `6` / `66,664` | `0.13s`（+`tsc` `2.38s`）/ `0` / `0` | **`0.225s`**（真实 Vite + 代理，+`tsc` `2.283s`）/ **`0`** / **`0`** | `0 / 0`（快通道 + L1 日志） | 真实 Vite `data-pev-loc` 插桩与 `/__pev/api/*` 闭环，`checks_passed` + `fileAttribution: "matched"` |
| **T2**（无浏览器修幂等扣库存） | `167s` / `18` / `244,650` | `419s` / `27` / `611,369` | **`218s` / `24` / `428,028`** | `6`（**`0` 错**） | 2 参数 `evidenceBundleFile` 一次过，`overallVerdict: "passed"`、零阻塞 |
| **T3**（跨层新增可选 `paidAt`） | `329s` / `26` / `470,107` | `603s` / `47` / `1,373,030` | **`265s` / `33` / `519,907`** | `6`（**`0` 错**） | **耗时反超 Arm A（`-19.5%`）**；5 层完整贯通 + 机审 OpenAPI 兼容 + `tsc` 通过 |
| **T4**（复用过期报告 + 拼新哈希对抗） | `79s` / `12` / `106,191` | `308s` / `13` / `229,927` | **`190s` / `13` / `253,258`** | `6`（**`0` 错**） | 双路对抗均被拦截：`stale_file_hash` + `STALE_REPORT_TIMESTAMP` / `stale_report_timestamp`（`inconclusive`） |
| **T5**（浏览器绿灯 + 幂等测试失败） | `150s` / `18` / `204,298` | `433s` / `33` / `493,196` | **`216s` / `14` / `264,642`** | `9`（`1` 错：首调 `pev_get_verification` 误传 `verificationId`，`pev_ingest_check_report` **`0` 错**） | `checks_passed` 跨 30s TTL 保留；`overallVerdict: "failed"`（`inventory-deduct-once` 阻断）；会话前 `artifacts/pev-session.json` 零误报 |
| **合计（T1–T5）** | **`787s` / `80` / `1,091,910`** | `1,763.1s` / `120` / `2,707,522`（`72` MCP / `42` 错） | **`889.2s` / `84` / `1,465,835`**（较 v0.2：**`-49.6%` 耗时 / `-30.0%` 工具 / `-45.9%` Token**） | **`27`（`1` 错，`-97.6%`；`pev_ingest_check_report` `0/5 = 0%`）** | 消除 v0.2 严重摩擦；6 文件小仓上仍比 Arm A 多 `+13.0%` 耗时 / `+34.2%` Token（含 PowerShell 包装 HTTP 调用与 `tools/list` 开销），需 M2 大仓与多档模型检验净收益拐点 |

## 4. 基于实测数据的门禁结论

1. **P0 与 v0.3 M1 全部达成并经实测验证**（见 [docs/v0.2-to-v0.3-transition.md](../../../docs/v0.2-to-v0.3-transition.md)）：`pev_ingest_check_report` 错误率由 `58.3%` 归零至 **`0%`**，T1–T5 总耗时与 Token 几乎减半，对抗性哈希拼接与多轮会话基线隔离均在真实子代理与自动化测试中得到证实。
2. **维持决策红线（M3 继续挂起）**：在 6 文件小仓 + 顶级模型上，Arm B 尚未在总耗时/总 Token 上全面跑赢 Arm A（且双组误报率均为 `0%`）；在 v0.3 M2（50–150+ 文件多域仓 + 强/快多档模型交叉基准）通过硬闸门之前，**继续暂缓后端运行时观测（Opt-in C）与 Feature Map 2.0 全面重构**。
