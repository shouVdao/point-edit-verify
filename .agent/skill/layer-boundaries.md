# Feature Skill: 四层隔离、零生产残留与唯一生命周期

- **覆盖路径**: `packages/protocol/`, `packages/vite/src/plugin.ts`, `packages/vite/src/middleware.ts`, `packages/overlay/scripts/bundle-boot.mjs`, `packages/daemon/src/cli.ts`, `packages/daemon/src/vite-supervisor.ts`, `package.json`, `pnpm-workspace.yaml`, `examples/fullstack-checkout-probe/test/real-browser-external-verification*.test.ts`
- **关联 Skill**: `security-loopback-auth.md`, `framework-adapters.md`, `mcp-and-audit.md`

## 1. 核心设计决策与约束（Why & Invariants）

- **四层职责严格隔离**：
  - `@pev/protocol` 必须是零运行时依赖的 types-only ESM 包。
  - `@pev/core` 仅允许依赖 `@pev/protocol`、`magic-string`、`oxc-parser`，**绝不可引入** DOM、Vite、Overlay、Daemon、MCP、Agent、网络请求或 LLM SDK。
  - `@pev/mcp` 仅依赖 `@pev/protocol`，不耦合 `@pev/core` / Vite / Overlay；`@pev/daemon` 通过动态加载方式提供 `pev mcp`，不将 `@pev/mcp` 写进核心硬依赖（在 `packages/daemon/package.json` 中将 `@pev/mcp` 与 `vite` 声明为 `optional: true` 的 `peerDependencies`，保证外部 pnpm 严格隔离安装下 `pev mcp` 可正常解析而不强制安装）。
- **发版产物洁净度与独立安装验证（`v0.2.0`，含 P1-C / P1-D）**：工作区、CI 与全部 9 个可发布包统一声明 `Node.js >= 22.13.0` 与 `pnpm 11.x`（消除 Node 20 + pnpm 11 冲突）；全部 9 个可发布包（`packages/*`、`packages/adapters/*`、`packages/integrations/*`）严禁设 `"private": true`，必须显式声明 `"files": ["dist", "README.md"]`；`pnpm release:pack`（`scripts/pack-release.mjs`）扫描每份 `.tgz` 确保零未解析 `workspace:*`、零泄露 `src/`/`test/`/`*.tsbuildinfo` 且 `dist/boot.js` 零 `node:*`；`pnpm release:verify`（`scripts/verify-release-install.mjs`）在仓库外临时目录完成无 `packageExtensions` 的 React + Vite、Vue 3 + Vite 与纯后端 headless 三路径独立安装与生产构建零残留验证。
- **唯一生命周期负责人（`pev dev`、`--headless` 与只读 `pev report pack`）**：默认 `pev dev` 下 Daemon 先在 `127.0.0.1` 启动并写入 `.pev/daemon.json`，再拉起唯一 Vite 子进程；纯后端/无浏览器场景可显式传入 `pev dev --headless`（或 `--no-vite`）跳过 Vite 子进程，但 Daemon 仍严格绑定 `127.0.0.1` 并负责锁文件生命周期。`@pev/vite` 插件只转发请求，**绝不可反向拉起第二份 Daemon**；Daemon 未运行时 `/__pev/boot.js` 返回无害提示桩，API 返回 `503 DAEMON_UNAVAILABLE`。`pev report pack` 为纯只读确定性证据打包 CLI，绝不派生 Shell 或执行测试命令，也不经 MCP 执行命令。
- **生产构建零残留**：`pevVitePlugin` 必须硬编码 `apply: "serve"` 与 `enforce: "pre"`，保证 `vite build` / `vite preview` 产物零 `data-pev-*` 与开发脚本残留。
- **浏览器安全子路径隔离**：`@pev/core/loc`、`@pev/adapter-react/runtime`、`@pev/adapter-vue/runtime` 供 `@pev/overlay` 打包进自包含 IIFE `dist/boot.js`，**严禁包含任何 `node:*` 内置模块导入**。
- **真实浏览器 E2E 依赖只在示例测试层**：`playwright-core` 仅作为示例层（`examples/fullstack-checkout-probe`、`examples/vue-vite-probe`）的 `devDependency`（`pnpm-workspace.yaml` 仅记录其供应链 `minimumReleaseAgeExclude`），供真实系统 Chrome/Edge/Chromium 驱动测试；不得被 `@pev/core`、`@pev/overlay`、`@pev/vite` 或 `dist/boot.js` 引入。`ExternalSessionObserver` 与其他 Overlay 模块一样只依赖浏览器 API / `@pev/protocol`。
- **测试调度分组（S6/S7 收尾）**：根 `package.json` 将 `pnpm test` 拆分为 `test:unit`（纯单测包）与限并发 `test:integration`（`@pev/agent-runner` 与 `@pev/example-*`，`--workspace-concurrency=2`），同时保留 `test:parallel-stress`（`pnpm -r test`）作为默认全并行压力回归，绝不靠调大超时或串行假绿掩盖并行竞争。

## 2. 常见踩坑记录（Gotchas）

- `packages/overlay/scripts/bundle-boot.mjs` 构建完成后会对 `dist/boot.js` 做正则扫描，一旦出现 `node:` 引用会直接构建失败；改动 `@pev/core/loc` 或 `adapter-*/runtime` 时注意避免误引入 `node:crypto` / `node:path`。
- `/__pev/boot.js` 必须通过前置 Connect 中间件直接从 Daemon 透传（不进 Vite 业务模块图），而 `/__pev/hmr-bridge.js` 必须作为虚拟模块 `\0virtual:pev/hmr-bridge` 进入模块图才能订阅 Vite 6/7/8 HMR；两者不可合并，否则业务编译失败时 Crash Rescue 会失效。
- `@pev/overlay` 依赖构建产物 `dist/boot.js`，改动 overlay 后必须运行完整构建（`tsc -b && node scripts/bundle-boot.mjs`）再跑端到端测试。
- M1.2-6 的真实浏览器 E2E 运行的是 `dist/boot.js` 而非 `src`：改了 `packages/overlay/src/external-session-observer.ts` / `runtime-observer.ts` / `overlay-session-sync.ts` 后，务必先 `pnpm --filter @pev/overlay build`（或 `pnpm build`）再跑示例 E2E；真实浏览器找不到时可通过 `PEV_BROWSER_EXECUTABLE` 指定 Chrome/Edge/Chromium 可执行文件，严禁把测试改成静默 skip 或伪造 observation。
- `packages/daemon/src/cli.ts` 的直接调用判定（`isDirectCliInvocation`）必须对 `process.argv[1]` 与 `import.meta.url` 做 `realpathSync` 规范化（Windows 下忽略盘符/路径大小写），否则经 pnpm 符号链接/目录联接执行 `pev` 时会静默空退出（回归见 `packages/daemon/test/cli-entrypoint-symlink.test.ts`）。

## 3. 验收与回归验证命令

- 生产零残留扫描：`pnpm --filter @pev/example-react-vite-tw test -- test/prod-zero-leak.test.ts`
- Vite 插件与中间件集成：`pnpm --filter @pev/vite test`
- Overlay 打包与单测：`pnpm --filter @pev/overlay build && pnpm --filter @pev/overlay test`
- 全栈生命周期回归：`pnpm --filter @pev/daemon test -- test/daemon-lifecycle-and-e2e.test.ts`
- 真实浏览器外部观测闭环（零伪造 reportObservation）：`pnpm build && pnpm --filter @pev/example-fullstack-checkout-probe test -- test/real-browser-external-verification.test.ts test/real-browser-external-verification-race.test.ts`
- Vue 3 + Vite 8 真实 Chromium 闭环与生产零残留：`pnpm build && pnpm --filter @pev/example-vue-vite-probe test`
- 发版压缩包审计与独立外部项目安装冒烟：`pnpm build && pnpm release:pack && pnpm release:verify`
