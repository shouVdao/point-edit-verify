# Point. Edit. Verify. (`v0.2.0`) 安装与 GitHub Release 发布指南

> **适用对象**：希望在**独立外部项目**（React 18/19 + Vite 6–8、Vue 3 + Vite 6–8 或纯后端无浏览器仓库）中接入 `v0.2.0` 的开发者，以及负责打 Tag / 验收 GitHub Release 的维护者。  
> **前提环境**：Node.js `>= 22.13.0`（Node 22 LTS+，与仓库 `pnpm@11.28.5` 支持矩阵一致）、Vite `6.x–8.x`（纯后端 `--headless` 模式无需 Vite）、Chromium 内核浏览器（Chrome / Edge / Chromium）。  
> **许可证**：`AGPL-3.0-only`（详见仓库根目录 [LICENSE](../LICENSE)）。

---

## 一、在你的外部项目中安装（GitHub Release 压缩包）

`v0.2.0` 通过 **GitHub Release** 随版本发布全部 9 个 `@pev/*` 预构建 `.tgz` 包与校验清单（暂不推公共 npm）。每个 Release 均包含：

- 9 份独立 `.tgz` 包（`pev-protocol-0.2.0.tgz`、`pev-core-0.2.0.tgz`、`pev-adapter-react-0.2.0.tgz`、`pev-adapter-vue-0.2.0.tgz`、`pev-overlay-0.2.0.tgz`、`pev-vite-0.2.0.tgz`、`pev-daemon-0.2.0.tgz`、`pev-mcp-0.2.0.tgz`、`pev-agent-runner-0.2.0.tgz`）
- `SHA256SUMS.txt`（全部压缩包与 `LICENSE` 的 SHA-256 校验值）
- `release-manifest.json`（版本、Commit、依赖元数据）
- `pnpm-workspace.overrides.yaml`（pnpm 10/11+ 覆盖片段）
- `npm-overrides.snippet.json`（npm 9+ 覆盖片段）
- `LICENSE`

### 第 1 步：下载并校验压缩包

从 GitHub Release（`https://github.com/shouVdao/point-edit-verify/releases/tag/v0.2.0`）下载上述文件到你项目内的 `./pev-tarballs/` 目录（建议将该目录加入 `.gitignore` 或使用团队内部制品缓存），并核对校验和：

```bash
# Linux / macOS
(cd pev-tarballs && sha256sum -c SHA256SUMS.txt)

# Windows PowerShell
Get-Content pev-tarballs/SHA256SUMS.txt | ForEach-Object {
  $hash, $file = $_ -split '\s+'
  $actual = (Get-FileHash "pev-tarballs/$file" -Algorithm SHA256).Hash.ToLower()
  if ($actual -ne $hash) { throw "SHA-256 mismatch for $file" }
}
Write-Host "All SHA-256 checksums verified."
```

### 第 2 步：安装依赖

#### 方式 A：pnpm 11.x（推荐，需 Node.js `>= 22.13.0`）

> **注意**：pnpm 11 要求 Node.js `>= 22.13.0` 且不再读取 `package.json` 中的 `"pnpm.overrides"`，请将覆盖项写入项目根目录的 `pnpm-workspace.yaml`（直接复制随 Release 提供的 `pnpm-workspace.overrides.yaml` 内容）。

1. 在项目根目录的 `pnpm-workspace.yaml` 中加入：

```yaml
overrides:
  "@pev/protocol": "file:./pev-tarballs/pev-protocol-0.2.0.tgz"
  "@pev/core": "file:./pev-tarballs/pev-core-0.2.0.tgz"
  "@pev/adapter-react": "file:./pev-tarballs/pev-adapter-react-0.2.0.tgz"
  "@pev/adapter-vue": "file:./pev-tarballs/pev-adapter-vue-0.2.0.tgz"
  "@pev/overlay": "file:./pev-tarballs/pev-overlay-0.2.0.tgz"
  "@pev/vite": "file:./pev-tarballs/pev-vite-0.2.0.tgz"
  "@pev/daemon": "file:./pev-tarballs/pev-daemon-0.2.0.tgz"
  "@pev/mcp": "file:./pev-tarballs/pev-mcp-0.2.0.tgz"
  "@pev/agent-runner": "file:./pev-tarballs/pev-agent-runner-0.2.0.tgz"
```

2. 在项目 `package.json` 的 `devDependencies` 中添加：

```json
{
  "devDependencies": {
    "@pev/daemon": "file:./pev-tarballs/pev-daemon-0.2.0.tgz",
    "@pev/mcp": "file:./pev-tarballs/pev-mcp-0.2.0.tgz",
    "@pev/vite": "file:./pev-tarballs/pev-vite-0.2.0.tgz"
  },
  "scripts": {
    "pev": "pev dev"
  }
}
```

> `@pev/mcp` 为 `@pev/daemon` 的可选 peer 依赖：如果只需浏览器快通道而不需要 MCP，可省略 `@pev/mcp`；同时安装 `@pev/mcp` 时，`pev mcp` 会自动动态加载，无需任何 `packageExtensions`。

3. 执行安装：

```bash
pnpm install
```

#### 方式 B：npm 9+

在项目 `package.json` 中同时加入 `devDependencies` 与顶层 `overrides`（可直接参考 Release 中的 `npm-overrides.snippet.json`），再执行 `npm install`。

---

## 二、配置 Vite 与启动 `pev dev`

### React 18 / 19 + Vite

```ts
// vite.config.ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { pevVitePlugin } from "@pev/vite";

export default defineConfig({
  plugins: [pevVitePlugin(), react()],
});
```

### Vue 3 + Vite

```ts
// vite.config.ts
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { pevVitePlugin } from "@pev/vite";

export default defineConfig({
  plugins: [pevVitePlugin(), vue()],
});
```

> **零生产残留保证**：`pevVitePlugin()` 硬编码 `apply: "serve"` 与 `enforce: "pre"`，在 `vite build` / `vite preview` 中完全不执行，产物中不会出现任何 `data-pev-*` 属性或 `/__pev/*` 脚本。

### 启动开发监督进程

```bash
# 前端 / 全栈项目（唯一生命周期入口：先起 127.0.0.1 Daemon，再托管唯一 Vite 子进程）
pnpm exec pev dev

# 纯后端 / 无浏览器项目（按需开启可选模式）
pnpm exec pev dev --headless --enable-mode headless_context --enable-mode contract_and_test_evidence

# 另开终端核查健康状态、PID/nonce 代次与已启用模式
pnpm exec pev health
```

打开浏览器访问 Vite 输出的本地回环地址（默认 `http://127.0.0.1:5173`），按 `Alt+Shift+P` 或点击右下角 **Point. Edit. Verify.** 按钮即可进入点选编辑模式。

---

## 三、接入外部 Coding Agent（只读 MCP）

在 `pev dev` 运行期间，为你的 Coding Agent（Claude Code / Cursor / Codex 等）配置一个 stdio MCP Server：

```json
{
  "mcpServers": {
    "pev": {
      "command": "pnpm",
      "args": ["exec", "pev", "mcp", "--root", "."]
    }
  }
}
```

（若直接指向已安装二进制，也可使用 `node_modules/.bin/pev` 配合 `["mcp", "--root", "<projectRoot>"]`，或独立二进制 `pev-mcp`。）

暴露的全部 8 个工具均为 `readOnlyHint: true, destructiveHint: false, openWorldHint: false`，零写盘、零 Shell 执行：
- `pev_get_selection`、`pev_get_impact`、`pev_get_verification`、`pev_get_journal`、`pev_audit_changes`、`pev_get_feature_context`、`pev_begin_external_verify`、`pev_ingest_check_report`

需要上报外部测试或 OpenAPI 契约证据时（需在 `pev dev` 开启 `--enable-mode contract_and_test_evidence`），先用只读 CLI 打包原子证据包，再传 `{ changeId, evidenceBundleFile }`：

```bash
npx vitest run --reporter=json --outputFile=.pev/reports/vitest.json
pnpm exec pev report pack --root . --report-file .pev/reports/vitest.json --files src/service.ts --contract-file contracts/api.openapi.json --out .pev/reports/bundle.json
```

---

## 四、诚实边界与已知限制（接入前必读）

1. **静态快通道边界**：仅自动改写静态唯一 `class` / `style` / 纯静态文本（React 含显式 `allowedClassHelpers` 与静态数组 `.join(" ")`）；动态表达式、`cva`、未知 `cn()`、Vue `:class`/`:style`/`{{ }}`/`<style scoped>` 与跨文件重构一律诚实降级，移交外部 Agent。
2. **验证结论边界**：`checks_passed` 仅表示未观测到新增运行报错与约定检查失败，**绝不等同于视觉或产品需求验收通过**（始终标记 `manualReviewRequired: true`）。
3. **未实现的可选模式**：`modes.backendRuntimeObservability`（选项 C）在 `v0.2.0` 中未实现，开启会明确抛出 `MODE_NOT_IMPLEMENTED`。
4. **规模与浏览器边界**：≤1,000 文件与 10,000 文件 warm 基线扫描（F5）已在严格边界下完成验证；真实浏览器自动化 E2E 目前覆盖 Chromium 内核（Chrome / Edge / Chromium），Firefox / WebKit 尚未纳入自动化矩阵。
5. **M2 / M2-R / M2-5 实证状态**：前端快通道收益与防假绿机械验证已实证；M2 正式 144/144 门禁已裁决 **FAIL**（不触发 M3）；M2-R-3 为双档 PASS 但因 M2 FAIL 仍不触发 V04-1；M2-5 symbol router 为 `do_not_adopt`；Reference Skill 保持 `reference_advisory` 不默认自动注入。未将跨模型 Agent 净 ROI 作为本版承诺依据。

---

## 五、维护者发布 Runbook（GitHub Release `v0.2.0`）

### 本地发版前全量门禁

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm memory:check
pnpm memory:sync
pnpm release:pack
pnpm release:verify
```

确认无误后推送主分支并打正式版本 Tag（将自动触发 `.github/workflows/ci.yml` 与 `.github/workflows/release.yml`）：

```bash
git push origin main
git tag -a v0.2.0 -m "Release v0.2.0"
git push origin v0.2.0
```

`.github/workflows/release.yml` 会自动核对 Tag 与包版本一致、跑全仓构建/类型检查/测试/记忆校验/`release:pack`/`release:verify`、从 [CHANGELOG.md](../CHANGELOG.md) 提取 `0.2.0` 变更日志，并自动创建 GitHub Release、附上全部 9 份 `.tgz`、`SHA256SUMS.txt`、`release-manifest.json`、`pnpm-workspace.overrides.yaml`、`npm-overrides.snippet.json` 与 `LICENSE`。

> **关于 GitHub Packages 的作用域说明**：GitHub Packages (`https://npm.pkg.github.com`) 强制要求包名作用域与仓库所有者一致（本仓库为 `shouVdao`，对应 `@shouvdao/*`），无法直接向该仓库发布 `@pev/*` 作用域包，除非在名为 `pev` 的 GitHub Organization 下发布。因此 `v0.2.0` 采用 **GitHub Release 预打包压缩包 + SHA-256 校验**作为规范分发渠道，保持全局 `@pev/*` 包名零破坏、零改名。
