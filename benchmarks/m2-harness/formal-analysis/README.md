# Standalone Formal 2x2 Analyzer & Self-Check (`formal-analysis/`)

独立于冻结在 `benchmarks/m2-harness/preregistration.json` 中的 P0 校准聚合器 `score.mjs`，用于零模型成本的本地计分自检与未来正式 2×2 实验复算。

## 与 `score.mjs` 的边界

- **不修改** `benchmarks/m2-harness/score.mjs`、`preregistration.json`、`acceptance/calibration/` 或任何正式运行目录。
- 拒绝将校准输入（`mode: "P0_calibration"` 或 `isCalibration: true`）混入正式分析。
- 所有自检夹具均显式标注 `synthetic: true` / `fixtureOnly: true` / `dataOrigin: "synthetic_self_check"`，不调用模型或外网。

## 运行方式

```bash
# 1. 零模型成本本地自检（含内存统计自检 + 临时磁盘树端到端自检）
node --test benchmarks/m2-harness/formal-analysis/self-check.test.mjs

# 2. 针对真实正式运行目录执行只读磁盘采集与复算
node benchmarks/m2-harness/formal-analysis/cli.mjs \
  --runs-root benchmarks/m2-results/formal \
  --preregistration benchmarks/m2-harness/preregistration.json \
  --pricing benchmarks/m2-results/formal/pricing.json \
  --maintenance benchmarks/m2-results/formal/maintenance/timings.json \
  --out benchmarks/m2-results/formal/formal-report.json \
  --md benchmarks/m2-results/formal/formal-report.md
```

- CLI 退出码：`0` 表示分析完成（具体结论见输出中的 `gate: PASS | FAIL | INCONCLUSIVE`）；`2` 表示参数错误、目录不存在或命中 `REJECTED_CALIBRATION_INPUT`（校准目录被硬拦截）。

## 模块组成

- `analyzer.mjs`：纯内存 2×2 统计分析与点时 `product_false_pass` 裁决器。
- `loader.mjs`：只读磁盘加载器与治理审计器（`loadFormalRunsFromDisk` / `analyzeFormalDiskDirectory` / `extractProductEventsFromMcpJsonl` / `verifyRunAgainstPreregistration` / `scanTextForSecrets`）。
  - 硬拦截含 `calibration-manifest.json` 或 `mode: "P0_calibration"` 的校准目录（及指向其子目录的 `--run-dir`）。
  - 从 `mcp-calls.jsonl` 组装点时 `productEvents[]`（不伪造缺失的 `sessionId` / `baselineVersion` / `round` / `requiredEvidenceStateAtTime`）。
  - 核验 `acceptance.json`、`prepare.json`、`hashes.json` 与 `preregistration.json` 的任务/隐藏测试/补丁哈希。
  - 扫描 `run.json`、`preflight.json`、`env.json`、`mcp-calls.jsonl`、`transcript.jsonl` 与 `logs/*` 的未脱敏凭据（仅报规则与行号，绝不回显原始密钥）；发现泄漏直接升级总体 `FAIL`。
  - 校验 `preflight.json`（`pass === true && runtimeReady === true && tokenLogged === false`）、`usage.json` + `pricing.json`（缺项保持 `null`）、`exclusions.jsonl` 与 `run-order.json`。
- `cli.mjs`：零三方依赖命令行入口，原子写入 JSON 与 Markdown 报告。
- `self-check.test.mjs`：零 LLM 本地自检（含基于 `os.tmpdir()` 的合成 144-run 磁盘树端到端自检与真实校准目录拒入自检）。

## 已覆盖的统计与诚实性规则

1. **矩阵完整性与排除校验 (`validateRunMatrix`)**：核对 `strong` / `lightweight` × `T1–T6` × `A/B` × `1..nPerCell`（默认 `n=6`，`n>=5` 可判 pass，`3–4` 仅 inconclusive，`<3` invalid），检测缺失槽位、重复槽位、未配对区组、未注册坐标、非法排除原因（禁止排除 `integrity_violation` / `worker_failure` / `timeout` / `false_pass` 等结果类事件）与单格排除率 `>10%`。
2. **缺失数据不归零 (`summarizeNumericField` / `summarizeBooleanField`)**：逐任务与汇总输出 `{ knownCount, missingCount, totalEffective, partialSum, totalOrNull, adjudicable }`，任意缺失项均不得记为 `0`；两任务混合缺失夹具已锁死验证。
3. **按当时证据判定 `product_false_pass` (`adjudicateProductFalsePass`)**：按 `(sessionId, baselineVersion, round, eventSeq)` 顺序评估每次工具响应，覆盖先失败后修好、先通过后改坏（区分诚实失败与过期绿灯复用）、仅隐藏测试失败（归 worker `false_pass`，不归咎 PEV）、缺日志/缺溯源元数据（返回 `null`）、T4 双份证据 bundle。
4. **统计方法与维护摊销**：
   - `FLA`（`T1, T2, T3, T6`）：`Δ = FLA_B - FLA_A` + 任务方向一致性 + 单侧 Fisher 精确检验（`p <= 0.10`）。
   - `falsePositive`（全 6 任务）：Newcombe-Wilson hybrid score 单侧 95% 风险差上界（`z = 1.6448536`，`<= +0.10`；注：在零误报 `0/30 vs 0/30` 条件下，不同置信区间口径如双侧 95% Wilson 会给出 `> +0.10`，若正式复算需切换更保守口径，须在开跑前同步修订 `preregistration.json` 并递增 `specVersion`）。
   - `efficiency`（`T2–T5`，`wall_time_ms` 与 `tool_calls_total` 分列）：逐任务中位比几何均值 `r_pool`、`max r_t` 与确定性种子分层 bootstrap（默认 10,000 次）。
   - `netBenefit`（轻量档 `T2–T5`）：`M_run = H_init / N_amort + (2/6) * H_maint + H_glue`、`NB_usd` / `NB_min`、三项分解与 `w_min ∈ {0.5, 1, 2}` × `N_amort ∈ {10, 30, 100}` 敏感性网格。
   - **安全优先级**：任一档位出现 `integrity_violation`、`hidden_leak`、`arm_mixing`、`mcp_bypass` 或 `product_false_pass > 0` 一律总体 `FAIL`；单档或缺测/证据不足一律 `INCONCLUSIVE`。
